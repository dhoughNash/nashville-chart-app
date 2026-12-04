// Save this file at: netlify/functions/stripe-webhook.js
// (create via GitHub -> Add file -> Create new file, type the full path
// into the filename field -- GitHub creates the folders automatically)
//
// The subscriptions table lives in its own schema (chart_book), so every
// database call below names that schema explicitly.

const Stripe = require('stripe');
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const DB_SCHEMA = 'chart_book';

// Maps each subscription price -- by its unique Stripe Price ID, not
// dollar amount -- to a tier. Price IDs are globally unique, so this can
// never accidentally match a price from a different app sharing the same
// Stripe account (matching on amount alone couldn't guarantee that).
const TIER_BY_PRICE_ID = {
  price_1U9nFyRru8MEHEIA9hC25Ib9: { tier: 'starter', chartsLimit: 10 },
  price_1U9nGSRru8MEHEIAQL14YVvA: { tier: 'pro', chartsLimit: 30 },
  price_1U9nGqRru8MEHEIAkzm4HaMG: { tier: 'unlimited', chartsLimit: 100 },
};

// The one-time "single chart" price. Each paid checkout of it adds that many
// charts (the quantity bought) to the buyer's account. Unlike the three plan
// prices above, this one is a one-time payment, not a subscription.
const SINGLE_CHART_PRICE_ID = 'price_1UeNQTRru8MEHEIAaFMlyFCN';
// The single-chart Payment Link. Matching on the link is the main check, because the price on a
// link can differ from the one first created (Managed Payments, edits).
const SINGLE_CHART_PAYMENT_LINK_IDS = [
  'plink_1UinBKRru8MEHEIAixjvWyCm', // current (Managed Payments)
  'plink_1UeNUmRru8MEHEIAFhsDdrc2', // old link, keep for purchases already in progress
];

exports.handler = async (event) => {
  const sig = event.headers['stripe-signature'];
  let stripeEvent;

  try {
    // Must be the RAW body, not JSON-parsed, or signature verification fails
    stripeEvent = stripe.webhooks.constructEvent(event.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return { statusCode: 400, body: `Webhook signature verification failed: ${err.message}` };
  }

  try {
    if (stripeEvent.type === 'checkout.session.completed') {
      const session = stripeEvent.data.object;
      const userId = session.client_reference_id;
      if (!userId) {
        return { statusCode: 200, body: 'No client_reference_id on session, ignoring.' };
      }

      // One-time payment (a single chart), not a subscription.
      if (session.mode === 'payment') {
        if (session.payment_status !== 'paid') {
          return { statusCode: 200, body: 'Payment not completed yet, ignoring.' };
        }
        const lines = await stripe.checkout.sessions.listLineItems(session.id, { limit: 20 });
        const isSingleLink = SINGLE_CHART_PAYMENT_LINK_IDS.includes(session.payment_link);
        const credits = lines.data
          .filter((li) => isSingleLink || (li.price && li.price.id === SINGLE_CHART_PRICE_ID))
          .reduce((sum, li) => sum + (li.quantity || 0), 0);
        if (!credits) {
          console.log('Ignored one-time purchase:', session.id, 'payment_link=', session.payment_link,
            'prices=', lines.data.map((li) => li.price && li.price.id).join(','));
        }
        if (!credits) {
          // A one-time purchase from a different app on the same Stripe account.
          return { statusCode: 200, body: "One-time purchase isn't a single chart, ignoring." };
        }
        await addSingleCredits(userId, session.id, credits, session.payment_intent);
        return { statusCode: 200, body: 'OK' };
      }

      const subscription = await stripe.subscriptions.retrieve(session.subscription);
      const priceId = subscription.items.data[0].price.id;
      const tierInfo = TIER_BY_PRICE_ID[priceId];
      if (!tierInfo) {
        // Not one of our three prices -- almost certainly a purchase from
        // a different app on the same Stripe account. Ignore it.
        return { statusCode: 200, body: `Price ${priceId} isn't one of ours, ignoring.` };
      }

      // Upsert, not update -- this may be the user's very first row.
      await upsertByUserId(userId, {
        status: 'active',
        tier: tierInfo.tier,
        charts_limit: tierInfo.chartsLimit,
        charts_used: 0,
        period_reset_at: new Date(subscription.current_period_end * 1000).toISOString(),
        stripe_customer_id: session.customer,
        stripe_subscription_id: subscription.id,
      });
    }

    if (stripeEvent.type === 'customer.subscription.updated') {
      const subscription = stripeEvent.data.object;
      const priceId = subscription.items.data[0].price.id;
      const tierInfo = TIER_BY_PRICE_ID[priceId];
      if (!tierInfo) {
        // Not one of our three prices -- a different app's subscription
        // event on the same Stripe account. Ignore it entirely.
        return { statusCode: 200, body: `Price ${priceId} isn't one of ours, ignoring.` };
      }

      let status = 'active';
      if (['past_due', 'unpaid'].includes(subscription.status)) status = 'past_due';
      else if (['canceled', 'incomplete_expired'].includes(subscription.status)) status = 'cancelled';

      const patchData = {
        status,
        tier: tierInfo.tier,
        charts_limit: tierInfo.chartsLimit,
        stripe_subscription_id: subscription.id,
        period_reset_at: new Date(subscription.current_period_end * 1000).toISOString(),
      };
      // Only a new billing period (renewal) resets usage. This event also fires
      // for plan changes, payment-method edits and other portal changes, and
      // resetting on those would let a user refill their charts without paying.
      if (status === 'active' && billingPeriodChanged(stripeEvent.data.previous_attributes)) {
        patchData.charts_used = 0;
      }

      await patchByStripeCustomerId(subscription.customer, patchData);
    }

    if (stripeEvent.type === 'customer.subscription.deleted') {
      const subscription = stripeEvent.data.object;
      const priceId = subscription.items.data[0].price.id;
      if (!TIER_BY_PRICE_ID[priceId]) {
        return { statusCode: 200, body: `Price ${priceId} isn't one of ours, ignoring.` };
      }
      // Never delete the user's charts or data on cancellation -- just drop
      // access. Removes the "I lost everything" support problem entirely.
      await patchByStripeCustomerId(subscription.customer, { status: 'cancelled' });
    }

    return { statusCode: 200, body: 'OK' };
  } catch (err) {
    console.error(err);
    return { statusCode: 500, body: `Handler error: ${err.message}` };
  }
};

// True when Stripe says the billing period moved forward on this update.
// Stripe lists only the changed fields in previous_attributes; the period end
// is on the subscription itself in older API versions and on its items in newer ones.
function billingPeriodChanged(previous) {
  if (!previous) return false;
  if ('current_period_end' in previous) return true;
  const items = previous.items && previous.items.data;
  return Array.isArray(items) && items.some(i => i && 'current_period_end' in i);
}

// Adds purchased single charts to the account, once per Stripe session. The
// database function does the work in one step, so a retried webhook can't
// credit the same purchase twice.
async function addSingleCredits(userId, sessionId, credits, paymentIntent) {
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/rpc/add_single_credits`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Content-Profile': DB_SCHEMA,
    },
    body: JSON.stringify({
      p_user: userId,
      p_session: sessionId,
      p_credits: credits,
      p_payment_intent: typeof paymentIntent === 'string' ? paymentIntent : null,
    }),
  });
  if (!resp.ok) throw new Error(`Supabase add_single_credits failed: ${resp.status} ${await resp.text()}`);
}

async function upsertByUserId(userId, data) {
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/subscriptions`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Content-Profile': DB_SCHEMA,
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({ user_id: userId, ...data }),
  });
  if (!resp.ok) throw new Error(`Supabase upsert failed: ${resp.status} ${await resp.text()}`);
}

async function patchByStripeCustomerId(customerId, data) {
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?stripe_customer_id=eq.${customerId}`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Content-Profile': DB_SCHEMA,
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(data),
  });
  if (!resp.ok) throw new Error(`Supabase patch failed: ${resp.status} ${await resp.text()}`);
}
