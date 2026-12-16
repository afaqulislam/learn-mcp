-- 005_production_roles_and_row_level_security.sql
--
-- Production data access for step 06:
--   1. a least-privilege connector role (created here, not in the Neon console,
--      because a role made through the console or API joins neon_superuser and
--      receives BYPASSRLS, which skips every policy);
--   2. grants for business reads and writes only;
--   3. forced row-level security on every business table.
--
-- The connector password is never written in this file. Set it with
--   npm run pg:connector-password
-- after putting CONNECTOR_PASSWORD in the git-ignored .dev.vars file.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_connector') then
    create role app_connector login nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  else
    alter role app_connector login nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;
end
$$;

-- Schema access: use the schemas, but never create objects in them.
revoke all on schema public from app_connector;
revoke all on schema staging from app_connector;
grant usage on schema public to app_connector;
grant usage on schema staging to app_connector;
revoke create on schema public from app_connector;
revoke create on schema staging from app_connector;
revoke create on schema public from public;
revoke create on schema staging from public;

-- The connector can read and write business rows, but cannot change the schema.
-- It also cannot TRUNCATE: row-level security does not apply to TRUNCATE.
revoke all on all tables in schema public from app_connector;
revoke all on all tables in schema staging from app_connector;
grant select, insert, update, delete on customers, categories, products, orders, order_items to app_connector;
grant select on staging.flat_sales to app_connector;
revoke truncate on customers, categories, products, orders, order_items from app_connector;
revoke all on schema_migrations from app_connector;

-- No PUBLIC access to business data, and no TRUNCATE for PUBLIC either.
revoke all on all tables in schema public from public;
revoke all on all tables in schema staging from public;
revoke truncate on all tables in schema public from public;
revoke truncate on all tables in schema staging from public;

-- The server never needs a SECURITY DEFINER function, a view created with owner
-- rights, or a materialized view. Revoking default EXECUTE closes the function
-- path; the grants above never give the connector access to views.
revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from app_connector;
revoke execute on all functions in schema staging from public;
revoke execute on all functions in schema staging from app_connector;

-- Future objects are not granted to the connector automatically.
alter default privileges in schema public revoke all on tables from app_connector;
alter default privileges in schema staging revoke all on tables from app_connector;
alter default privileges in schema public revoke execute on functions from public;
alter default privileges in schema staging revoke execute on functions from public, app_connector;

-- Forced RLS on every business table. The policy applies to every role (it has
-- no TO clause), and it fails closed: when app.tenant_id is not set,
-- current_setting(..., true) returns null, so no row matches.
alter table customers enable row level security;
alter table customers force row level security;
drop policy if exists tenant_isolation on customers;
create policy tenant_isolation on customers
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table categories enable row level security;
alter table categories force row level security;
drop policy if exists tenant_isolation on categories;
create policy tenant_isolation on categories
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table products enable row level security;
alter table products force row level security;
drop policy if exists tenant_isolation on products;
create policy tenant_isolation on products
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table orders enable row level security;
alter table orders force row level security;
drop policy if exists tenant_isolation on orders;
create policy tenant_isolation on orders
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table order_items enable row level security;
alter table order_items force row level security;
drop policy if exists tenant_isolation on order_items;
create policy tenant_isolation on order_items
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Staging data is not business data, but compare_designs reads flat_sales.
-- Protect every staging table too, and keep the connector out of the
-- intermediate 2NF tables that it never needs.
alter table staging.flat_sales enable row level security;
alter table staging.flat_sales force row level security;
drop policy if exists tenant_isolation on staging.flat_sales;
create policy tenant_isolation on staging.flat_sales
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table staging.orders_2nf enable row level security;
alter table staging.orders_2nf force row level security;
drop policy if exists tenant_isolation on staging.orders_2nf;
create policy tenant_isolation on staging.orders_2nf
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table staging.products_2nf enable row level security;
alter table staging.products_2nf force row level security;
drop policy if exists tenant_isolation on staging.products_2nf;
create policy tenant_isolation on staging.products_2nf
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table staging.order_items_2nf enable row level security;
alter table staging.order_items_2nf force row level security;
drop policy if exists tenant_isolation on staging.order_items_2nf;
create policy tenant_isolation on staging.order_items_2nf
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
