-- 004_3nf_normalized_schema.sql
-- Third Normal Form (3NF): No non-key column depends on another non-key column (no transitive dependencies).
--   - In orders_2nf: customer_name, customer_email, customer_city depend on customer_id -> public.customers.
--   - In products_2nf: category_name depends on category_id -> public.categories.
-- Intentional denormalization:
--   - order_items.unit_price stores the historical price at the time of sale so future catalog
--     price updates in products.catalog_price never rewrite past order totals or invoices.
-- Multi-tenant keys:
--   - Every business table includes org_id in its PRIMARY KEY and FOREIGN KEYs so a row in one
--     organization can never reference a row in another organization.

create table if not exists customers (
  org_id text not null check (length(trim(org_id)) > 0),
  customer_id text not null check (length(trim(customer_id)) > 0),
  full_name text not null check (length(trim(full_name)) > 0),
  email text not null check (position('@' in email) > 1),
  city text not null check (length(trim(city)) > 0),
  created_at timestamptz not null default now(),
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table if not exists categories (
  org_id text not null check (length(trim(org_id)) > 0),
  category_id text not null check (length(trim(category_id)) > 0),
  name text not null check (length(trim(name)) > 0),
  created_at timestamptz not null default now(),
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table if not exists products (
  org_id text not null check (length(trim(org_id)) > 0),
  product_id text not null check (length(trim(product_id)) > 0),
  category_id text not null,
  name text not null check (length(trim(name)) > 0),
  sku text not null check (length(trim(sku)) > 0),
  catalog_price numeric(12, 2) not null check (catalog_price >= 0),
  created_at timestamptz not null default now(),
  primary key (org_id, product_id),
  unique (org_id, sku),
  foreign key (org_id, category_id) references categories (org_id, category_id) on delete restrict
);

create table if not exists orders (
  org_id text not null check (length(trim(org_id)) > 0),
  order_id text not null check (length(trim(order_id)) > 0),
  customer_id text not null,
  order_date date not null,
  status text not null check (status in ('pending', 'paid', 'shipped', 'cancelled')),
  created_at timestamptz not null default now(),
  primary key (org_id, order_id),
  foreign key (org_id, customer_id) references customers (org_id, customer_id) on delete restrict
);

create table if not exists order_items (
  org_id text not null check (length(trim(org_id)) > 0),
  order_id text not null,
  product_id text not null,
  quantity integer not null check (quantity > 0),
  -- Intentional historical copy of sale price (breaks 3NF on purpose so past invoices stay accurate).
  unit_price numeric(12, 2) not null check (unit_price >= 0),
  created_at timestamptz not null default now(),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references orders (org_id, order_id) on delete cascade,
  foreign key (org_id, product_id) references products (org_id, product_id) on delete restrict
);

create index if not exists idx_orders_org_date on orders (org_id, order_date);
create index if not exists idx_orders_org_customer on orders (org_id, customer_id);
create index if not exists idx_products_org_category on products (org_id, category_id);
create index if not exists idx_order_items_org_product on order_items (org_id, product_id);

-- Load cleaned demo-org data into the normalized 3NF tables.
-- Resolve each customer's latest city (Alice Chen -> Karachi, matching her most recent orders).
insert into customers (org_id, customer_id, full_name, email, city)
select distinct on (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  lower(trim(customer_email)),
  customer_city
from staging.orders_2nf
order by org_id, customer_id, order_date desc, order_id desc
on conflict (org_id, customer_id) do nothing;

insert into categories (org_id, category_id, name)
select distinct
  org_id,
  category_id,
  category_name
from staging.products_2nf
on conflict (org_id, category_id) do nothing;

insert into products (org_id, product_id, category_id, name, sku, catalog_price)
select
  org_id,
  product_id,
  category_id,
  product_name,
  'SKU-' || product_id,
  catalog_price
from staging.products_2nf
on conflict (org_id, product_id) do nothing;

insert into orders (org_id, order_id, customer_id, order_date, status)
select
  org_id,
  order_id,
  customer_id,
  order_date,
  order_status
from staging.orders_2nf
on conflict (org_id, order_id) do nothing;

insert into order_items (org_id, order_id, product_id, quantity, unit_price)
select
  org_id,
  order_id,
  product_id,
  quantity,
  unit_price
from staging.order_items_2nf
on conflict (org_id, order_id, product_id) do nothing;
