// Pricing engine. Runs ONLY on the server, so a customer can never change a price or a markup.
//
//   customer total = ( supplier price + supplier cost + your net margin + fixed gateway fee ) / ( 1 - gateway percent )
//   supplier cost  = orderFixed + perPassengerFixed x travelers + orderPercent% of the supplier price   (each supplier has its own numbers, see DEFAULT_RULES.suppliers)
//
// The gateway percentage is charged on the WHOLE amount the customer pays, so the total is "grossed up".
// That way your net margin is still what you configured AFTER the supplier's fee and the payment gateway's fee are paid.
// All fixed amounts are written in USD and converted to the fare's currency with FX_PER_USD (override with the FX_RATES variable).
// Change the numbers without touching code by setting the PRICING_RULES variable in Cloudflare (JSON, see docs).

export class PricingError extends Error { constructor(code, message) { super(message || code); this.code = code; } }

const R2 = (n) => Math.round(n * 100) / 100;
// Currencies with no minor unit (JPY, KRW, VND ...) must be charged in whole units; all others in cents. Always round the customer price UP.
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const upTo = (n, cur) => (ZERO_DECIMAL.has(cur) ? Math.ceil(n - 1e-9) : Math.ceil(n * 100 - 1e-9) / 100);

export const DEFAULT_RULES = {
  version: 1,
  suppliers: {                                                                // what each flight supplier charges YOU per sold booking (all fixed amounts in USD). Verify against each contract.
    duffel: { orderFixed: 3.0, orderPercent: 1.0, perPassengerFixed: 0, ancillaryFixed: 2.0 },     // Duffel pay-as-you-go: $3 per order + 1% of order value, $2 per paid extra
    mystifly: { orderFixed: 0, orderPercent: 1.0, perPassengerFixed: 2.0, ancillaryFixed: 0 }       // Mystifly (as agreed): $2 per passenger + 1% of successful bookings, billed monthly. Confirm what the 1% is calculated on.
  },
  gateway: {                                                                 // what the payment provider keeps; adjust to the real fees you are quoted
    // percent + fixed are what the provider keeps per charge. fxPercent is added only when the customer is charged in a currency other than USD (currency conversion).
    // Stripe: 2.9% + $0.30, +1.5% for cards issued outside your country (almost all of your customers) = 4.4%, +1% when converting currency. Confirm with your own Stripe pricing page.
    default: { percent: 3.4, fixed: 0.3, fxPercent: 0 }, duffel_payments: { percent: 3.4, fixed: 0.3, fxPercent: 0 }, stripe: { percent: 4.4, fixed: 0.3, fxPercent: 1 }, paypal: { percent: 4.4, fixed: 0.3, fxPercent: 0 }, testfree: { percent: 0, fixed: 0, fxPercent: 0 }
  },
  markup: {
    // Your NET margin per booking (after the costs above). "upTo" is the supplier price in USD (null = no upper limit).
    // Margin = the larger of minNet (USD) and percent of the supplier price.
    tiers: [{ upTo: 300, percent: 3, minNet: 8 }, { upTo: 1000, percent: 3, minNet: 12 }, { upTo: null, percent: 2.5, minNet: 25 }],
    perTravelerNet: 0,                                                       // extra net margin per traveler (USD)
    cabinPercentAdd: { premium_economy: 0.5, business: 1, first: 1.5 },     // extra percent for premium cabins
    routeRules: []                                                           // e.g. [{ "from": "BAH", "to": "DAC", "minNet": 12, "percentAdd": 0.5 }]  ("*" matches any airport)
  },
  maxFeePercent: 150                                                         // safety stop: refuse to sell if the fee would exceed this % of the supplier price (catches typing mistakes)
};

// Approximate units per 1 USD. Pegged currencies are exact; the others are rough and only affect the small fixed amounts.
export const FX_PER_USD = { USD: 1, AED: 3.6725, SAR: 3.75, QAR: 3.64, BHD: 0.376, OMR: 0.3845, JOD: 0.709, KWD: 0.307, EUR: 0.92, GBP: 0.79, CHF: 0.88, SEK: 10.5, NOK: 10.8, DKK: 6.9, PLN: 4, CZK: 23, HUF: 370, RON: 4.6,
  TRY: 42, EGP: 48, MAD: 10, ZAR: 18, KES: 130, NGN: 1500, INR: 85, PKR: 280, BDT: 120, LKR: 300, NPR: 135, MYR: 4.5, SGD: 1.34, THB: 35, IDR: 16000, PHP: 57, VND: 25000, CNY: 7.2, HKD: 7.8, JPY: 150, KRW: 1400,
  AUD: 1.55, NZD: 1.7, CAD: 1.38, MXN: 18, BRL: 5.5, ARS: 1000, COP: 4200, CLP: 950, PEN: 3.7, ILS: 3.6, GEL: 2.7, KZT: 500, UZS: 12500 };

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const merge = (base, over) => { const out = { ...base }; for (const k of Object.keys(over || {})) out[k] = isObj(base[k]) && isObj(over[k]) ? merge(base[k], over[k]) : over[k]; return out; };
const num = (v, lo, hi, name) => { const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name} must be a number from ${lo} to ${hi}`); return n; };
function validate(r) {
  for (const [k, c] of Object.entries(r.suppliers)) { num(c.orderFixed, 0, 500, `suppliers.${k}.orderFixed`); num(c.orderPercent, 0, 20, `suppliers.${k}.orderPercent`); num(c.perPassengerFixed || 0, 0, 500, `suppliers.${k}.perPassengerFixed`); num(c.ancillaryFixed || 0, 0, 500, `suppliers.${k}.ancillaryFixed`); }
  for (const [k, g] of Object.entries(r.gateway)) { num(g.percent, 0, 20, `gateway.${k}.percent`); num(g.fixed, 0, 50, `gateway.${k}.fixed`); num(g.fxPercent || 0, 0, 10, `gateway.${k}.fxPercent`); }
  if (!Array.isArray(r.markup.tiers) || !r.markup.tiers.length) throw new Error('markup.tiers needs at least one tier');
  let last = 0; r.markup.tiers.forEach((t, i) => { num(t.percent, 0, 50, `tier ${i}.percent`); num(t.minNet, 0, 1000, `tier ${i}.minNet`); if (t.upTo == null) { if (i !== r.markup.tiers.length - 1) throw new Error('only the last tier can have upTo null'); } else { num(t.upTo, 1, 1e7, `tier ${i}.upTo`); if (t.upTo <= last) throw new Error('tiers must be in increasing upTo order'); last = t.upTo; } });
  if (r.markup.tiers[r.markup.tiers.length - 1].upTo != null) throw new Error('the last tier must have upTo null');
  num(r.markup.perTravelerNet, 0, 500, 'markup.perTravelerNet'); for (const [k, v] of Object.entries(r.markup.cabinPercentAdd)) num(v, 0, 50, `cabinPercentAdd.${k}`);
  if (!Array.isArray(r.markup.routeRules)) throw new Error('markup.routeRules must be a list'); r.markup.routeRules.forEach((x, i) => { num(x.minNet || 0, 0, 1000, `routeRules ${i}.minNet`); num(x.percentAdd || 0, 0, 50, `routeRules ${i}.percentAdd`); });
  num(r.maxFeePercent, 1, 1000, 'maxFeePercent');
}
// Reads PRICING_RULES (JSON) on top of the defaults. A mistake never breaks checkout: the safe defaults are used and the problem is reported (admin Health page + logs).
export function loadRules(env) {
  const raw = String((env && env.PRICING_RULES) || '').trim();
  if (!raw) return { rules: DEFAULT_RULES, error: null, custom: false };
  try { const o = JSON.parse(raw); if (isObj(o) && isObj(o.duffel)) { o.suppliers = merge(isObj(o.suppliers) ? o.suppliers : {}, { duffel: o.duffel }); delete o.duffel; }   // older PRICING_RULES used a top-level "duffel" block
    const r = merge(DEFAULT_RULES, o); validate(r); return { rules: r, error: null, custom: true }; }
  catch (e) { return { rules: DEFAULT_RULES, error: 'PRICING_RULES ignored: ' + e.message, custom: false }; }
}
export function fxRate(env, currency) {
  let table = FX_PER_USD; const raw = String((env && env.FX_RATES) || '').trim();
  if (raw) { try { const o = JSON.parse(raw); table = { ...FX_PER_USD, ...Object.fromEntries(Object.entries(o).filter(([, v]) => Number(v) > 0)) }; } catch (e) { /* bad FX_RATES: keep the built-in table */ } }
  const r = table[String(currency || '').toUpperCase()];
  if (!(r > 0)) throw new PricingError('currency_unsupported', `Pricing is not set up for ${currency}. Add its rate to FX_RATES.`);
  return r;
}
const cabinKey = (c) => String(c || '').toLowerCase().replace(/[\s-]+/g, '_');

// input: { supplier (the fare amount), source (supplier name, default duffel), base?, tax?, currency, travelers, provider, cabin?, route?: { from, to } }
export function priceQuote(env, input) {
  const { rules } = loadRules(env), cur = String(input.currency || '').toUpperCase(), rate = fxRate(env, cur), S = Number(input.supplier);
  if (!(S > 0)) throw new PricingError('bad_supplier_amount', 'The airline price is not valid.');
  const usd = S / rate, tiers = rules.markup.tiers, idx = Math.max(0, tiers.findIndex((t) => t.upTo == null || usd <= t.upTo)), tier = tiers[idx];
  let pct = tier.percent + (rules.markup.cabinPercentAdd[cabinKey(input.cabin)] || 0), minNet = tier.minNet;
  const rr = rules.markup.routeRules.find((x) => input.route && (x.from === '*' || x.from === input.route.from) && (x.to === '*' || x.to === input.route.to));
  if (rr) { minNet = Math.max(minNet, rr.minNet || 0); pct += rr.percentAdd || 0; }
  const target = Math.max(minNet * rate, S * pct / 100) + rules.markup.perTravelerNet * Math.max(1, input.travelers || 1) * rate;
  const g = rules.gateway[input.provider] || rules.gateway.default, gp = (g.percent + (cur !== 'USD' ? (g.fxPercent || 0) : 0)) / 100, gFixed = g.fixed * rate;
  const src = String(input.source || 'duffel').toLowerCase(), sc = rules.suppliers[src];
  if (!sc) throw new PricingError('supplier_unpriced', `No cost rules exist for supplier "${src}". Add them to PRICING_RULES.`);   // never sell a fare whose cost we do not know
  const travelers = Math.max(1, input.travelers || 1);
  const supplierCost = sc.orderFixed * rate + (sc.perPassengerFixed || 0) * travelers * rate + S * sc.orderPercent / 100;
  const total = upTo((S + supplierCost + target + gFixed) / (1 - gp), cur), fee = R2(total - S), gatewayCost = R2(total * gp + gFixed), netMargin = R2(total - S - R2(supplierCost) - gatewayCost);
  if (fee > S * rules.maxFeePercent / 100) throw new PricingError('fee_too_high', 'The service fee would be unusually high, so this fare is not offered online.');
  if (netMargin < R2(target) - 0.02) throw new PricingError('margin_not_protected', 'Pricing check failed.');   // the maths above makes this impossible; kept as a seat belt
  const base = Number(input.base), tax = Number(input.tax), split = Number.isFinite(base) && Number.isFinite(tax) && base >= 0 && tax >= 0 && Math.abs(base + tax - S) < 0.02;
  return { currency: cur, supplier: R2(S), baseFare: split ? R2(base) : null, taxes: split ? R2(tax) : null, serviceFee: fee, total,
    internal: { rulesVersion: rules.version, tier: idx, fxPerUsd: rate, provider: input.provider, gateway: { ...g, effectivePercent: R2(gp * 100) }, supplierCostEst: R2(supplierCost), source: src, gatewayCostEst: gatewayCost, targetMargin: R2(target), netMarginEst: netMargin } };
}
export function pricingSummary(env, provider, source) {
  const { rules, error, custom } = loadRules(env), src = String(source || 'duffel').toLowerCase(), sc = rules.suppliers[src] || {}, g = rules.gateway[provider] || rules.gateway.default, t = rules.markup.tiers;
  return { ok: !error, error, custom, description: `Net margin ${t.map((x) => `${x.upTo == null ? 'above' : 'up to $' + x.upTo}: max($${x.minNet}, ${x.percent}%)`).join('; ')}. Supplier cost (${src}) $${sc.orderFixed || 0} per order${sc.perPassengerFixed ? ' + $' + sc.perPassengerFixed + ' per passenger' : ''} + ${sc.orderPercent || 0}%. Gateway (${provider || 'default'}) ${g.percent}%${g.fxPercent ? ' (+' + g.fxPercent + '% if not USD)' : ''} + $${g.fixed}.` };
}
