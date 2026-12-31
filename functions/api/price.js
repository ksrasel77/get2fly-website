import { guard } from '../_lib/http.js';
import { getSupplier } from '../_lib/suppliers/index.js';
// Cloudflare Pages Function: cheapest price for one date (used by the price graph).  URL: /api/price
// One call = one supplier search. Results are cached for 30 minutes so repeat views cost nothing.
const CABINS = { economy: 'economy', premium: 'premium_economy', 'premium economy': 'premium_economy', premium_economy: 'premium_economy', business: 'business', first: 'first' };
const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function onRequestPost({ request, env }) {
  { const bad = guard(request, env); if (bad) return bad; }
  let S; try { S = getSupplier(env); } catch (e) { return json(500, { error: 'Prices are not configured yet.' }); }
  if (!S.configured(env)) return json(500, { error: 'Prices are not configured yet.' });
  let b;
  try { b = await request.json(); } catch (e) { return json(400, { error: 'Invalid request.' }); }
  const iata = /^[A-Z]{3}$/, day = /^\d{4}-\d{2}-\d{2}$/;
  const origin = String(b.origin || '').toUpperCase(), dest = String(b.destination || '').toUpperCase();
  if (!iata.test(origin) || !iata.test(dest) || origin === dest || !day.test(b.departureDate || '')) return json(400, { error: 'Invalid request.' });
  const now = new Date(), max = new Date(Date.now() + 360 * 864e5).toISOString().slice(0, 10);
  if (b.departureDate < new Date(now.getTime() - 864e5).toISOString().slice(0, 10) || b.departureDate > max) return json(400, { error: 'Date out of range.' });
  if (b.returnDate && (!day.test(b.returnDate) || b.returnDate <= b.departureDate || b.returnDate > '2100-01-01')) return json(400, { error: 'Invalid return date.' });
  const adults = Math.min(Math.max(parseInt(b.adults, 10) || 1, 1), 9), kids = Math.min(Math.max(parseInt(b.children, 10) || 0, 0), 8);
  const cabin = CABINS[String(b.cabin || 'economy').toLowerCase()] || 'economy';

  let cache = null, key = null;
  try {
    cache = caches.default;
    key = new Request('https://get2fly.com/__cache/price?' + new URLSearchParams({ o: origin, d: dest, dep: b.departureDate, ret: b.returnDate || '', a: adults, k: kids, c: cabin }));
    const hit = await cache.match(key);
    if (hit) return json(200, await hit.json());
  } catch (e) { cache = null; }

  const r = await S.cheapest(env, { origin, destination: dest, departureDate: b.departureDate, returnDate: b.returnDate || null, adults, kids, cabin });
  if (!r.ok) return json(r.status, { error: 'Price lookup failed.' });
  const out = { price: r.price, currency: r.currency };
  if (cache) { try { await cache.put(key, new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' } })); } catch (e) { /* ignore */ } }
  return json(200, out);
}
export const onRequest = () => json(405, { error: 'Method not allowed.' });
