-- Get2Fly: supplier columns on orders.   Run in Supabase > SQL Editor BEFORE merging the "supplier-layer" pull request.
-- Safe to run: it only ADDS columns and copies existing values. Nothing is deleted, the old duffel_order_id column keeps working.

alter table public.orders add column if not exists supplier text not null default 'duffel';
alter table public.orders add column if not exists supplier_order_id text;

-- Copy the existing Duffel order ids into the new column.
update public.orders set supplier_order_id = duffel_order_id where supplier_order_id is null and duffel_order_id is not null;

-- One airline order can be linked to only one of our orders (same protection duffel_order_id has).
create unique index if not exists orders_supplier_order_uniq on public.orders (supplier, supplier_order_id) where supplier_order_id is not null;

-- RLS: no change needed. These are new columns on the existing "orders" table, so the table's existing row-level-security policies
-- (only the server's service_role and staff can read or write orders; customers cannot) apply to them automatically.
-- Check once: select relrowsecurity from pg_class where relname = 'orders';   -- must return true
