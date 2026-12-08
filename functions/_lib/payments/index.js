// Payment provider registry. To add a provider: write an adapter with the same methods and add it to REGISTRY.
// Adapter methods (all return normalized results; provider-specific names never leave the adapter):
//   configProblem(env, mode) -> string|null     supportsCurrency(cur) -> bool      formatAmount(n, cur) -> string
//   publicConfig(env, mode) -> object (browser-safe only)                          clientPayload(providerPaymentId) -> object
//   createPayment(env, {paymentId, orderRef, amount, currency, formatted}) -> {providerPaymentId} | null
//   confirmPayment(env, {providerPaymentId, paymentId, amount, currency, formatted}) -> {status: paid|pending|failed|cancelled|needs_review|unknown, providerCaptureId?, code?}
//   getPaymentStatus(...) same as confirmPayment but never moves money
//   refundPayment(env, {providerCaptureId, amount, currency, full, idempotencyKey}) -> {status: completed|pending|failed|unknown, providerRefundId?}
//   verifyWebhook(env, {headers, rawBody}) -> {valid, retry?, event?: {providerEventId, type, providerPaymentId?, providerCaptureId?, providerRefundId?, amount?, currency?}}
import { paypal } from './paypal.js';
import { testfree } from './testfree.js';
import { duffelPayments } from './duffel-payments.js';
import { stripe } from './stripe.js';
export const REGISTRY = { paypal, testfree, duffel_payments: duffelPayments, stripe };
export const duffelMode = (env) => (String(env.DUFFEL_TOKEN || '').startsWith('duffel_live_') ? 'live' : 'test');
export const adapterFor = (name, registry = REGISTRY) => registry[String(name || '').toLowerCase()] || null;
// PAYMENT_PROVIDERS="duffel_payments,stripe" lists the methods customers may choose from (the first is the default).
// The old single PAYMENT_PROVIDER variable still works. The browser can only pick from this server-side list.
export const enabledProviderNames = (env) => [...new Set(String(env.PAYMENT_PROVIDERS || env.PAYMENT_PROVIDER || 'stripe').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))];

// Returns a ready-to-use provider for `name`, or the reason it cannot be used. Refuses missing keys and test/live mixing.
export function configuredProvider(env, registry = REGISTRY, name) {
  const wanted = String(name || enabledProviderNames(env)[0] || '').toLowerCase(), adapter = adapterFor(wanted, registry);
  if (!adapter) return { error: `unknown payment provider "${wanted}"` };
  const mode = env.PAYMENT_MODE === 'live' ? 'live' : 'test';
  const problem = adapter.configProblem(env, mode);
  if (problem) return { error: problem, name: wanted };
  if (mode !== duffelMode(env)) return { error: `payment mode (${mode}) does not match the Duffel token (${duffelMode(env)})`, name: wanted };
  return { provider: { name: wanted, mode, ...adapter } };
}
// Every enabled method that is ready right now (used by the checkout screen).
export const readyProviders = (env, registry = REGISTRY) => enabledProviderNames(env).map((n) => configuredProvider(env, registry, n)).filter((c) => c.provider).map((c) => c.provider);
