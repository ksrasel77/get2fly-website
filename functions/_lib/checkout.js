// Provider-independent checkout workflow and state machine.
// payment: pending -> processing -> paid -> (refund_pending -> partially_refunded|refunded) ; any -> needs_review
// order:   pending -> processing -> confirmed ; pending|processing -> failed ; any -> needs_review
// Only this server code changes these statuses (database triggers reject illegal jumps). The browser can never mark anything paid or confirmed.
import * as L from './ledger.js';
import { configuredProvider, adapterFor, enabledProviderNames } from './payments/index.js';
import { getSupplier, supplierOf, orderIdColumns, airlineOrderId } from './suppliers/index.js';
import { priceQuote, PricingError } from './pricing.js';
import { sendConfirmation } from './email.js';
import { Fail } from './http.js';

const KEY = /^[A-Za-z0-9_-]{16,64}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newRef = () => 'G2F-' + Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CH[b % 32]).join('');
const two = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2);
const STUCK_MS = 120000;
const logErr = (o) => console.error(JSON.stringify({ app: 'get2fly', ...o }));

const view = (order, payment, status, message, extra) => ({ status, orderRef: order.public_ref, paymentId: payment.id, message, ...(extra || {}) });
async function ev(env, order, payment, type, from, to, detail, source, strict) {
  try { await L.event(env, { order_id: order.id, payment_id: payment && payment.id, source: source || 'api', event_type: type, provider: payment && payment.provider, from_status: from || null, to_status: to || null, detail: detail || null }); }
  catch (e) { if (strict) throw e; logErr({ event: 'audit_write_failed', type, orderRef: order.public_ref }); }
}
const methodLabel = (p) => (adapterFor(p.provider) || {}).label || p.provider;

// ---------------------------------------------------------------- 1. quote + start a checkout (before any money moves)
// Canonical text of an object (sorted keys), used to tell whether the traveler details changed.
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((kk) => [kk, x[kk]])) : x));
const notReady = (why, name) => { logErr({ event: 'payments_not_ready', provider: name, reason: why }); return new Fail(503, 'Online payment is not available right now. Please contact us on WhatsApp.'); };
// The browser may only choose among the methods enabled on the server.
// The supplier used for NEW bookings (SUPPLIER setting). Existing orders use the supplier saved on them (supplierOf).
function currentSupplier(env) { try { return getSupplier(env); } catch (e) { throw notReady(e.message); } }
function pickProvider(env, requested) {
  const enabled = enabledProviderNames(env), name = requested ? String(requested).toLowerCase() : enabled[0];
  if (!enabled.includes(name)) throw new Fail(400, 'This payment method is not available.');
  const cfg = configuredProvider(env, undefined, name);
  if (!cfg.provider) throw notReady(cfg.error, name);
  return cfg.provider;
}
function priced(env, provider, offer, source) {
  try { return priceQuote(env, { source, supplier: offer.total, base: offer.base, tax: offer.tax, currency: offer.currency, travelers: offer.passengers.length, provider: provider.name, cabin: offer.cabin, route: offer.route }); }
  catch (e) {
    if (!(e instanceof PricingError)) throw e;
    logErr({ event: 'pricing_error', code: e.code, currency: offer.currency });
    throw new Fail(e.code === 'currency_unsupported' || e.code === 'fee_too_high' ? 400 : 503, e.code === 'currency_unsupported' ? 'Online booking is not available in this currency yet. Please contact us on WhatsApp.' : 'This fare cannot be priced online right now.', { code: e.code });
  }
}
async function freshOffer(env, offerId, D) {
  const off = await D.getOffer(env, offerId);
  if (off.outcome === 'expired') throw new Fail(410, 'This fare has expired. Please search again.', { code: 'offer_expired' });
  if (off.outcome !== 'ok') throw new Fail(503, 'The airline service is temporarily unavailable. Please try again.');
  return off.offer;
}
const money2 = (n) => (n == null ? null : two(n));

// What the customer sees BEFORE paying: itemized price, the airline's fare rules and baggage. Everything is computed here, never in the browser.
export async function buildQuote(env, body) {
  const offerId = String(body.offerId || ''); if (!offerId || offerId.length > 120) throw new Fail(400, 'Invalid request.');
  const D = currentSupplier(env), provider = pickProvider(env, body.provider), offer = await freshOffer(env, offerId, D);
  if (!provider.supportsCurrency(offer.currency)) throw new Fail(400, `Payments in ${offer.currency} are not supported for this fare.`, { code: 'currency_unsupported' });
  const q = priced(env, provider, offer, D.name);
  return { offerId, provider: provider.name, currency: q.currency, travelers: offer.passengers.length, expiresAt: offer.expiresAt || null, airline: offer.airline, cabin: offer.cabinName || offer.cabin,
    price: { baseFare: money2(q.baseFare), taxes: money2(q.taxes), supplierTotal: two(q.supplier), serviceFee: two(q.serviceFee), total: two(q.total) },
    conditions: offer.conditions, baggage: offer.slices.map((x) => ({ from: x.from, to: x.to, checked: x.baggage.checked, carryOn: x.baggage.carryOn })) };
}

export async function startCheckout(env, body) {
  if (!L.ledgerReady(env)) throw notReady('ledger not configured');
  const provider = pickProvider(env, body.provider), key = String(body.idempotencyKey || ''), offerId = String(body.offerId || ''), quoted = Number(body.quotedTotal);
  if (!KEY.test(key) || !offerId || offerId.length > 120 || !(quoted > 0)) throw new Fail(400, 'Invalid request.');
  const D = currentSupplier(env), v = D.validateRequest(body); if (!v.ok) throw new Fail(400, v.error);

  let order = await L.find(env, 'orders', `idempotency_key=eq.${encodeURIComponent(key)}`);
  if (order) {                                               // same checkout sent again (double click, retry, second tab, refresh)
    if (order.offer_id !== offerId) throw new Fail(409, 'This checkout belongs to a different flight. Please refresh the page.');
    const { route, ...saved } = order.booking_request || {};
    const pay = await L.find(env, 'payments', `order_id=eq.${order.id}&status=in.(pending,authorized,processing,paid)&order=created_at.desc`);
    // Details or payment method changed since the order was saved: the browser must start a new checkout (the saved traveler snapshot is what gets booked).
    if (canon(saved) !== canon(v.clean) || (pay && pay.provider !== provider.name)) throw new Fail(409, 'Your details changed. Please review and confirm again.', { code: 'details_changed' });
    if (pay && pay.provider_payment_id && order.status === 'pending' && ['pending', 'authorized'].includes(pay.status)) {
      return { paymentId: pay.id, orderRef: order.public_ref, provider: pay.provider, mode: pay.mode, clientPayload: await provider.clientPayload(pay.provider_payment_id, null, env), amount: two(order.amount), currency: order.currency, fee: two(order.fee_amount), reused: true };
    }
    throw new Fail(409, 'This checkout has already been used. Please check your booking status or refresh the page.', { orderRef: order.public_ref, paymentId: pay && pay.id });
  }

  const offer = await freshOffer(env, offerId, D), map = D.mapPassengers(offer, v.clean);
  if (!map.ok) throw new Fail(400, map.error);              // find problems BEFORE taking money
  if (!provider.supportsCurrency(offer.currency)) throw new Fail(400, `Payments in ${offer.currency} are not supported for this fare.`);
  const q = priced(env, provider, offer, D.name), total = q.total;
  if (Math.abs(quoted - total) > 0.005) throw new Fail(409, 'The price changed since you last looked. Please review the new total.', { code: 'price_changed', newTotal: two(total) });   // the customer must pay exactly what they saw

  const row = { public_ref: newRef(), idempotency_key: key, offer_id: offerId, supplier: D.name, amount: two(total), fare_amount: two(q.supplier), fee_amount: two(q.serviceFee), currency: offer.currency, travelers: offer.passengers.length, booking_request: { ...v.clean, route: offer.route } };
  try { order = await L.insert(env, 'orders', row); }
  catch (e) {
    if (e.code !== 'conflict') throw e;
    order = await L.find(env, 'orders', `idempotency_key=eq.${encodeURIComponent(key)}`);           // lost a race with the same checkout
    if (!order) { row.public_ref = newRef(); order = await L.insert(env, 'orders', row); }          // reference collision: retry once
    else throw new Fail(409, 'This checkout is already in progress. Please wait a moment and try again.', { orderRef: order.public_ref });
  }
  // Cost estimates and the rule used, kept for accounting (supplier_amount = fare_amount, customer_amount = amount). Never blocks a sale.
  await L.patch(env, 'orders', order.id, { pricing: q.internal }).catch(() => logErr({ event: 'pricing_not_saved', orderRef: order.public_ref }));
  const payment = await L.insert(env, 'payments', { order_id: order.id, provider: provider.name, mode: provider.mode, amount: two(total), currency: offer.currency });
  let created = null;
  try { created = await provider.createPayment(env, { paymentId: payment.id, orderRef: order.public_ref, amount: total, currency: offer.currency, formatted: provider.formatAmount(total, offer.currency) }); } catch (e) { created = null; }
  if (!created || !created.providerPaymentId) {
    await L.cas(env, 'payments', payment.id, ['pending'], { status: 'failed', failure_code: 'create_failed' });
    await L.cas(env, 'orders', order.id, ['pending'], { status: 'failed', last_error: 'payment could not be created' });
    throw new Fail(502, 'We could not start the payment. Please try again.');
  }
  await L.patch(env, 'payments', payment.id, { provider_payment_id: created.providerPaymentId });
  await ev(env, order, payment, 'payment_created', null, 'pending', { amount: two(total), currency: offer.currency, supplier: two(q.supplier), serviceFee: two(q.serviceFee) }, 'api', true);
  return { paymentId: payment.id, orderRef: order.public_ref, provider: provider.name, mode: provider.mode, clientPayload: await provider.clientPayload(created.providerPaymentId, created, env), amount: two(total), currency: offer.currency, fee: two(q.serviceFee) };
}

// ---------------------------------------------------------------- 2. complete: verify payment, then book (safe to call many times)
export async function completeCheckout(env, body, depth = 0) {
  const id = String(body.paymentId || ''); if (!UUID.test(id)) throw new Fail(400, 'Invalid request.');
  if (!L.ledgerReady(env)) throw new Fail(503, 'Online payment is not available right now.');
  const payment = await L.find(env, 'payments', `id=eq.${id}`); if (!payment) throw new Fail(404, 'Payment not found.');
  const order = await L.find(env, 'orders', `id=eq.${payment.order_id}`);
  const adapter = adapterFor(payment.provider);
  const cfg = configuredProvider(env, undefined, payment.provider);
  if (!adapter || !cfg.provider) { logErr({ event: 'provider_unavailable', provider: payment.provider, reason: cfg.error }); throw new Fail(503, 'Online payment is not available right now.'); }
  const provider = cfg.provider;

  // Already finished? Return the stored result (idempotent).
  if (order.status === 'confirmed') return confirmedView(order, payment);
  if (order.status === 'needs_review' || payment.status === 'needs_review') return view(order, payment, 'needs_review', isHeld(env, payment) ? heldReviewMsg(order) : reviewMsg(order));
  if (order.status === 'failed' || order.status === 'cancelled') return view(order, payment, payment.status === 'refunded' ? 'refunded' : 'failed', failedMsg(payment));
  if (['refund_pending', 'partially_refunded', 'refunded', 'failed', 'cancelled'].includes(payment.status)) return view(order, payment, 'failed', failedMsg(payment));

  const stuck = Date.now() - Date.parse(payment.status === 'paid' ? order.updated_at : payment.updated_at) > STUCK_MS;
  if (payment.status === 'processing' || (payment.status === 'paid' && order.status === 'processing')) {
    if (!stuck) return view(order, payment, 'processing', 'We are processing your booking. Please do not pay again.');
    return markReview(env, order, payment, 'request_stalled');
  }

  if (payment.status === 'pending' || payment.status === 'authorized') {
    // Before taking money: is the fare still valid and unchanged?
    const off = await supplierOf(order).getOffer(env, order.offer_id);
    if (off.outcome === 'unavailable') throw new Fail(503, 'The airline service is temporarily unavailable. You have not been charged. Please try again.');
    if (off.outcome === 'expired' || Number(off.offer.total) !== Number(order.fare_amount)) {
      const hp = configuredProvider(env, undefined, payment.provider).provider;
      if (holdsFunds(env, hp) && hp.release && payment.provider_payment_id) { try { await hp.release(env, { providerPaymentId: payment.provider_payment_id, paymentId: payment.id }); } catch (e) { logErr({ event: 'hold_release_failed', orderRef: order.public_ref }); } }   // the card was only held: let it go
      await L.cas(env, 'payments', payment.id, ['pending', 'authorized'], { status: 'cancelled', failure_code: off.outcome === 'expired' ? 'offer_expired' : 'price_changed' });
      await L.cas(env, 'orders', order.id, ['pending'], { status: 'cancelled', last_error: off.outcome === 'expired' ? 'offer expired' : 'price changed' });
      await ev(env, order, payment, 'checkout_cancelled', 'pending', 'cancelled', { reason: off.outcome === 'expired' ? 'offer_expired' : 'price_changed' });
      return view(order, payment, 'failed', 'The fare changed or expired before payment. You have not been charged. Please search again.');
    }
    const claimed = await L.cas(env, 'payments', payment.id, ['pending', 'authorized'], { status: 'processing' });
    if (!claimed) return depth < 2 ? completeCheckout(env, body, depth + 1) : view(order, payment, 'processing', 'We are processing your booking. Please do not pay again.');
    const pay = claimed;
    let res; try { res = await provider.confirmPayment(env, { providerPaymentId: pay.provider_payment_id, paymentId: pay.id, amount: Number(pay.amount), currency: pay.currency, formatted: provider.formatAmount(Number(pay.amount), pay.currency) }); } catch (e) { res = { status: 'unknown' }; }
    if (res.status === 'paid') {
      try { await L.cas(env, 'payments', pay.id, ['processing'], { status: 'paid', provider_capture_id: res.providerCaptureId }); }
      catch (e) {
        logErr({ event: 'PAID_BUT_NOT_RECORDED', orderRef: order.public_ref, paymentId: pay.id, captureId: res.providerCaptureId, code: e.code });
        throw new Fail(503, `We received your payment but could not finish recording it. Please do not pay again. Contact us on WhatsApp with reference ${order.public_ref}.`, { orderRef: order.public_ref });
      }
      if (res.fee || res.card) await L.patch(env, 'payments', pay.id, { ...(res.fee ? { provider_fee: res.fee.amount, provider_fee_currency: res.fee.currency, provider_net: res.fee.net } : {}), ...(res.card ? { card_country: res.card.country, card_network: res.card.network } : {}) }).catch(() => logErr({ event: 'provider_fee_not_saved', orderRef: order.public_ref }));   // accounting detail: never blocks the booking
      await ev(env, order, pay, 'payment_paid', 'processing', 'paid', { captureId: res.providerCaptureId });
      return bookFlight(env, provider, order, { ...pay, status: 'paid', provider_capture_id: res.providerCaptureId });
    }
    if (res.status === 'authorized') {                                  // the card is HELD. The airline is asked next; the money is captured only if it confirms.
      await ev(env, order, pay, 'payment_authorized', 'processing', null, { intentId: res.providerCaptureId });
      return bookFlight(env, provider, order, pay, true);
    }
    if (res.status === 'pending') { await L.cas(env, 'payments', pay.id, ['processing'], { status: 'pending', ...(res.providerCaptureId ? { provider_capture_id: res.providerCaptureId } : {}) }); await ev(env, order, pay, 'payment_pending', 'processing', 'pending', { code: res.code }); return view(order, pay, 'payment_pending', res.code === 'not_approved' ? 'The payment has not been approved yet.' : 'Your payment is still being processed. Please do not pay again.'); }
    if (res.status === 'failed' || res.status === 'cancelled') {
      await L.cas(env, 'payments', pay.id, ['processing'], { status: res.status, failure_code: res.code || res.status });
      await L.cas(env, 'orders', order.id, ['pending'], { status: 'failed', last_error: 'payment ' + (res.code || res.status) });
      await ev(env, order, pay, 'payment_' + res.status, 'processing', res.status, { code: res.code });
      return view(order, pay, 'failed', 'The payment was not completed. You have not been charged.');
    }
    // unknown or needs_review (money may have moved): never guess
    await L.cas(env, 'payments', pay.id, ['processing'], { status: 'needs_review', failure_code: res.code || 'unknown_outcome', ...(res.providerCaptureId ? { provider_capture_id: res.providerCaptureId } : {}) });
    await L.cas(env, 'orders', order.id, ['pending'], { status: 'needs_review', last_error: 'payment outcome unclear' });
    await ev(env, order, pay, 'payment_needs_review', 'processing', 'needs_review', { code: res.code });
    return view(order, pay, 'needs_review', reviewMsg(order));
  }
  if (payment.status === 'paid') return bookFlight(env, provider, order, payment);    // resume: paid earlier, booking not finished
  return view(order, payment, 'processing', 'We are processing your booking. Please do not pay again.');
}

const reviewMsg = (o) => `We received your payment, but we need to check your booking. Please do not pay again. We will contact you soon. Your reference is ${o.public_ref}.`;
const airlineErrorMsg = (o) => `The airline had a temporary problem while confirming your booking. Your payment was received and is safe. Please do not pay again. We are checking with the airline and will contact you soon. Your reference is ${o.public_ref}.`;
// Hold-first checkout: while the airline has not confirmed, the customer's card is only HELD, not charged.
const holdsFunds = (env, provider) => !!(provider && provider.holdsFunds && provider.holdsFunds(env));
const isHeld = (env, payment) => { const a = adapterFor(payment.provider); return !!(a && a.holdsFunds && a.holdsFunds(env)) && payment.status !== 'paid' && !payment.provider_capture_id; };
const heldReviewMsg = (o) => `We could not confirm your booking with the airline yet. Your card has not been charged: the amount is only held, and it is taken only if the airline confirms. Please do not pay again. We will contact you soon. Your reference is ${o.public_ref}.`;
const heldAirlineErrorMsg = (o) => `The airline had a temporary problem while confirming your booking. Your card has not been charged: the amount is only held, and it is taken only if the airline confirms. Please do not pay again. We are checking with the airline and will contact you soon. Your reference is ${o.public_ref}.`;
const notChargedMsg = 'The airline could not confirm your booking, so you have not been charged. Please try another flight.';
const failedMsg = (p) => (p.status === 'refunded' ? 'The booking could not be completed and your payment has been refunded.' : p.status === 'refund_pending' || p.status === 'partially_refunded' ? 'The booking could not be completed. Your refund is being processed.' : 'The booking was not completed. You have not been charged.');
function confirmedView(order, payment) {
  return view(order, payment, 'confirmed', 'Your booking is confirmed.', { bookingReference: order.booking_reference, ticketStatus: order.ticket_status, emailSent: !!order.confirmation_sent_at, liveMode: payment.mode === 'live',
    paid: { amount: two(order.amount), currency: order.currency, fee: two(order.fee_amount), method: methodLabel(payment) } });
}
async function markReview(env, order, payment, code, info) {
  // The payment is only flagged when ITS outcome is unclear. If it was verified as paid and only the booking is uncertain, it stays paid.
  if (['processing', 'pending', 'authorized'].includes(payment.status)) await L.cas(env, 'payments', payment.id, ['processing', 'pending', 'authorized'], { status: 'needs_review', failure_code: code }).catch(() => null);
  await L.cas(env, 'orders', order.id, ['pending', 'processing'], { status: 'needs_review', last_error: code }).catch(() => null);
  await ev(env, order, payment, 'marked_needs_review', null, 'needs_review', { code, ...(info || {}) });
  // An airline-side error gets a clearer message. The state change and the refund rules are unchanged.
  const held = isHeld(env, payment);
  return view(order, payment, 'needs_review', info && info.reason === 'supplier_error' ? (held ? heldAirlineErrorMsg(order) : airlineErrorMsg(order)) : (held ? heldReviewMsg(order) : reviewMsg(order)));
}
const scrub = (req) => ({ contact: { email: req.contact.email }, passengers: req.passengers.map((p) => ({ type: p.type, firstName: p.firstName, lastName: p.lastName })), route: req.route });

// ---------------------------------------------------------------- 3. book with Duffel (only after the payment is recorded as paid)
async function bookFlight(env, provider, order, payment, held) {
  const claimed = await L.cas(env, 'orders', order.id, ['pending'], { status: 'processing', attempts: order.attempts + 1 });
  if (!claimed) { const o = await L.find(env, 'orders', `id=eq.${order.id}`); return o.status === 'confirmed' ? confirmedView(o, payment) : view(o, payment, o.status === 'needs_review' ? 'needs_review' : 'processing', o.status === 'needs_review' ? reviewMsg(o) : 'We are processing your booking. Please do not pay again.'); }
  order = claimed; const req = order.booking_request, D = supplierOf(order);
  const off = await D.getOffer(env, order.offer_id);
  if (off.outcome === 'unavailable') return markReview(env, order, payment, 'duffel_unavailable_after_payment');
  let result;
  if (off.outcome === 'expired' || Number(off.offer.total) !== Number(order.fare_amount)) result = { outcome: 'rejected', message: 'The fare changed or expired.' };
  else { const map = D.mapPassengers(off.offer, req); result = map.ok ? await D.createOrder(env, { offerId: order.offer_id, passengers: map.list, amount: off.offer.total, currency: off.offer.currency }) : { outcome: 'rejected', message: map.error }; }

  // Held card: take the money first (it is already reserved). If that cannot be done, the booking is NOT confirmed and a person checks.
  const finish = async (dOrder, recovered) => {
    if (!held) return confirmOrder(env, order, payment, dOrder, recovered);
    const c = await settleHold(env, order, payment, dOrder);
    if (!c.ok) return markReview(env, order, payment, 'capture_failed_after_booking', { reason: c.code });
    return confirmOrder(env, order, c.payment, dOrder, recovered);
  };
  if (result.outcome === 'confirmed') return finish(result.order);
  if (result.outcome === 'rejected') {                       // Duffel clearly refused: no booking exists, so refunding is safe
    await L.cas(env, 'orders', order.id, ['processing'], { status: 'failed', last_error: result.message });
    await ev(env, order, payment, 'booking_rejected', 'processing', 'failed', { message: result.message, ...(result.info || {}) });
    if (held) {                                                // nothing was charged: let go of the hold, no refund and no fee lost
      const rel = await provider.release(env, { providerPaymentId: payment.provider_payment_id, paymentId: payment.id }).catch(() => ({ status: 'unknown' }));
      if (rel.status === 'released') {
        await L.cas(env, 'payments', payment.id, ['processing'], { status: 'cancelled', failure_code: 'booking_rejected_hold_released' });
        await ev(env, order, payment, 'hold_released', 'processing', 'cancelled', { reason: 'booking_rejected' });
        return view(order, payment, 'failed', notChargedMsg);
      }
      await L.cas(env, 'payments', payment.id, ['processing'], { status: 'needs_review', failure_code: 'hold_release_failed' });
      await ev(env, order, payment, 'hold_release_failed', 'processing', 'needs_review', { status: rel.status });
      return view(order, payment, 'needs_review', 'The airline could not confirm your booking. Your card has not been charged. We are releasing the hold and will contact you soon. Your reference is ' + order.public_ref + '.');
    }
    const rf = await refundPayment(env, { paymentId: payment.id, reason: 'booking rejected by supplier', requestedBy: 'system', idempotencyKey: 'auto-' + payment.id }).catch((e) => ({ error: e }));
    const done = rf && rf.status === 'completed';
    return view(order, payment, done ? 'refunded' : 'failed', done ? 'The airline could not confirm your booking, so your payment has been refunded.' : `The airline could not confirm your booking. Your refund is being processed. Reference ${order.public_ref}.`);
  }
  // unknown outcome: Duffel may or may not have created the order. Look for it; never refund automatically.
  const info = result.info || null;
  await ev(env, order, payment, 'booking_outcome_unknown', 'processing', null, { attempt: order.attempts, ...(info || {}) });
  const look = () => D.findRecentOrder(env, { lastName: req.passengers[0].lastName, amount: off.offer.total, currency: off.offer.currency, route: req.route, since: Date.parse(order.created_at) });
  let found = await look();
  // A slow airline (accepted but not answered yet, or a timeout): give it a few seconds and look again before asking a person.
  if (found.outcome !== 'found' && info && (info.reason === 'accepted_pending' || info.reason === 'timeout')) {
    for (let i = 0; i < 3 && found.outcome !== 'found'; i++) { await new Promise((r) => setTimeout(r, 2000)); found = await look(); }
  }
  if (found.outcome === 'found') return finish(found.order, true);
  return markReview(env, order, payment, 'booking_outcome_unknown', info);
}

// If the customer's card is only HELD, take the money now. Does nothing when the payment is already paid or the provider has no hold on it.
// Never captures more than the hold, and only when the provider itself says the hold is in place.
async function settleHold(env, order, payment, dOrder) {
  if (payment.status === 'paid') return { ok: true, payment };
  const ad = adapterFor(payment.provider), cfg = configuredProvider(env, undefined, payment.provider);
  if (!ad || !ad.capture || !cfg.provider || !payment.provider_payment_id) return { ok: true, payment };
  const a = { providerPaymentId: payment.provider_payment_id, paymentId: payment.id, amount: Number(payment.amount), currency: payment.currency, formatted: ad.formatAmount(Number(payment.amount), payment.currency) };
  let st; try { st = await ad.getPaymentStatus(env, a); } catch (e) { st = { status: 'unknown' }; }
  if (st.status === 'paid') {                                  // captured earlier (for example by a retry): just record it
    await L.cas(env, 'payments', payment.id, ['processing', 'needs_review'], { status: 'paid', provider_capture_id: st.providerCaptureId, failure_code: null }).catch(() => null);
    return { ok: true, payment: { ...payment, status: 'paid', provider_capture_id: st.providerCaptureId } };
  }
  if (st.status !== 'authorized') return { ok: true, payment };      // no hold: leave the old behaviour untouched
  if (dOrder) await L.patch(env, 'orders', order.id, { ...orderIdColumns(supplierOf(order), dOrder.id), booking_reference: dOrder.booking_reference }).catch(() => null);   // so staff can find the airline booking if the capture fails
  const r = await ad.capture(env, a);
  if (r.status !== 'paid' || !r.providerCaptureId) {
    logErr({ event: 'BOOKED_BUT_CAPTURE_FAILED', orderRef: order.public_ref, paymentId: payment.id, duffelOrderId: dOrder && dOrder.id, code: r.code || r.status });
    await L.cas(env, 'payments', payment.id, ['processing'], { status: 'needs_review', failure_code: 'capture_failed' }).catch(() => null);
    await ev(env, order, payment, 'capture_failed', null, 'needs_review', { status: r.status, code: r.code, duffelOrderId: dOrder && dOrder.id });
    return { ok: false, code: r.code || r.status };
  }
  try { await L.cas(env, 'payments', payment.id, ['processing', 'needs_review'], { status: 'paid', provider_capture_id: r.providerCaptureId, failure_code: null }); }
  catch (e) { logErr({ event: 'PAID_BUT_NOT_RECORDED', orderRef: order.public_ref, paymentId: payment.id, captureId: r.providerCaptureId, code: e.code }); }
  if (r.fee || r.card) await L.patch(env, 'payments', payment.id, { ...(r.fee ? { provider_fee: r.fee.amount, provider_fee_currency: r.fee.currency, provider_net: r.fee.net } : {}), ...(r.card ? { card_country: r.card.country, card_network: r.card.network } : {}) }).catch(() => null);
  await ev(env, order, payment, 'payment_captured', 'processing', 'paid', { captureId: r.providerCaptureId });
  return { ok: true, payment: { ...payment, status: 'paid', provider_capture_id: r.providerCaptureId } };
}

export async function confirmOrder(env, order, payment, duffelOrder, recovered) {
  const D = supplierOf(order);
  if (payment && payment.status !== 'paid') {                  // staff paths (reconcile, link, retry): a held card must be captured before the booking is shown as confirmed
    const c = await settleHold(env, order, payment, duffelOrder);
    if (!c.ok) throw new Fail(409, 'The airline booking exists, but the held payment could not be captured. The order stays in review. Check the payment in Stripe.');
    payment = c.payment;
  }
  let saved = true;
  try { await L.cas(env, 'orders', order.id, ['processing', 'needs_review'], { status: 'confirmed', ...orderIdColumns(D, duffelOrder.id), booking_reference: duffelOrder.booking_reference, ticket_status: D.ticketState(duffelOrder), last_error: null, booking_request: scrub(order.booking_request) }); }
  catch (e) { saved = false; logErr({ event: 'BOOKED_BUT_NOT_RECORDED', orderRef: order.public_ref, duffelOrderId: duffelOrder.id, pnr: duffelOrder.booking_reference, code: e.code }); }
  if (saved) await ev(env, order, payment, recovered ? 'booking_recovered' : 'booking_confirmed', 'processing', 'confirmed', { duffelOrderId: duffelOrder.id, ticket: D.ticketState(duffelOrder) });
  const paid = { amount: two(order.amount), currency: order.currency, fee: two(order.fee_amount), method: methodLabel(payment) };
  let sent = false;
  try { const m = await sendConfirmation(env, duffelOrder, paid); sent = !!m.ok; } catch (e) { sent = false; }
  if (saved) { await ev(env, order, payment, sent ? 'email_sent' : 'email_failed', null, null, null); if (sent) await L.patch(env, 'orders', order.id, { confirmation_sent_at: new Date().toISOString() }).catch(() => null); }
  return view(order, payment, 'confirmed', 'Your booking is confirmed.', { bookingReference: duffelOrder.booking_reference, ticketStatus: D.ticketState(duffelOrder), emailSent: sent, liveMode: !!duffelOrder.live_mode, paid });
}

// ---------------------------------------------------------------- 4. refunds (provider independent; duplicate-safe; never guesses)
export async function refundPayment(env, { paymentId, amount, reason, requestedBy, idempotencyKey }) {
  const payment = await L.find(env, 'payments', `id=eq.${paymentId}`); if (!payment) throw new Fail(404, 'Payment not found.');
  const order = await L.find(env, 'orders', `id=eq.${payment.order_id}`);
  const adapter = adapterFor(payment.provider), cfg = configuredProvider(env, undefined, payment.provider);
  if (!adapter || !cfg.provider) throw new Fail(503, 'The payment provider is not available.');
  const key = String(idempotencyKey || ''); if (!key) throw new Fail(400, 'A refund needs an idempotency key.');
  const existing = await L.find(env, 'refunds', `idempotency_key=eq.${encodeURIComponent(key)}`);
  if (existing) return { status: existing.status, refundId: existing.id, duplicate: true };
  if (!['paid', 'partially_refunded'].includes(payment.status) || !payment.provider_capture_id) throw new Fail(409, 'This payment cannot be refunded in its current state.');
  const remaining = Math.round((Number(payment.amount) - Number(payment.refunded_amount)) * 100) / 100;
  const amt = amount == null ? remaining : Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0) || amt > remaining) throw new Fail(400, 'The refund amount is not valid.');
  if (amt < remaining && !cfg.provider.capabilities.partialRefund) throw new Fail(400, 'This payment provider does not support partial refunds.');
  let refund;
  try { refund = await L.insert(env, 'refunds', { payment_id: payment.id, idempotency_key: key, amount: two(amt), currency: payment.currency, reason: String(reason || '').slice(0, 200), requested_by: requestedBy || 'system' }); }
  catch (e) { if (e.code === 'conflict') return { status: 'pending', duplicate: true }; throw e; }
  const moved = await L.cas(env, 'payments', payment.id, ['paid', 'partially_refunded'], { status: 'refund_pending' });
  if (!moved) { await L.cas(env, 'refunds', refund.id, ['pending'], { status: 'failed' }); throw new Fail(409, 'This payment changed while the refund was starting. Please try again.'); }
  await ev(env, order, payment, 'refund_requested', payment.status, 'refund_pending', { amount: two(amt), reason }, requestedBy === 'system' ? 'system' : 'admin');
  let res; try { res = await cfg.provider.refundPayment(env, { providerCaptureId: payment.provider_capture_id, amount: amt, currency: payment.currency, full: amt === remaining && Number(payment.refunded_amount) === 0, idempotencyKey: key }); } catch (e) { res = { status: 'unknown' }; }
  if (res.status === 'completed') {
    const total = Math.round((Number(payment.refunded_amount) + amt) * 100) / 100, final = total >= Number(payment.amount) ? 'refunded' : 'partially_refunded';
    await L.cas(env, 'refunds', refund.id, ['pending'], { status: 'completed', provider_refund_id: res.providerRefundId });
    await L.cas(env, 'payments', payment.id, ['refund_pending'], { status: final, refunded_amount: two(total) });
    await ev(env, order, payment, 'refund_completed', 'refund_pending', final, { amount: two(amt) });
    return { status: 'completed', refundId: refund.id };
  }
  if (res.status === 'pending') return { status: 'pending', refundId: refund.id };            // provider will confirm by webhook
  if (res.status === 'failed') {
    await L.cas(env, 'refunds', refund.id, ['pending'], { status: 'failed' });
    await L.cas(env, 'payments', payment.id, ['refund_pending'], { status: Number(payment.refunded_amount) > 0 ? 'partially_refunded' : 'paid' });
    await ev(env, order, payment, 'refund_failed', 'refund_pending', null, null);
    return { status: 'failed', refundId: refund.id };
  }
  await L.cas(env, 'refunds', refund.id, ['pending'], { status: 'needs_review' });
  await L.cas(env, 'payments', payment.id, ['refund_pending'], { status: 'needs_review', failure_code: 'refund_outcome_unknown' });
  await ev(env, order, payment, 'refund_needs_review', 'refund_pending', 'needs_review', null);
  return { status: 'needs_review', refundId: refund.id };
}

// ---------------------------------------------------------------- 5. webhooks (already signature-verified by the adapter)
export async function applyWebhookEvent(env, providerName, e) {
  const find = async () => (e.providerCaptureId && await L.find(env, 'payments', `provider=eq.${providerName}&provider_capture_id=eq.${encodeURIComponent(e.providerCaptureId)}`))
    || (e.providerPaymentId && await L.find(env, 'payments', `provider=eq.${providerName}&provider_payment_id=eq.${encodeURIComponent(e.providerPaymentId)}`)) || null;
  const payment = await find(), order = payment && await L.find(env, 'orders', `id=eq.${payment.order_id}`);
  const rec = await L.event(env, { order_id: order && order.id, payment_id: payment && payment.id, source: 'webhook', event_type: e.type, provider: providerName, provider_event_id: e.providerEventId, detail: { providerType: e.providerType, amount: e.amount, currency: e.currency } });
  if (rec.duplicate) return { duplicate: true };              // same event delivered twice
  if (!payment) return { ignored: 'unknown payment' };
  switch (e.type) {
    case 'payment.failed': await L.cas(env, 'payments', payment.id, ['pending', 'processing', 'authorized'], { status: 'failed', failure_code: 'provider_denied' }); break;
    case 'payment.cancelled':                                  // the provider cancelled the payment: nothing was charged
      await L.cas(env, 'payments', payment.id, ['pending', 'processing', 'authorized'], { status: 'cancelled', failure_code: 'provider_cancelled' });
      await L.cas(env, 'orders', order.id, ['pending'], { status: 'cancelled', last_error: 'payment cancelled' }); break;
    case 'refund.failed': {                                    // a refund the provider could not complete: a person must look at it
      const row = e.providerRefundId && await L.find(env, 'refunds', `payment_id=eq.${payment.id}&provider_refund_id=eq.${encodeURIComponent(e.providerRefundId)}`);
      if (row) await L.cas(env, 'refunds', row.id, ['pending', 'completed'], { status: 'needs_review' });
      await L.cas(env, 'payments', payment.id, ['paid', 'partially_refunded', 'refund_pending'], { status: 'needs_review', failure_code: 'refund_failed' }); break; }
    case 'payment.paid':                                       // the customer paid but may have closed the page: finish the booking from the server (idempotent; the provider is asked again, the webhook is not trusted)
      if (['pending', 'authorized'].includes(payment.status)) { try { await completeCheckout(env, { paymentId: payment.id }); } catch (er) { logErr({ event: 'webhook_completion_failed', orderRef: order.public_ref, code: er && (er.code || er.status) }); } }
      break;
    case 'payment.reversed': case 'payment.disputed':          // chargeback or reversal: a person must review it
      await L.cas(env, 'payments', payment.id, ['paid', 'partially_refunded', 'refund_pending'], { status: 'needs_review', failure_code: e.type });
      await L.cas(env, 'orders', order.id, ['confirmed'], { status: 'needs_review', last_error: e.type }); break;
    case 'refund.completed': {                                 // a refund finished (ours, or started outside our system)
      const amt0 = Math.round(Number(e.amount) * 100) / 100;
      let row = e.providerRefundId && await L.find(env, 'refunds', `payment_id=eq.${payment.id}&provider_refund_id=eq.${encodeURIComponent(e.providerRefundId)}`);
      if (!row && amt0 > 0) row = await L.find(env, 'refunds', `payment_id=eq.${payment.id}&status=eq.pending&amount=eq.${two(amt0)}&order=created_at.desc`);   // ours: the webhook was faster than our own bookkeeping
      if (row) {
        const done = await L.cas(env, 'refunds', row.id, ['pending'], { status: 'completed', provider_refund_id: row.provider_refund_id || e.providerRefundId });
        if (done) { const tot = Math.round((Number(payment.refunded_amount) + Number(row.amount)) * 100) / 100; await L.cas(env, 'payments', payment.id, ['refund_pending'], { status: tot >= Number(payment.amount) ? 'refunded' : 'partially_refunded', refunded_amount: two(tot) }); }
        break;
      }
      const amt = Math.round(Number(e.amount) * 100) / 100; if (!(amt > 0)) break;
      const total = Math.round((Number(payment.refunded_amount) + amt) * 100) / 100;
      if (total > Number(payment.amount)) { await L.cas(env, 'payments', payment.id, ['paid', 'partially_refunded', 'refund_pending'], { status: 'needs_review', failure_code: 'refund_exceeds_payment' }); break; }
      await L.insert(env, 'refunds', { payment_id: payment.id, idempotency_key: 'webhook-' + e.providerEventId, provider_refund_id: e.providerRefundId, amount: two(amt), currency: payment.currency, status: 'completed', reason: 'refund recorded from provider', requested_by: 'provider' }).catch((er) => { if (er.code !== 'conflict') throw er; });
      await L.cas(env, 'payments', payment.id, ['paid', 'partially_refunded', 'refund_pending'], { status: total >= Number(payment.amount) ? 'refunded' : 'partially_refunded', refunded_amount: two(total) }); break; }
    default: break;                                            // payment.paid / pending: our own capture flow owns these states; the event is only logged
  }
  return { applied: e.type };
}

// ---------------------------------------------------------------- 6. recovery: look again at an order that needs review
export async function reconcileOrder(env, orderId) {
  const order = await L.find(env, 'orders', `id=eq.${orderId}`); if (!order) throw new Fail(404, 'Order not found.');
  const payment = await L.find(env, 'payments', `order_id=eq.${order.id}&order=created_at.desc`);
  if (order.status === 'confirmed') return { result: 'already_confirmed' };
  const req = order.booking_request || {}, D = supplierOf(order);
  const found = req.passengers ? await D.findRecentOrder(env, { lastName: req.passengers[0].lastName, amount: order.fare_amount, currency: order.currency, route: req.route, since: Date.parse(order.created_at) }) : { outcome: 'none' };
  if (found.outcome === 'found') { await confirmOrder(env, order, payment, found.order, true); return { result: 'booking_found_and_linked', bookingReference: found.order.booking_reference }; }
  return { result: found.outcome === 'unavailable' ? 'supplier_unavailable' : 'no_booking_found' };
}

// ---------------------------------------------------------------- 7. staff: "Confirm this order" for an order that needs review
// Safe by design: (1) the payment must be recorded as paid, (2) Duffel is searched FIRST so an existing booking is linked instead of duplicated,
// (3) the fare must still be available at the same price, (4) at most one attempt every two minutes, (5) a clear refusal never refunds by itself.
export async function retryBooking(env, orderId) {
  const order = await L.find(env, 'orders', `id=eq.${orderId}`); if (!order) throw new Fail(404, 'Order not found.');
  if (order.status !== 'needs_review') throw new Fail(409, 'This order is not waiting for review.');
  if (airlineOrderId(order)) throw new Fail(409, 'This order already has an airline booking. Use "Link a Duffel booking".');
  const D = supplierOf(order);
  const payment = await L.find(env, 'payments', `order_id=eq.${order.id}&order=created_at.desc`);
  let funded = !!payment && payment.status === 'paid';
  if (!funded && payment) {                                      // a held card counts: the provider itself must say the hold is in place
    const ad = adapterFor(payment.provider);
    if (ad && ad.capture) { let st; try { st = await ad.getPaymentStatus(env, { providerPaymentId: payment.provider_payment_id, paymentId: payment.id, amount: Number(payment.amount), currency: payment.currency, formatted: ad.formatAmount(Number(payment.amount), payment.currency) }); } catch (e) { st = { status: 'unknown' }; } funded = st.status === 'authorized'; }
  }
  if (!funded) throw new Fail(409, 'The payment is not recorded as paid or held, so no booking will be made.');
  const req = order.booking_request;
  if (!req || !req.passengers || !req.passengers.length || !req.passengers[0].firstName || !req.contact) throw new Fail(409, 'The traveler details are no longer stored, so this order cannot be booked again.');
  const last = await L.find(env, 'payment_events', `order_id=eq.${order.id}&event_type=eq.admin_retry_booking&order=created_at.desc`);
  if (last && Date.now() - Date.parse(last.created_at) < 120000) throw new Fail(429, 'A booking attempt was just made. Wait two minutes, then check Duffel.');
  const look = () => D.findRecentOrder(env, { lastName: req.passengers[0].lastName, amount: order.fare_amount, currency: order.currency, route: req.route, since: Date.parse(order.created_at) });
  const linked = async (f) => { await confirmOrder(env, order, payment, f.order, true); return { result: 'booking_found_and_linked', bookingReference: f.order.booking_reference }; };
  const found = await look();
  if (found.outcome === 'found') return linked(found);
  if (found.outcome === 'unavailable') return { result: 'supplier_unavailable' };
  const off = await D.getOffer(env, order.offer_id);
  if (off.outcome === 'unavailable') return { result: 'supplier_unavailable' };
  if (off.outcome === 'expired' || Number(off.offer.total) !== Number(order.fare_amount)) return { result: 'offer_gone' };
  const map = D.mapPassengers(off.offer, req); if (!map.ok) return { result: 'rejected', message: map.error };
  await L.patch(env, 'orders', order.id, { attempts: Number(order.attempts) + 1 }).catch(() => null);
  await ev(env, order, payment, 'admin_retry_booking', null, null, { attempt: Number(order.attempts) + 1 }, 'admin');
  const res = await D.createOrder(env, { offerId: order.offer_id, passengers: map.list, amount: off.offer.total, currency: off.offer.currency });
  if (res.outcome === 'confirmed') { await confirmOrder(env, order, payment, res.order, true); return { result: 'booked', bookingReference: res.order.booking_reference }; }
  if (res.outcome === 'rejected') { await ev(env, order, payment, 'booking_retry_rejected', null, null, { message: res.message, ...(res.info || {}) }, 'admin'); return { result: 'rejected', message: res.message }; }
  await ev(env, order, payment, 'booking_retry_unknown', null, null, res.info || null, 'admin');
  const again = await look(); if (again.outcome === 'found') return linked(again);
  return { result: 'still_unknown', reason: res.info && res.info.reason };
}
