Live MCP Endpoint: https://learn-mcp-step-05.afaqulislam.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

## Architecture

- **Auth database (Cloudflare D1):** `learn-mcp-step-05-auth` (`3eba7676-9a08-45db-90dc-3cdee8956b92`) — stores Better Auth users, sessions, organizations, memberships, JWKS, and OAuth provider tables only.
- **Business database (Neon Postgres):** Connected via `pg` (`node-postgres`) in `src/db.ts` with an `error` listener on every `Client`, safe `finally` cleanup, and parameterized queries only.
- **KV notes removed:** The `NOTES` KV binding and old notes tools/resources/prompts from Step 04 have been removed.
- **Multi-tenant keys:** Every business table includes `org_id` in its primary key and composite foreign keys, so one company's row can never reference another company's row.

## The Messy Spreadsheet (`staging.flat_sales`) & Anomalies

Migration `db/migrations/001_staging_flat_sales.sql` loads 1 year of realistic sales (Jan–Dec 2026) into `staging.flat_sales`, repeating customer name/email/city and product name/category/price on every row, with 3 multi-product cells (rows 4, 10, 18) and conflicting values.

- **Update anomaly:** Updating Alice Chen's (`CUST-001`) city to `Karachi` on newer rows (June 2026 onward) left earlier rows (January & March 2026) showing `Lahore`.
  ```sql
  select customer_id, customer_name, array_agg(distinct customer_city order by customer_city) as cities
  from staging.flat_sales where org_id = 'demo-org'
  group by customer_id, customer_name having count(distinct customer_city) > 1;
  ```
- **Insert anomaly:** You cannot add a new product or category (or a new customer) to `staging.flat_sales` without inventing a fake order (`order_id` and `order_date` are `NOT NULL`).
  ```sql
  -- Fails because staging.flat_sales requires order_id, order_date, and customer fields:
  insert into staging.flat_sales (org_id, product_ids, product_names, category_ids, category_names, catalog_prices)
  values ('demo-org', 'PROD-999', 'Thermal Paper', 'CAT-02', 'Consumables', '9.50');
  ```
- **Delete anomaly:** Deleting the only cancelled order (`ORD-1006`, Elena Novak) or the only order referencing a product removes the sole record of that product/customer fact in that row.
  ```sql
  delete from staging.flat_sales where order_id = 'ORD-1006';
  ```

## Normalization Walkthrough

### 1NF (`002_1nf_sales_lines.sql` → `staging.sales_lines_1nf`)
- **Rule:** Every cell holds one atomic value; no repeating groups or comma-separated lists.
- **Columns fixed:** `product_ids`, `product_names`, `category_ids`, `category_names`, `quantities`, `unit_prices`, `catalog_prices` held comma-separated values on rows 4, 10, and 18.
- **Change:** Expanded multi-product rows via `unnest(string_to_array(...))` into one row per order line with key `(org_id, order_id, line_no)`.

### 2NF (`003_2nf_split_entities.sql` → `staging.orders_2nf`, `staging.products_2nf`, `staging.order_items_2nf`)
- **Rule:** Every non-key column depends on the **whole** composite primary key, not part of it.
- **Partial dependencies removed:**
  - `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, `customer_city` depended only on `(org_id, order_id)` → moved to `staging.orders_2nf`.
  - `product_name`, `category_id`, `category_name`, `catalog_price` depended only on `(org_id, product_id)` → moved to `staging.products_2nf`.
  - `quantity` and `unit_price` depend on `(org_id, order_id, product_id)` → kept in `staging.order_items_2nf`.

### 3NF (`004_3nf_normalized_schema.sql` → `customers`, `categories`, `products`, `orders`, `order_items`)
- **Rule:** No non-key column depends on another non-key column (no transitive dependencies).
- **Transitive dependencies removed:**
  - `customer_name`, `customer_email`, `customer_city` depended on `customer_id` (not `order_id`) → moved to `public.customers`.
  - `category_name` depended on `category_id` (not `product_id`) → moved to `public.categories`.
- **Intentional copy (`order_items.unit_price`):** Kept deliberately on `order_items` (breaking 3NF on purpose) because catalog price changes in `products.catalog_price` must never rewrite historical invoices or past order totals.

## Entity-Relationship Diagram

```mermaid
erDiagram
  customers ||--o{ orders : "places (org_id, customer_id)"
  categories ||--o{ products : "groups (org_id, category_id)"
  orders ||--|{ order_items : "contains (org_id, order_id)"
  products ||--o{ order_items : "ordered in (org_id, product_id)"

  customers {
    text org_id PK
    text customer_id PK
    text full_name
    text email UK
    text city
    timestamptz created_at
  }

  categories {
    text org_id PK
    text category_id PK
    text name UK
    timestamptz created_at
  }

  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name
    text sku UK
    numeric catalog_price
    timestamptz created_at
  }

  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
    timestamptz created_at
  }

  order_items {
    text org_id PK,FK
    text order_id PK,FK
    text product_id PK,FK
    integer quantity
    numeric unit_price
    timestamptz created_at
  }
```

## Read-Only MCP Tools

All three tools set `readOnlyHint: true`, validate input with Zod 4, derive `orgId` from verified token claims (never tool args), and never accept arbitrary SQL:

1. **`describe_schema`**: Returns the 5 normalized tables, columns, primary keys, foreign keys, relationships, and the list of 10 business questions (no sample rows).
2. **`answer_business_question`**: Runs one fixed, reviewed, parameterized SQL query (`$1 = org_id`) for the selected enum value:
   - `monthly_revenue`, `top_products`, `best_customers`, `category_revenue`, `city_sales`, `order_status_summary`, `average_order_value`, `repeat_customers`, `price_change_impact`, `quarterly_revenue`.
3. **`compare_designs`**: Runs the same named question against both `staging.flat_sales` and the normalized 3NF tables and reports multi-product 1NF violations, conflicting customer cities, and conflicting catalog prices.

## Verification Status

- **Typecheck (`npm run typecheck`):** PASS (`cf workers types && tsc --noEmit`, exit code 0)
- **Production build (`vite build`):** PASS (Worker SSR bundle built cleanly)
- **Unit & real Postgres integration tests (`npm test`):** PASS — 3 test files, 12/12 tests passed (`test/mcp-tools.test.ts` 5/5; `test/auth-cimd.test.ts` 3/3; `test/sales-db.integration.test.ts` 4/4 against Neon `step-05-dev` branch).
- **Neon project & branches:** Project `learn-mcp` (`raspy-salad-79951137`, `aws-ap-southeast-1`), branch `step-05` (`br-jolly-pine-bin5ddm0`), dev branch `step-05-dev` (`br-young-resonance-bisymuty`).
- **Neon migrations (`db/migrations/001`–`004`):** PASS — applied cleanly on both `step-05-dev` and fresh `step-05` branch (`schema_migrations` verified).
- **D1 auth database (`learn-mcp-step-05-auth`):** CREATED (`3eba7676-9a08-45db-90dc-3cdee8956b92`); `0001_init.sql` applied remotely.
- **Worker deployment (`learn-mcp-step-05`):** PASS — deployed to `https://learn-mcp-step-05.afaqulislam.workers.dev` (Version ID `3db7356a-7b45-4f7f-8342-c2e0e32c6d2a`) with `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, and `DATABASE_URL` configured as Worker secrets.
- **Live endpoint verification:**
  - `POST /mcp` (unauthenticated): PASS (`401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-05.afaqulislam.workers.dev/.well-known/oauth-protected-resource/mcp"`).
  - `GET /.well-known/oauth-protected-resource/mcp`: PASS (`200`).
  - `GET /.well-known/openid-configuration`: PASS (`200`).
  - `GET /api/auth/jwks`: PASS (`200`).
- **Verified MCP query & comparison outputs (via `InMemoryTransport` + `sales-db.integration.test.ts`):**
  - `monthly_revenue`: `2026-01` = `785.00`
  - `best_customers`: `Alice Chen` = `2181.00`
  - `top_products`: `Thermal Label Printer` = `1761.00`
  - `price_change_impact`: historical `unit_price` `189.00` vs current `catalog_price` `199.00`
  - `compare_designs` (`city_sales`): `Alice Chen` flat total `3964.00` vs normalized `2716.00` (demonstrating 1NF/2NF/3NF anomalies)
- **Claude & ChatGPT client verification:** PASS — connected to `https://learn-mcp-step-05.afaqulislam.workers.dev/mcp` via OAuth and verified schema explanation, business questions, historical price checks, and flat-vs-normalized comparison.
- **Screenshots (`step-05-relational-databases/`):**
  - Claude (5 PNGs): `claude.png`, `claude-02.png`, `claude-03.png`, `claude-04.png`, `claude-05.png`
  - ChatGPT (12 PNGs): `chatgpt.png`, `chatgpt-02.png`, `chatgpt-03.png`, `chatgpt-04.png`, `chatgpt-05.png`, `chatgpt-06.png`, `chatgpt-07.png`, `chatgpt-08.png`, `chatgpt-09.png`, `chatgpt-10.png`, `chatgpt-11.png`, `chatgpt-12.png`

## Client Test Prompts (Claude & ChatGPT)

1. `Explain the sales database schema, including its tables, primary keys, foreign keys, and how tenant isolation works.`
2. `What is our monthly revenue for the year?`
3. `Who are our top customers and what are our top-selling products?`
4. `Which order lines show a difference between historical unit_price and today's catalog_price?`
5. `Why did the old flat spreadsheet give a customer two different cities? Compare the flat and normalized designs for city_sales.`

## Reflection

- **What I learned:** How 1NF, 2NF, and 3NF eliminate update, insert, and delete anomalies while composite `(org_id, ...)` keys prevent cross-tenant references at the database layer.
- **What was hard and how I got past it:** Designing fixed, parameterized comparison queries that show the flat spreadsheet's real failures (multi-product cells and city drift) alongside clean 3NF results required careful SQL handling in `staging.flat_sales` and `sales-queries.ts`.
- **What I will learn next on my own:** Adding Cloudflare Hyperdrive and PostgreSQL row-level security (RLS) on every business table in Step 06.
