-- 002_1nf_sales_lines.sql
-- First Normal Form (1NF): Every cell holds a single atomic value, no repeating groups.
-- Splits comma-separated product columns in staging.flat_sales into one row per order line.

create table if not exists staging.sales_lines_1nf (
  org_id text not null,
  order_id text not null,
  line_no integer not null check (line_no > 0),
  order_date date not null,
  order_status text not null check (order_status in ('pending', 'paid', 'shipped', 'cancelled')),
  customer_id text not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_id text not null,
  product_name text not null,
  category_id text not null,
  category_name text not null,
  quantity integer not null check (quantity > 0),
  unit_price numeric(12, 2) not null check (unit_price >= 0),
  catalog_price numeric(12, 2) not null check (catalog_price >= 0),
  primary key (org_id, order_id, line_no)
);

with expanded as (
  select
    f.org_id,
    f.order_id,
    f.order_date,
    f.order_status,
    f.customer_id,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    u.product_id,
    u.product_name,
    u.category_id,
    u.category_name,
    u.quantity::integer as quantity,
    u.unit_price::numeric(12, 2) as unit_price,
    u.catalog_price::numeric(12, 2) as catalog_price,
    f.row_id,
    u.ord
  from staging.flat_sales f
  cross join lateral unnest(
    string_to_array(f.product_ids, ','),
    string_to_array(f.product_names, ','),
    string_to_array(f.category_ids, ','),
    string_to_array(f.category_names, ','),
    string_to_array(f.quantities, ','),
    string_to_array(f.unit_prices, ','),
    string_to_array(f.catalog_prices, ',')
  ) with ordinality as u(product_id, product_name, category_id, category_name, quantity, unit_price, catalog_price, ord)
),
numbered as (
  select
    org_id,
    order_id,
    row_number() over (partition by org_id, order_id order by row_id, ord) as line_no,
    order_date,
    order_status,
    customer_id,
    customer_name,
    customer_email,
    customer_city,
    trim(product_id) as product_id,
    trim(product_name) as product_name,
    trim(category_id) as category_id,
    trim(category_name) as category_name,
    quantity,
    unit_price,
    catalog_price
  from expanded
)
insert into staging.sales_lines_1nf (
  org_id, order_id, line_no, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_id, category_name,
  quantity, unit_price, catalog_price
)
select
  org_id, order_id, line_no, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_id, category_name,
  quantity, unit_price, catalog_price
from numbered
on conflict (org_id, order_id, line_no) do nothing;
