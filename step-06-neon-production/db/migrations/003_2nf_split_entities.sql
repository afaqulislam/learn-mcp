-- 003_2nf_split_entities.sql
-- Second Normal Form (2NF): Every non-key column depends on the WHOLE composite key, not part of it.
-- In staging.sales_lines_1nf (key: org_id, order_id, line_no):
--   - order_date, order_status, customer_* depend only on (org_id, order_id), not line_no.
--   - product_name, category_id, category_name, catalog_price depend only on (org_id, product_id).
-- We split those partial dependencies into orders_2nf, products_2nf and order_items_2nf.

create table if not exists staging.orders_2nf (
  org_id text not null,
  order_id text not null,
  order_date date not null,
  order_status text not null check (order_status in ('pending', 'paid', 'shipped', 'cancelled')),
  customer_id text not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  primary key (org_id, order_id)
);

create table if not exists staging.products_2nf (
  org_id text not null,
  product_id text not null,
  product_name text not null,
  category_id text not null,
  category_name text not null,
  catalog_price numeric(12, 2) not null check (catalog_price >= 0),
  primary key (org_id, product_id)
);

create table if not exists staging.order_items_2nf (
  org_id text not null,
  order_id text not null,
  product_id text not null,
  quantity integer not null check (quantity > 0),
  unit_price numeric(12, 2) not null check (unit_price >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references staging.orders_2nf (org_id, order_id) on delete cascade,
  foreign key (org_id, product_id) references staging.products_2nf (org_id, product_id) on delete restrict
);

-- Pick the latest row per order to resolve customer city drift consistently.
insert into staging.orders_2nf (
  org_id, order_id, order_date, order_status, customer_id, customer_name, customer_email, customer_city
)
select distinct on (org_id, order_id)
  org_id, order_id, order_date, order_status, customer_id, customer_name, customer_email, customer_city
from staging.sales_lines_1nf
order by org_id, order_id, order_date desc, line_no desc
on conflict (org_id, order_id) do nothing;

-- Pick the latest row per product so the catalog holds the current catalog price.
insert into staging.products_2nf (
  org_id, product_id, product_name, category_id, category_name, catalog_price
)
select distinct on (org_id, product_id)
  org_id, product_id, product_name, category_id, category_name, catalog_price
from staging.sales_lines_1nf
order by org_id, product_id, order_date desc, line_no desc
on conflict (org_id, product_id) do nothing;

insert into staging.order_items_2nf (
  org_id, order_id, product_id, quantity, unit_price
)
select
  org_id, order_id, product_id, sum(quantity)::integer, max(unit_price)
from staging.sales_lines_1nf
group by org_id, order_id, product_id
on conflict (org_id, order_id, product_id) do nothing;
