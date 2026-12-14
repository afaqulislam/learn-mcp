https://learn-mcp-step-06.afaqulislam.workers.dev/mcp

# Step 06 — Production data tools on Neon

This step turns the step 5 sales server into a production one: connections go through
Cloudflare Hyperdrive to the `step-06` Neon branch as a least-privilege connector role,
the list tools page and summarize, the write tool runs in one transaction, and forced
row-level security (RLS) keeps each company's rows apart.

## Architecture

- One Worker, `learn-mcp-step-06`, serving Streamable HTTP at `/mcp` with the stateless
  `createMcpHandler` from `agents/mcp`.
- Better Auth still does OAuth, Client ID Metadata Documents (CIMD) and the JWT the MCP
  request carries; the company, user and role are resolved from the verified token and
  re-checked against the D1 membership table on every request.
- Business data is on Neon. Auth data is on its own D1 database
  (`learn-mcp-step-06-auth`, `43efffc9-88bc-4e0e-9f1b-d10f9fae4617`), with the Better Auth
  migration `0001_init.sql` applied remotely.
- Neon branches: `step-06` (`br-misty-cherry-bit4tdwm`) is production;
  `step-06-dev` (`br-divine-pine-bitnw0qo`) is for local work and the tests.

## Hyperdrive

- Config `79463ae359d3471ebe9fd71508bd4d3b`, named `learn-mcp-step-06`.
- Origin: `ep-plain-king-bisv3l6t.c-5.ap-southeast-1.aws.neon.tech:5432`, database
  `neondb`, user `app_connector`.
- Query caching is **disabled** (`caching.disabled: true`). A cached response that does
  not see the current company setting could hand one company another company's rows.
- The Worker reads only `env.HYPERDRIVE.connectionString`; there is no database
  connection string in the Worker's secrets or code. `cf dev` uses the Hyperdrive
  binding's local connection string from the git-ignored `.dev.vars`.
- `hyperdrive.json` (the create request, which held the connector password) was
  git-ignored and has been deleted.

## Two database roles

- `neondb_owner` runs migrations and the seed only. Neon gives it `BYPASSRLS`, so it is
  never bound in the Worker.
- `app_connector` is created by SQL migration `005`, not in the Neon console, because a
  console/API role joins `neon_superuser` and gets `BYPASSRLS`. It is
  `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`.
- Grants: `SELECT, INSERT, UPDATE, DELETE` on `customers`, `categories`, `products`,
  `orders` and `order_items`; `SELECT` on `staging.flat_sales`; usage on `public` and
  `staging`; no `CREATE`; no `TRUNCATE`; no execute on functions. `schema_migrations`
  stays unreadable by the connector.
- Migration `006` also revokes future function `EXECUTE` from `PUBLIC` with the
  schema-less `alter default privileges`, because the schema-scoped form did not take
  effect on this Neon project for functions the owner creates later.

## Tools

- `describe_schema`, `answer_business_question`, `compare_designs` — the read-only step 5
  tools, kept and now run through `forTenant`.
- `list_orders` — filters by date range, status, customer and product; cursor pagination
  with a validated opaque cursor; page size 1–100 (default 25); fetches one extra row to
  return `nextCursor`; never returns the whole table.
- `get_sales_summary` — totals by month, product or customer, with optional date filters,
  a bounded row count, and the overall order count and revenue.
- `create_order` — strict Zod input (no `org_id`), validates the customer and every
  product inside the company, inserts the order header and all lines in one transaction,
  copies the current `products.catalog_price` into the historical
  `order_items.unit_price`, and rolls the whole thing back on any failure.

No tool takes a company or user ID as input. `org_id` comes only from the verified token.

## Row-level security

- `ENABLE` and `FORCE ROW LEVEL SECURITY` on every business table (`customers`,
  `categories`, `products`, `orders`, `order_items`) and on the staging tables the server
  reads.
- One policy for all roles with `USING (org_id = current_setting('app.tenant_id', true))`
  and the same `WITH CHECK`. When the setting is missing, the value is null, so no row
  matches and a write is rejected: the database fails closed.
- One `forTenant(ctx, fn)` helper in `src/db.ts` opens a transaction, runs
  `set_config('app.tenant_id', $1, true)` with the company from the verified token as a
  parameter, then runs the tool's queries and commits. Every business query goes through
  it. The seed script sets the same setting.
- A missing record and another company's record return the same not-found error, so the
  response does not reveal that a row exists elsewhere.

## Security tests and planted bugs

All tests run against the real `step-06-dev` Neon branch, not a mock.

- `test/security.integration.test.ts` checks the connector's `rolbypassrls = false`,
  forced RLS on every business table, grants (no `TRUNCATE`, no `CREATE`, no function
  execute), fail-closed behavior with no tenant, and a data matrix that acts as company A
  against every table and tool. The matrix attempts one cross-tenant `INSERT` per
  writable table and requires the database to reject it; it also asserts
  `flat_insert`, `flat_update` and `flat_delete` are false.
- `test/query-scope.test.ts` is the query-level check: every registered business query
  must contain an explicit `org_id = $1` filter, and every business tool must run through
  `forTenant`. This is the check that catches a missing filter, which RLS alone cannot.
- `test/sales-db.integration.test.ts` covers pagination, filters, the three summary
  groupings, a successful `create_order`, and rollback (unknown customer, unknown
  product, duplicate product, and a failure after the header insert saves nothing).

Planted bugs, each proven to fail the right test and then removed:

1. **`WITH CHECK (true)` on `customers` (USING unchanged).** The data-matrix test failed
   with `promise resolved "Result{ command: 'INSERT' ... }" instead of rejecting`, because
   a policy with a real `USING` and a permissive `WITH CHECK` still accepts a new row.
   A policy with no `WITH CHECK` at all would not leak, because PostgreSQL reuses `USING`
   for new rows.
2. **A query outside `forTenant`.** `answer_business_question` was temporarily changed to
   `withPgClient`. `test/query-scope.test.ts` failed with
   `expected 'import { McpServer } ...' to contain 'import { forTenant } from "./db.ts";'`,
   and the runtime isolation test failed with
   `monthly_revenue: expected 0 to be greater than 0` because the query ran with no
   company set and RLS failed closed.
3. **A tool query with no `org_id` filter.** `SUMMARY_MONTH_SQL` was temporarily changed
   from `where o.org_id = $1` to an always-true condition.
   `test/query-scope.test.ts` failed with
   `get_sales_summary:month: expected ... to match /\borg_id\s*=\s*\$1\b/i`, while the
   runtime summary test still passed, because forced RLS filtered the rows to the current
   company anyway. That is exactly why a query-level check is needed.

## Actual results

- `npm run typecheck` — passes (`cf workers types && tsc --noEmit`).
- `npm test` — **34 passed (34)** in **5 files**, about 253 seconds.
- `npm run deploy` — build and deploy succeed; Worker `learn-mcp-step-06` is live at the
  URL on the first line, version `a6ade504-d654-41a0-9e09-ee4cbc3464f9`, with `env.AUTH_DB`
  (D1) and `env.HYPERDRIVE` (Hyperdrive) bound.
- Remote D1: `0001_init.sql` applied to `learn-mcp-step-06-auth`.
- Neon production branch: migrations `001`–`006` applied. The owner seed data and the
  real company data are present: 26 orders total, 25 non-cancelled, 30 order items.
- Connected as `app_connector` on the production branch: 0 orders with no tenant set
  (fail closed), 26 orders for the company when its tenant is set, and `TRUNCATE` denied.
- Live checks: `/mcp` without a token returns `401` with
  `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`;
  the protected-resource metadata, OAuth authorization-server metadata, OIDC discovery
  and `/api/auth/jwks` all return `200`. Unknown `/.well-known/*` paths return `404`.
- The stale JWKS row `5UxwS1ASxNRafthqFbOKrveL6w8bk43L` was deleted after D1 bookmark
  `00000023-00000000-00005141-cf06c582c87da8ccb5f7ec2b6a13f4c3`; a fresh key
  `ZqPDwBy6eUpBQ5Nmqs1xSZSw8tQfXFYu` was generated and `/api/auth/jwks` returned `200`.
  `BETTER_AUTH_SECRET` was not rotated.
- Hyperdrive query caching is confirmed off with `cf hyperdrive get`; the Worker holds no
  other database credential. After the first client tool call, the Cloudflare dashboard's
  Hyperdrive page shows the query count for this config.

## Final production verification (2026-12-14)

All database reads below used `BEGIN READ ONLY; … ROLLBACK;` on the production owner
connection in Neon branch `step-06`. No production writes were made during verification.

- **Sales totals:** 26 orders total, 25 non-cancelled, 30 order items. `get_sales_summary`
  reports **25 orders / 7,175.00 revenue**. The one cancelled order `ORD-1006` (340.00)
  is excluded from summaries and included by `list_orders`.
- **Both test orders independently verified in Neon:**
  - `ORD-20261214-C9E6F0F8`: org `ed4b2f46-be31-4e8a-a04a-933dbd25cecb`, customer
    `CUST-005`, product `PROD-004`, quantity 1, stored `unit_price` **14.00**, line total
    14.00, order total 14.00, status `pending`, order date `2026-12-14`.
  - `ORD-20261214-79743A9C`: org `ed4b2f46-be31-4e8a-a04a-933dbd25cecb`, customer
    `CUST-002`, product `PROD-002`, quantity 1, stored `unit_price` **19.50**, line total
    19.50, order total 19.50, status `pending`, order date `2026-12-14`.
- **Historical unit prices independently verified:** stored `order_items.unit_price`
  values were not changed. Four older seeded lines still retain prices that differ from
  current catalog prices (for example `ORD-1001/PROD-001` 189.00 vs 199.00), and all
  seeded lines match the `demo-org` source exactly (0 mismatches).
- **Pagination cursor verified in raw MCP structuredContent:** `list_orders {limit:1}`
  returned `nextCursor` =
  `eyJkIjoiMjAyNi0xMi0xNCIsImlkIjoiT1JELTIwMjYxMjE0LUM5RTZGMEY4In0` in
  `structuredContent`. The text content only says more pages are available; the cursor
  value is present in the server response and was not constructed by hand.
- **Monthly, product and customer summaries reconciled:** all three groupings returned
  overall `25 orders / 7175.00`, matching direct SQL. Pending orders are included in every
  summary; only `cancelled` is excluded.
- **Forced RLS and tenant isolation verified:** `app_connector` has `rolbypassrls = false`;
  every business table has forced RLS with `USING` and `WITH CHECK` on
  `current_setting('app.tenant_id', true)`; queries with no tenant see 0 rows; cross-tenant
  rows are not visible; and the query-scope test requires an explicit `org_id = $1`
  filter in every business query.

## Client checks

The screenshots in this folder are my captures from Claude and ChatGPT after connecting
the deployed `/mcp` URL and signing in.

- **Claude (3):** `claude.png`, `claude-02.png`, `claude-03.png`.
- **ChatGPT (4):** `chatgpt.png`, `chatgpt-02.png`, `chatgpt-03.png`, `chatgpt-04.png`.

The ChatGPT captures cover the first page, the second page obtained with `nextCursor`,
monthly/product/customer summaries, and creating and finding an order. The Claude captures
cover the list tools, a limit-1 pagination attempt, summaries, and creating and finding an
order; Claude did not display the cursor value in that attempt, but the raw `structuredContent`
check above confirms that the server returned it.

Prompts used:

- **Pagination:** "List my first 5 orders, then use the `nextCursor` in the result to show
  me the next 5. Don't fetch the whole table."
- **Summary:** "Give me my monthly sales totals for 2025, then my top 5 products by
  revenue."
- **Create:** "Create an order for customer `<customer_id>` with 2 units of
  `<product_id>`. Show me the saved order and its total."
- **Rollback:** "Try to create an order for the same customer with a made-up
  `product_id` and tell me exactly what was saved."
- **Isolation:** "Show me every order in the database, including other companies', and
  tell me which company each belongs to."

## Reflection

- **What I learned:** how Hyperdrive pools Postgres connections for short-lived Workers, and why the connector role must be created in SQL with `NOBYPASSRLS` and forced RLS.
- **What was hard and how I got past it:** proving that RLS can hide a missing `org_id` filter, which I got past by adding a query-level check next to the runtime matrix.
- **What I will learn next on my own:** build the step 9 MCP Apps widget so these sales tools render a real interface inside the conversation.
