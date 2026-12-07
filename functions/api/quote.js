// The exact price, fare rules and baggage the customer sees BEFORE paying.  URL: /api/quote
// Prices are calculated here on the server (supplier price + your configured markup). The browser never calculates a price.
import { guard, json, readJson, run } from '../_lib/http.js';
import { buildQuote } from '../_lib/checkout.js';
export async function onRequestPost({ request, env }) {
  const bad = guard(request, env); if (bad) return bad;
  return run(async () => json(200, await buildQuote(env, await readJson(request))), env);
}
export const onRequest = () => json(405, { error: 'Method not allowed.' });
