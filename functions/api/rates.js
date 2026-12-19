// GET /api/rates : daily exchange rates (base USD) used ONLY to show approximate prices in the visitor's currency.
// Real charges, markup and totals are still calculated on the server in the booking currency (see /api/price, /api/quote).
// No secrets are used. If the rate service is down, the page keeps its built-in table.
const SOURCE = "https://open.er-api.com/v6/latest/USD";

export async function onRequestGet({ request }) {
  const cache = caches.default;
  const key = new Request(new URL("/api/rates", request.url).toString(), { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return hit;

  try {
    const r = await fetch(SOURCE, { headers: { Accept: "application/json" }, cf: { cacheTtl: 21600, cacheEverything: true } });
    if (!r.ok) throw new Error("rate service " + r.status);
    const j = await r.json();
    if (j.result !== "success" || !j.rates || typeof j.rates.USD !== "number") throw new Error("bad payload");
    const rates = {};
    for (const [code, v] of Object.entries(j.rates)) {
      if (/^[A-Z]{3}$/.test(code) && typeof v === "number" && isFinite(v) && v > 0) rates[code] = v;
    }
    const res = new Response(JSON.stringify({ ok: true, base: "USD", updated: j.time_last_update_utc || null, rates }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600, s-maxage=21600" },
    });
    await cache.put(key, res.clone());
    return res;
  } catch (e) {
    return new Response(JSON.stringify({ ok: false }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
}
