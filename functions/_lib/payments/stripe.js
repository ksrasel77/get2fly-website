// Stripe adapter. Everything Stripe-specific lives in this file.
// Design (per Stripe's current documentation):
//  - Dynamic payment methods: we NEVER send payment_method_types. We send automatic_payment_methods[enabled]=true, so every method switched on in
//    your Stripe Dashboard (cards, Apple Pay, Google Pay, Link ...) appears automatically in the Payment Element.
//  - The browser shows Stripe's Payment Element and confirms the payment with Stripe.js (card data never touches our server) and passes a return_url
//    so redirect-based methods work.
//  - Our server never trusts the browser: it asks Stripe for the PaymentIntent and only treats status "succeeded" with the right amount, currency
//    and our own internal payment id as paid.
// Amounts: Stripe wants the smallest currency unit (cents; whole units for JPY-style currencies; 3-decimal currencies like BHD in fils).
const API = 'https://api.stripe.com';
const ZERO = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);
const UNSUPPORTED = new Set(['ISK', 'UGX', 'HUF', 'TWD']);       // Stripe treats these specially; we refuse them rather than risk a wrong amount
const exp = (c) => (ZERO.has(c) ? 0 : THREE.has(c) ? 3 : 2);
export const toMinor = (n, c) => Math.round(Number(n) * 10 ** exp(String(c).toUpperCase()));
export const fromMinor = (m, c) => (Number(m) / 10 ** exp(String(c).toUpperCase())).toFixed(2);
const keyMode = (k) => (/^(sk|rk)_live_/.test(k || '') ? 'live' : /^(sk|rk)_test_/.test(k || '') ? 'test' : null);
const pubMode = (k) => (/^pk_live_/.test(k || '') ? 'live' : /^pk_test_/.test(k || '') ? 'test' : null);
const enc = encodeURIComponent;

async function call(env, path, method, params, idem) {
  try {
    const isGet = (method || 'GET') === 'GET', qs = params ? new URLSearchParams(params).toString() : '';
    const r = await fetch(API + path + (isGet && qs ? '?' + qs : ''), { method: method || 'GET', headers: {
      Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }), ...(idem ? { 'Idempotency-Key': idem } : {}), ...(env.STRIPE_API_VERSION ? { 'Stripe-Version': env.STRIPE_API_VERSION } : {}) },
      body: !isGet && qs ? qs : undefined });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, data: j, unreachable: false };
  } catch (e) { return { ok: false, status: 0, data: null, unreachable: true }; }
}
const unknown = (r) => r.unreachable || r.status >= 500 || r.status === 0 || r.status === 429;

// Turns a Stripe PaymentIntent into our normalized answer. Never "paid" unless Stripe says succeeded AND amount, currency and our payment id match.
function normalize(i, a) {
  if (!i || !i.id) return { status: 'unknown' };
  if (!i.metadata || i.metadata.payment_id !== a.paymentId) return { status: 'failed', code: 'reference_mismatch' };       // this intent belongs to some other payment
  if (i.amount !== Number(a.formatted) || String(i.currency).toLowerCase() !== String(a.currency).toLowerCase()) return i.status === 'succeeded' ? { status: 'needs_review', code: 'amount_mismatch', providerCaptureId: i.id } : { status: 'failed', code: 'amount_mismatch' };
  switch (i.status) {
    case 'succeeded': {
      const ch = i.latest_charge && typeof i.latest_charge === 'object' ? i.latest_charge : null, bt = ch && ch.balance_transaction && typeof ch.balance_transaction === 'object' ? ch.balance_transaction : null, card = ch && ch.payment_method_details && ch.payment_method_details.card;
      return { status: 'paid', providerCaptureId: i.id,
        fee: bt ? { amount: fromMinor(bt.fee, bt.currency), currency: String(bt.currency).toUpperCase(), net: fromMinor(bt.net, bt.currency), netCurrency: String(bt.currency).toUpperCase() } : null,
        card: card ? { country: card.country || null, network: card.brand || null, threeDS: card.three_d_secure ? card.three_d_secure.result : null } : null };
    }
    case 'canceled': return { status: 'cancelled' };
    case 'processing': return { status: 'pending', code: 'processing' };
    case 'requires_action': return { status: 'pending', code: 'requires_action' };                 // 3D Secure / wallet step still in progress
    case 'requires_confirmation': return { status: 'pending', code: 'requires_confirmation' };
    case 'requires_capture': {                                                                     // money is HELD on the card, not taken. NOT paid: the server captures it only after the airline confirms.
      const ch = i.latest_charge && typeof i.latest_charge === 'object' ? i.latest_charge : null, card = ch && ch.payment_method_details && ch.payment_method_details.card;
      return { status: 'authorized', providerCaptureId: i.id, card: card ? { country: card.country || null, network: card.brand || null, threeDS: card.three_d_secure ? card.three_d_secure.result : null } : null };
    }
    case 'requires_payment_method': return { status: 'pending', code: i.last_payment_error ? 'card_declined' : 'no_card' };   // not paid yet; the customer may try another method
    default: return { status: 'unknown' };
  }
}
async function inspect(env, a) {
  const g = await call(env, `/v1/payment_intents/${enc(a.providerPaymentId)}`, 'GET', [['expand[]', 'latest_charge.balance_transaction']]);
  if (unknown(g)) return { status: 'unknown' };
  if (!g.ok) return { status: 'failed', code: 'intent_not_found' };
  return normalize(g.data, a);
}

async function hmacHex(secret, message) {
  const te = new TextEncoder(), key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, te.encode(message)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const safeEqual = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };

function normalizeEvent(ev) {
  const o = (ev.data && ev.data.object) || {}, base = { providerEventId: ev.id, providerType: ev.type };
  switch (ev.type) {
    case 'payment_intent.succeeded': return { ...base, type: 'payment.paid', providerPaymentId: o.id, providerCaptureId: o.id, amount: fromMinor(o.amount, o.currency), currency: String(o.currency).toUpperCase() };
    case 'payment_intent.payment_failed': return { ...base, type: 'payment.attempt_failed', providerPaymentId: o.id };      // the customer can retry on the same intent, so this is NOT final
    case 'payment_intent.canceled': return { ...base, type: 'payment.cancelled', providerPaymentId: o.id };
    case 'refund.created': case 'refund.updated': {
      const st = o.status;
      if (st === 'succeeded') return { ...base, type: 'refund.completed', providerRefundId: o.id, providerCaptureId: o.payment_intent, providerPaymentId: o.payment_intent, amount: fromMinor(o.amount, o.currency), currency: String(o.currency).toUpperCase() };
      if (st === 'failed' || st === 'canceled') return { ...base, type: 'refund.failed', providerRefundId: o.id, providerCaptureId: o.payment_intent, providerPaymentId: o.payment_intent };
      return { ...base, type: 'ignored' };
    }
    case 'charge.dispute.created': return { ...base, type: 'payment.disputed', providerCaptureId: o.payment_intent, providerPaymentId: o.payment_intent };
    default: return { ...base, type: 'ignored' };
  }
}

export const stripe = {
  id: 'stripe',
  label: 'Card, Apple Pay, Google Pay',
  capabilities: { authorizeCapture: true, partialRefund: true, webhooks: true, flow: 'stripe-payment-element' },
  configProblem(env, mode) {
    const sk = env.STRIPE_SECRET_KEY, pk = env.STRIPE_PUBLISHABLE_KEY;
    if (!sk || !pk) return 'Stripe keys are missing (STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY)';
    const km = keyMode(sk), pm = pubMode(pk);
    if (!km || !pm) return 'Stripe keys look wrong (secret keys start with sk_test_ or sk_live_, publishable keys with pk_test_ or pk_live_)';
    if (km !== pm) return 'The Stripe secret key and publishable key are from different modes (test and live)';
    if (km !== mode) return `The Stripe keys are ${km} keys but the payment mode is ${mode}`;
    if (mode === 'live' && String(env.STRIPE_LIVE_OK) !== 'true') return 'Stripe live mode is not confirmed (set STRIPE_LIVE_OK=true only after Stripe has approved your business in writing)';
    return null;
  },
  // Hold first, capture after the airline confirms. Switch off only with STRIPE_HOLD=off (then the card is charged at once, as before).
  holdsFunds: (env) => String(env.STRIPE_HOLD || 'on').toLowerCase() !== 'off',
  webhookConfigured: (env) => !!env.STRIPE_WEBHOOK_SECRET,
  supportsCurrency: (c) => !UNSUPPORTED.has(String(c).toUpperCase()),
  formatAmount: (n, c) => String(toMinor(n, c)),                                           // Stripe's smallest currency unit
  publicConfig: (env) => ({ flow: 'stripe-payment-element', publishableKey: env.STRIPE_PUBLISHABLE_KEY, scriptUrl: 'https://js.stripe.com/v3/' }),
  async clientPayload(providerPaymentId, created, env) {                                   // the client secret is only for the customer's browser; it cannot move money without their payment details
    if (created && created.clientSecret) return { paymentIntentId: providerPaymentId, clientSecret: created.clientSecret };
    const g = await call(env, `/v1/payment_intents/${enc(providerPaymentId)}`);
    return { paymentIntentId: providerPaymentId, clientSecret: g.ok && g.data ? g.data.client_secret : null };
  },
  async createPayment(env, a) {
    const params = { amount: String(a.formatted), currency: String(a.currency).toLowerCase(), 'automatic_payment_methods[enabled]': 'true',      // NOTE: no payment_method_types, ever
      'metadata[payment_id]': a.paymentId, 'metadata[order_ref]': a.orderRef, description: `Get2Fly flight booking ${a.orderRef}` };
    if (String(env.STRIPE_HOLD || 'on').toLowerCase() !== 'off') params.capture_method = 'manual';      // hold the amount; it is captured only when the airline confirms
    const t = String(env.STRIPE_REQUEST_3DS || 'any').toLowerCase();                       // "any" asks for 3D Secure whenever the card supports it; "automatic" lets Stripe decide
    if (t === 'any' || t === 'challenge') params['payment_method_options[card][request_three_d_secure]'] = t;
    const r = await call(env, '/v1/payment_intents', 'POST', params, 'create-' + a.paymentId);
    return r.ok && r.data && r.data.id && r.data.client_secret ? { providerPaymentId: r.data.id, clientSecret: r.data.client_secret } : null;
  },
  confirmPayment: (env, a) => inspect(env, a),       // Stripe.js confirms in the browser; the server only verifies
  getPaymentStatus: (env, a) => inspect(env, a),
  // Takes the held money. Same amount as the hold (never more). Idempotent: a repeated call cannot capture twice.
  async capture(env, a) {
    const r = await call(env, `/v1/payment_intents/${enc(a.providerPaymentId)}/capture`, 'POST', { amount_to_capture: String(a.formatted) }, 'capture-' + a.paymentId);
    if (unknown(r) || !r.ok) { const s = await inspect(env, a); return s.status === 'paid' ? s : (unknown(r) ? { status: 'unknown' } : { status: 'failed', code: 'capture_rejected' }); }
    return inspect(env, a);
  },
  // Lets go of the hold: the customer is never charged. Safe to repeat.
  async release(env, a) {
    const r = await call(env, `/v1/payment_intents/${enc(a.providerPaymentId)}/cancel`, 'POST', { cancellation_reason: 'requested_by_customer' }, 'release-' + a.paymentId);
    if (unknown(r)) return { status: 'unknown' };
    if (r.ok) return { status: 'released' };
    const s = await inspect(env, a); return s.status === 'cancelled' ? { status: 'released' } : { status: 'failed', code: 'release_rejected' };
  },
  async refundPayment(env, a) {
    const r = await call(env, '/v1/refunds', 'POST', { payment_intent: a.providerCaptureId, amount: String(toMinor(a.amount, a.currency)), 'metadata[refund_key]': a.idempotencyKey }, a.idempotencyKey);
    if (unknown(r)) return { status: 'unknown' };
    if (!r.ok || !r.data) return { status: 'failed', code: 'refund_rejected' };
    const s = r.data.status;
    return { status: s === 'succeeded' ? 'completed' : (s === 'pending' || s === 'requires_action') ? 'pending' : 'failed', providerRefundId: r.data.id };
  },
  // Stripe signs every event: header "Stripe-Signature: t=<time>,v1=<hmac>". We recompute the HMAC with STRIPE_WEBHOOK_SECRET, compare in constant time,
  // and refuse events older than 5 minutes (replay protection).
  async verifyWebhook(env, { headers, rawBody }) {
    const secret = env.STRIPE_WEBHOOK_SECRET, h = headers['stripe-signature'] || headers['Stripe-Signature'];
    if (!secret || !h) return { valid: false };
    const parts = String(h).split(',').map((x) => x.trim().split('=')), t = (parts.find((p) => p[0] === 't') || [])[1], sigs = parts.filter((p) => p[0] === 'v1').map((p) => p[1]);
    if (!t || !sigs.length || !(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) return { valid: false };
    const expected = await hmacHex(secret, `${t}.${rawBody}`);
    if (!sigs.some((s) => safeEqual(String(s), expected))) return { valid: false };
    let ev; try { ev = JSON.parse(rawBody); } catch (e) { return { valid: false }; }
    return ev && ev.id ? { valid: true, event: normalizeEvent(ev) } : { valid: false };
  }
};
