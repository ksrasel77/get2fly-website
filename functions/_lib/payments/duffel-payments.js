// Duffel Payments adapter (payment_intents). Everything Duffel-specific lives in this file.
// Flow (per Duffel's documentation):
//   1. server creates a payment intent for the CUSTOMER amount  -> client_token
//   2. the browser shows Duffel's <duffel-payments> form (cards + 3D Secure are handled by the component)
//   3. server confirms the intent -> the money lands in your Duffel balance (minus Duffel's fee)
//   4. our checkout then buys the ticket from that balance for the SUPPLIER amount
// IMPORTANT: Duffel states this product is "not accepting new customers" and that you must confirm LIVE access with your Duffel contact.
// This adapter therefore refuses to run in live mode until you set DUFFEL_PAYMENTS_LIVE_OK=true after Duffel confirms in writing.
const API = 'https://api.duffel.com';
const hdr = (env, body) => ({ Authorization: `Bearer ${env.DUFFEL_TOKEN}`, 'Duffel-Version': 'v2', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) });
const two = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2);
const COMPONENTS_VERSION = '3.13.1';

async function call(env, path, method, body) {
  try {
    const r = await fetch(API + path, { method: method || 'GET', headers: hdr(env, !!body), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, data: (j && j.data) || null, raw: j, unreachable: false };
  } catch (e) { return { ok: false, status: 0, data: null, raw: null, unreachable: true }; }
}
const unknown = (r) => r.unreachable || r.status >= 500 || r.status === 0;

// Turns a Duffel payment intent into our normalized answer. Never reports "paid" unless Duffel says the intent succeeded.
function normalize(i, a) {
  if (!i || i.id == null) return { status: 'unknown' };
  if (i.amount !== a.formatted || i.currency !== a.currency) return i.status === 'succeeded' ? { status: 'needs_review', code: 'amount_mismatch', providerCaptureId: i.id } : { status: 'failed', code: 'amount_mismatch' };
  switch (i.status) {
    case 'succeeded': return { status: 'paid', providerCaptureId: i.id,
      fee: i.fees_amount != null ? { amount: i.fees_amount, currency: i.fees_currency || i.currency, net: i.net_amount, netCurrency: i.net_currency } : null,
      card: { country: i.card_country_code || null, network: i.card_network || null } };
    case 'cancelled': return { status: 'cancelled' };
    case 'processing': return { status: 'pending', code: 'processing' };
    case 'requires_action': return { status: 'pending', code: 'requires_action' };           // 3D Secure still in progress
    case 'requires_capture': return { status: 'pending', code: 'requires_capture' };         // authorized only: never treated as paid
    case 'requires_confirmation': return { status: 'pending', code: 'requires_confirmation' };
    case 'requires_payment_method': return { status: 'pending', code: 'no_card' };            // the customer has not paid yet, or the card was declined
    default: return { status: 'unknown' };
  }
}
async function inspect(env, a, doConfirm) {
  const g = await call(env, `/payments/payment_intents/${encodeURIComponent(a.providerPaymentId)}`);
  if (unknown(g)) return { status: 'unknown' };
  if (!g.ok) return { status: 'failed', code: 'intent_not_found' };
  let r = normalize(g.data, a);
  if (doConfirm && r.status === 'pending' && r.code === 'requires_confirmation') {            // the card was entered; confirming is safe to repeat (Duffel ignores repeats)
    const c = await call(env, `/payments/payment_intents/${encodeURIComponent(a.providerPaymentId)}/actions/confirm`, 'POST', {});
    if (unknown(c)) return { status: 'unknown' };
    if (!c.ok) return { status: 'failed', code: 'confirm_rejected' };
    r = normalize(c.data, a);
  }
  return r;
}

export const duffelPayments = {
  id: 'duffel_payments',
  label: 'Credit or debit card',
  capabilities: { authorizeCapture: false, partialRefund: true, webhooks: false, flow: 'duffel-payments' },
  configProblem(env, mode) {
    if (!env.DUFFEL_TOKEN) return 'Duffel token is missing';
    if (mode === 'live' && String(env.DUFFEL_PAYMENTS_LIVE_OK) !== 'true') return 'Duffel Payments live access is not confirmed (set DUFFEL_PAYMENTS_LIVE_OK=true only after Duffel confirms it in writing)';
    return null;
  },
  supportsCurrency: () => true,
  formatAmount: (n) => two(n),
  publicConfig: (env) => ({ flow: 'duffel-payments', componentUrl: env.DUFFEL_COMPONENTS_URL || `https://assets.duffel.com/components/${env.DUFFEL_COMPONENTS_VERSION || COMPONENTS_VERSION}/duffel-payments.js` }),
  // The client token is created with the intent. If the same checkout is opened again we ask Duffel for it again.
  async clientPayload(providerPaymentId, created, env) {
    if (created && created.clientToken) return { paymentIntentId: providerPaymentId, clientToken: created.clientToken };
    const g = await call(env, `/payments/payment_intents/${encodeURIComponent(providerPaymentId)}`);
    return { paymentIntentId: providerPaymentId, clientToken: g.ok && g.data ? g.data.client_token : null };
  },
  async createPayment(env, a) {
    const r = await call(env, '/payments/payment_intents', 'POST', { data: { amount: a.formatted, currency: a.currency } });
    return r.ok && r.data && r.data.id && r.data.client_token ? { providerPaymentId: r.data.id, clientToken: r.data.client_token } : null;
  },
  confirmPayment: (env, a) => inspect(env, a, true),
  getPaymentStatus: (env, a) => inspect(env, a, false),
  async refundPayment(env, a) {
    // Duffel's refunds API is marked "preview" in their docs, so the result is always read back before we trust it.
    const r = await call(env, '/payments/refunds', 'POST', { data: { payment_intent_id: a.providerCaptureId, currency: a.currency, amount: two(a.amount) } });
    if (unknown(r)) return { status: 'unknown' };
    if (!r.ok || !r.data) return { status: 'failed', code: 'refund_rejected' };
    const s = r.data.status;
    return { status: s === 'succeeded' ? 'completed' : s === 'pending' ? 'pending' : 'failed', providerRefundId: r.data.id };
  },
  verifyWebhook: async () => ({ valid: false })     // Duffel documents no payment webhooks: payments are verified by asking Duffel (confirmPayment / getPaymentStatus)
};
