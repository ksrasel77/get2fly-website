// Duffel flight supplier. Nothing in here knows about payment providers.
// This file follows the supplier interface described in suppliers/index.js. Other suppliers (e.g. Mystifly) must offer the same functions
// and return orders in the same shape the app already uses (the "common order shape", which is Duffel's order shape today).
export const name = 'duffel';
export const configured = (env) => !!env.DUFFEL_TOKEN;
export const mode = (env) => (String(env.DUFFEL_TOKEN || '').startsWith('duffel_live_') ? 'live' : 'test');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/, PHONE = /^\+\d{7,15}$/, NAME = /^[A-Za-z][A-Za-z '\-]{0,39}$/, DAY = /^\d{4}-\d{2}-\d{2}$/;
const hdr = (env, withBody) => ({ Authorization: `Bearer ${env.DUFFEL_TOKEN}`, 'Duffel-Version': 'v2', Accept: 'application/json', ...(withBody ? { 'Content-Type': 'application/json' } : {}) });
const isChild = (x) => x.type === 'child' || (x.age != null && x.age < 18);

// Checks the booking request from the browser and returns a clean copy (or an error message).
export function validateRequest(body) {
  const c = body.contact, ps = body.passengers;
  if (!c || !Array.isArray(ps) || !ps.length || ps.length > 9) return { ok: false, error: 'Missing required booking details.' };
  if (!EMAIL.test(c.email || '') || !PHONE.test(c.phone || '')) return { ok: false, error: 'Please enter a valid email and mobile number.' };
  const passengers = [];
  for (const p of ps) {
    if (!['mr', 'ms', 'mrs', 'miss'].includes(p.title) || !['m', 'f'].includes(p.gender) || !NAME.test(p.firstName || '') || !NAME.test(p.lastName || '') || !DAY.test(p.bornOn || '')) return { ok: false, error: "Please check each traveler's title, name, gender and date of birth." };
    const passport = p.passport && p.passport.number ? { number: String(p.passport.number).slice(0, 20), country: String(p.passport.country || '').toUpperCase().slice(0, 2), expires: p.passport.expires } : null;
    passengers.push({ type: p.type === 'child' ? 'child' : 'adult', title: p.title, gender: p.gender, firstName: p.firstName, lastName: p.lastName, bornOn: p.bornOn, passport });
  }
  return { ok: true, clean: { contact: { email: c.email, phone: c.phone }, passengers } };
}

// Fare rules as Duffel reports them. null = the airline did not provide this rule (we must say so, never guess).
const cond = (c) => (c == null ? null : { allowed: !!c.allowed, penaltyAmount: c.penalty_amount == null ? null : String(c.penalty_amount), penaltyCurrency: c.penalty_currency || null });
const bagOf = (slice) => {
  let ck = Infinity, co = Infinity;
  for (const sg of slice.segments || []) {
    const bs = (sg.passengers && sg.passengers[0] && sg.passengers[0].baggages) || [];
    ck = Math.min(ck, bs.filter((b) => b.type === 'checked').reduce((a, b) => a + (b.quantity || 0), 0));
    co = Math.min(co, bs.filter((b) => b.type === 'carry_on').reduce((a, b) => a + (b.quantity || 0), 0));
  }
  return { checked: ck === Infinity ? 0 : ck, carryOn: co === Infinity ? 0 : co };
};
export async function getOffer(env, offerId) {
  let r;
  try { r = await fetch(`https://api.duffel.com/air/offers/${encodeURIComponent(offerId)}`, { headers: hdr(env) }); } catch (e) { return { outcome: 'unavailable' }; }
  const j = await r.json().catch(() => null);
  if (r.status >= 500 || !j) return { outcome: 'unavailable' };
  if (!r.ok) return { outcome: 'expired' };
  const d = j.data, s0 = (d.slices || [])[0], p0 = s0 && s0.segments && s0.segments[0] && s0.segments[0].passengers && s0.segments[0].passengers[0];
  const oc = d.conditions || {}, sc = (s0 && s0.conditions) || {};
  return { outcome: 'ok', offer: {
    id: d.id, total: d.total_amount, currency: d.total_currency, base: d.base_amount, tax: d.tax_amount, expiresAt: d.expires_at,
    airline: d.owner ? { name: d.owner.name, iata: d.owner.iata_code } : null,
    cabin: (p0 && p0.cabin_class) || null, cabinName: (p0 && p0.cabin_class_marketing_name) || null,
    conditions: { change: cond(oc.change_before_departure !== undefined ? oc.change_before_departure : sc.change_before_departure), refund: cond(oc.refund_before_departure !== undefined ? oc.refund_before_departure : sc.refund_before_departure) },
    passengers: d.passengers.map((p) => ({ id: p.id, type: isChild(p) ? 'child' : 'adult' })),
    route: s0 ? { from: s0.origin.iata_code, to: s0.destination.iata_code, date: (s0.segments && s0.segments[0] && s0.segments[0].departing_at || '').slice(0, 10) } : null,
    slices: (d.slices || []).map((x) => ({ from: x.origin.iata_code, to: x.destination.iata_code, baggage: bagOf(x) }))
  } };
}

// Matches our travelers to the passenger slots Duffel created for the offer.
export function mapPassengers(offer, clean) {
  const pool = { adult: offer.passengers.filter((x) => x.type === 'adult'), child: offer.passengers.filter((x) => x.type === 'child') };
  if (pool.adult.length !== clean.passengers.filter((p) => p.type !== 'child').length || pool.child.length !== clean.passengers.filter((p) => p.type === 'child').length) return { ok: false, error: 'The travelers do not match your search. Please search again.' };
  const list = clean.passengers.map((p) => {
    const slot = (p.type === 'child' ? pool.child : pool.adult).shift();
    return { id: slot.id, title: p.title, gender: p.gender, given_name: p.firstName, family_name: p.lastName, born_on: p.bornOn, email: clean.contact.email, phone_number: clean.contact.phone,
      ...(p.passport ? { identity_documents: [{ type: 'passport', unique_identifier: p.passport.number, issuing_country_code: p.passport.country, expires_on: p.passport.expires }] } : {}) };
  });
  return { ok: true, list };
}

// outcome: confirmed (order exists) | rejected (Duffel clearly refused: no order exists) | unknown (timeout, 5xx, lost response: an order MAY exist)
export async function createOrder(env, { offerId, passengers, amount, currency }) {
  let r = null;
  try {
    r = await fetch('https://api.duffel.com/air/orders', { method: 'POST', headers: hdr(env, true), signal: AbortSignal.timeout(40000), body: JSON.stringify({ data: { type: 'instant', selected_offers: [offerId], passengers, payments: [{ type: 'balance', amount, currency }] } }) });
  } catch (e) { return { outcome: 'unknown', info: { reason: e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'network_error' } }; }
  const j = await r.json().catch(() => null);
  const err = j && j.errors && j.errors[0];
  // info = what Duffel actually answered (no personal data). It is saved in the order timeline so staff can see WHY an order needs review.
  const info = { httpStatus: r.status, ...(err && err.code ? { errorCode: String(err.code).slice(0, 60) } : {}), ...(err && err.type ? { errorType: String(err.type).slice(0, 60) } : {}), ...(err && err.message ? { message: String(err.message).slice(0, 140) } : {}) };
  if (r.status === 202) return { outcome: 'unknown', info: { ...info, reason: 'accepted_pending' } };         // Duffel accepted the request but the airline has not answered yet
  if (!j || r.status >= 500) return { outcome: 'unknown', info: { ...info, reason: !j ? 'unreadable_reply' : 'supplier_error' } };
  if (!r.ok) return { outcome: 'rejected', message: err && err.message ? String(err.message).slice(0, 140) : 'The airline could not confirm the booking.', info };
  if (!j.data || !j.data.id) return { outcome: 'unknown', info: { ...info, reason: 'unreadable_reply' } };
  return { outcome: 'confirmed', order: j.data };
}

// After an uncertain result: look for an order Duffel may have created (same family name, price and route, created recently).
export async function findRecentOrder(env, { lastName, amount, currency, route, since }) {
  try {
    const r = await fetch(`https://api.duffel.com/air/orders?passenger_name=${encodeURIComponent(lastName)}&limit=20`, { headers: hdr(env) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) return { outcome: 'unavailable' };
    const hit = (j.data || []).find((o) => o.total_currency === currency && Number(o.total_amount) === Number(amount) && Date.parse(o.created_at) >= since
      && (!route || (o.slices && o.slices[0] && o.slices[0].origin.iata_code === route.from && o.slices[0].destination.iata_code === route.to)));
    return hit ? { outcome: 'found', order: hit } : { outcome: 'none' };
  } catch (e) { return { outcome: 'unavailable' }; }
}

// A Duffel order is NOT the same as an issued ticket. Only e-ticket documents prove ticketing.
export function ticketState(order) {
  const tickets = (order.documents || []).filter((d) => d.type === 'electronic_ticket');
  const covered = (order.passengers || []).filter((p) => tickets.some((t) => (t.passenger_ids || []).includes(p.id))).length;
  return covered === 0 ? 'pending' : covered === (order.passengers || []).length ? 'issued' : 'partial';
}

// Fetches one order by its Duffel id (used by the admin tools to verify a booking before linking it).
export async function getOrder(env, id) {
  try {
    const r = await fetch(`https://api.duffel.com/air/orders/${encodeURIComponent(id)}`, { headers: hdr(env) });
    const j = await r.json().catch(() => null);
    if (r.status === 404) return { outcome: 'none' };
    if (!r.ok || !j) return { outcome: 'unavailable' };
    return { outcome: 'ok', order: j.data };
  } catch (e) { return { outcome: 'unavailable' }; }
}

// ---- Search (moved here from /api/search and /api/price so the endpoints do not depend on one supplier) ----
// q: { origin, destination, departureDate, returnDate?, adults, kids, cabin }. Children are searched as age 8 until real ages are collected at checkout.
const searchBody = (q) => {
  const slices = [{ origin: q.origin, destination: q.destination, departure_date: q.departureDate }];
  if (q.returnDate) slices.push({ origin: q.destination, destination: q.origin, departure_date: q.returnDate });
  return JSON.stringify({ data: { slices, passengers: [...Array(q.adults).fill({ type: 'adult' }), ...Array(q.kids).fill({ age: 8 })], cabin_class: q.cabin } });
};
const sliceView = (s) => {
  const g = s.segments || [], a = g[0], z = g[g.length - 1];
  return { from: a.origin.iata_code, to: z.destination.iata_code, dep: a.departing_at, arr: z.arriving_at, duration: s.duration, stops: g.length - 1,
    via: g.slice(0, -1).map((x) => x.destination.iata_code), flights: g.map((x) => ((x.marketing_carrier || {}).iata_code || '') + x.marketing_carrier_flight_number).join(', ') };
};
// Returns { ok:true, liveMode, requestId, offers } or { ok:false, status, error }
export async function search(env, q) {
  try {
    const r = await fetch('https://api.duffel.com/air/offer_requests?return_offers=true&supplier_timeout=12000', { method: 'POST', headers: hdr(env, true), body: searchBody(q) });
    const j = await r.json();
    if (!r.ok) { const m = j && j.errors && j.errors[0] && j.errors[0].message; return { ok: false, status: r.status >= 500 ? 502 : 400, error: m ? String(m).slice(0, 140) : 'Search failed. Please try again.' }; }
    const d = j.data || {};
    const offers = (d.offers || []).sort((a, c) => parseFloat(a.total_amount) - parseFloat(c.total_amount)).slice(0, 40).map((o) => {
      const sl = (o.slices || []).map(sliceView), p0 = (((o.slices || [])[0] || {}).segments || [])[0], pax = (p0 && p0.passengers && p0.passengers[0]) || {};
      const bag = { checked: 0, carryOn: 0 };
      (pax.baggages || []).forEach((x) => { if (x.type === 'checked') bag.checked += x.quantity; if (x.type === 'carry_on') bag.carryOn += x.quantity; });
      const rf = o.conditions && o.conditions.refund_before_departure;
      return { id: o.id, price: o.total_amount, currency: o.total_currency, airline: (o.owner || {}).name, code: (o.owner || {}).iata_code, logo: (o.owner || {}).logo_symbol_url || null,
        cabin: pax.cabin_class_marketing_name || null, baggage: bag, refundable: rf ? !!rf.allowed : null, docsRequired: !!o.passenger_identity_documents_required, expires: o.expires_at, slices: sl };
    });
    return { ok: true, liveMode: !!d.live_mode, requestId: d.id, offers };
  } catch (e) { return { ok: false, status: 502, error: 'Search is temporarily unavailable. Please try again.' }; }
}
// Cheapest fare only (price graph). Returns { ok:true, price, currency } or { ok:false, status }
export async function cheapest(env, q) {
  try {
    const r = await fetch('https://api.duffel.com/air/offer_requests?return_offers=true&supplier_timeout=8000', { method: 'POST', headers: hdr(env, true), body: searchBody(q) });
    const j = await r.json();
    if (!r.ok) return { ok: false, status: r.status >= 500 ? 502 : 400 };
    let best = null;
    for (const o of (j.data && j.data.offers) || []) { const p = parseFloat(o.total_amount); if (!isNaN(p) && (!best || p < best.p)) best = { p, c: o.total_currency }; }
    return { ok: true, price: best ? best.p.toFixed(2) : null, currency: best ? best.c : null };
  } catch (e) { return { ok: false, status: 502 }; }
}
// Finds a booking by airline reference + last name (Manage Booking, resend email). Returns { outcome:'ok', order } | { outcome:'none' } | { outcome:'unavailable' }
export async function findBooking(env, ref, lastNameNorm) {
  try {
    const r = await fetch(`https://api.duffel.com/air/orders?booking_reference=${encodeURIComponent(ref)}&limit=10`, { headers: hdr(env) });
    const j = await r.json();
    if (!r.ok) return { outcome: 'unavailable' };
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
    const o = (j.data || []).find((x) => (x.passengers || []).some((p) => norm(p.family_name) === lastNameNorm));
    return o ? { outcome: 'ok', order: o } : { outcome: 'none' };
  } catch (e) { return { outcome: 'unavailable' }; }
}
