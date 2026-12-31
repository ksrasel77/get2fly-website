// Flight supplier registry. The rest of the app never talks to Duffel (or any airline source) directly: it asks this file for "the supplier".
//
// Every supplier module must export:
//   name, configured(env), mode(env)                              identity and "is it set up / test or live"
//   search(env, q), cheapest(env, q)                              flight search (see duffel.js for the exact shapes)
//   validateRequest(body), getOffer(env, offerId), mapPassengers(offer, clean)
//   createOrder(env, { offerId, passengers, amount, currency })   outcome: confirmed | rejected | unknown   (this is what hold-then-capture relies on)
//   findRecentOrder(env, {...}), getOrder(env, id), findBooking(env, ref, lastNameNorm), ticketState(order)
// Orders returned by a supplier use the common order shape the app already reads (booking_reference, passengers, slices, documents, total_amount, ...).
//
// SUPPLIER (Cloudflare variable) chooses the supplier for NEW bookings and searches. Default: duffel. Existing orders keep the supplier saved on them.
import * as duffel from './duffel.js';

export const SUPPLIERS = { duffel };

export function supplierName(env) { return String((env && env.SUPPLIER) || 'duffel').trim().toLowerCase() || 'duffel'; }

// The supplier for new searches and bookings. An unknown SUPPLIER value is a setup mistake: say so loudly instead of silently using another supplier.
export function getSupplier(env) {
  const s = SUPPLIERS[supplierName(env)];
  if (!s) { const e = new Error(`Unknown SUPPLIER "${supplierName(env)}"`); e.code = 'supplier_unknown'; throw e; }
  return s;
}
// The supplier that holds an existing order (orders created before the supplier column existed are Duffel orders).
export function supplierOf(order) {
  const n = String((order && order.supplier) || 'duffel').toLowerCase(), s = SUPPLIERS[n];
  if (!s) { const e = new Error(`Order uses an unavailable supplier "${n}"`); e.code = 'supplier_unavailable'; throw e; }
  return s;
}
// The airline-side order id of an order (new column first, old Duffel column as fallback).
export const airlineOrderId = (order) => (order && (order.supplier_order_id || order.duffel_order_id)) || null;
// Columns to save when an airline order is linked. The old duffel_order_id is still written for Duffel orders so nothing that reads it breaks.
export const orderIdColumns = (supplier, id) => ({ supplier: supplier.name, supplier_order_id: id, ...(supplier.name === 'duffel' ? { duffel_order_id: id } : {}) });
