-- 007_multi_tenancy_settings_and_registry.sql
--
-- Adds tenant registry (platform metadata) and per-company settings.
-- Both tables contain org_id and are protected by forced RLS so the connector
-- role can only see the current tenant's rows.

create table if not exists tenants (
  org_id text primary key,
  tier text not null default 'shared' check (tier in ('shared', 'dedicated')),
  database_binding text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table tenants is 'Tenant routing metadata. database_binding names the Worker Hyperdrive binding for dedicated tiers.';

create table if not exists company_settings (
  org_id text primary key,
  company_name text not null,
  currency text not null default 'USD' check (char_length(currency) = 3),
  fiscal_year_start_month integer not null default 1 check (fiscal_year_start_month between 1 and 12),
  sales_threshold integer not null default 10 check (sales_threshold >= 0),
  updated_at timestamptz not null default now()
);

comment on table company_settings is 'Per-company business settings (scoped by org_id, cached in KV).';

-- Grants for connector role (idempotent).
grant select on table tenants to app_connector;
grant select, insert, update, delete on table company_settings to app_connector;

-- Forced RLS: even table owner / future mistakes do not bypass policies.
alter table tenants enable row level security;
alter table tenants force row level security;
alter table company_settings enable row level security;
alter table company_settings force row level security;

drop policy if exists tenants_tenant_isolation on tenants;
create policy tenants_tenant_isolation on tenants
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists company_settings_tenant_isolation on company_settings;
create policy company_settings_tenant_isolation on company_settings
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));