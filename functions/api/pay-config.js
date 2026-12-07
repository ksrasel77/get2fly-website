// Public (browser-safe) payment settings.  URL: /api/pay-config
// Lists the payment methods enabled on the server. The browser can only choose among these.
import { readyProviders } from '../_lib/payments/index.js';
import { ledgerReady } from '../_lib/ledger.js';
import { json } from '../_lib/http.js';
export async function onRequest({ env }) {
  const list = ledgerReady(env) ? readyProviders(env) : [];
  const providers = list.map((p) => ({ name: p.name, mode: p.mode, label: p.label, ...p.publicConfig(env, p.mode) }));
  return json(200, { providers, provider: providers[0] || null });
}
