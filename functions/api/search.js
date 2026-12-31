import { guard } from '../_lib/http.js';
import { getSupplier } from '../_lib/suppliers/index.js';
// Cloudflare Pages Function: searches flights through the configured supplier (Duffel by default).  URL: /api/search
// Supplier secrets live only in Cloudflare variables (never in the website code).
const CABINS = { economy: 'economy', premium: 'premium_economy', 'premium economy': 'premium_economy', premium_economy: 'premium_economy', business: 'business', first: 'first' };
const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function onRequestPost({ request, env }) {
  { const bad = guard(request, env); if (bad) return bad; }
  let S; try { S = getSupplier(env); } catch (e) { return json(500, { error: 'Search is not configured yet.' }); }
  if (!S.configured(env)) return json(500, { error: 'Search is not configured yet.' });

  let b;
  try { b = await request.json(); } catch (e) { return json(400, { error: 'Invalid request.' }); }

  const iata = /^[A-Z]{3}$/, day = /^\d{4}-\d{2}-\d{2}$/;
  const origin = String(b.origin || '').toUpperCase();
  const dest = String(b.destination || '').toUpperCase();
  if (!iata.test(origin) || !iata.test(dest) || origin === dest) return json(400, { error: 'Please choose two different airports.' });
  if (!day.test(b.departureDate || '')) return json(400, { error: 'Please choose a departure date.' });
  if (b.returnDate && (!day.test(b.returnDate) || b.returnDate < b.departureDate)) return json(400, { error: 'The return date must be after the departure date.' });

  const adults = Math.min(Math.max(parseInt(b.adults, 10) || 1, 1), 9);
  const kids = Math.min(Math.max(parseInt(b.children, 10) || 0, 0), 8);
  const cabin = CABINS[String(b.cabin || 'economy').toLowerCase()] || 'economy';


  const res = await S.search(env, { origin, destination: dest, departureDate: b.departureDate, returnDate: b.returnDate || null, adults, kids, cabin });
  if (!res.ok) return json(res.status, { error: res.error });
  return json(200, { liveMode: res.liveMode, requestId: res.requestId, offers: res.offers });
}

export const onRequest = () => json(405, { error: 'Method not allowed.' });
