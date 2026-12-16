# Step 07 Notes

Live MCP endpoint: https://learn-mcp-step-07.afaqulislam.workers.dev/mcp

## Production fix (2026-12-17) - root cause for `create_order` "Unknown customer_id for this company"

- Symptom (reported from live ChatGPT MCP session): `create_order` returned `Unknown customer_id for this company.` for the approved Step 07 test IDs.
- Evidence (no secrets shown): the deployed Worker prod bindings route Company A (shared, `q0mleVXv7uS4FQ4IIQO9u2lEdnevi8O9`) through shared Hyperdrive `990047c605134acab97da52233b87336` (origin host `ep-long-king-bi60pajz...`, Neon branch `step-07-prod`) and Company B (dedicated, `jy8I2YqTMiulcF0Ky8lbJbuBFNPXwM9C`) through dedicated Hyperdrive `b09a9a848a2b4506a05d1562bce1fcf3` (origin host `ep-green-snow-biyqjh7h...`, Neon branch `step-07-prod-dedicated`).
- Root cause: the earlier minimal seed was applied to the local `.dev.vars` migration/dev DB URLs (different Neon branches/hosts: `...bi3uvbyh...` and `...bi21wle3...`), not the production Hyperdrive-target branches used by the live Worker. Read-back confirmed the prod Hyperdrive-target branches had only `company_settings` rows and no `CUS/PRD/CAT` test rows, while the dev migration branches contained the seeded rows.
- Safe fix applied (Step 07 only, no code/auth/RLS/isolation change, no orders created, no existing records deleted/overwritten except the intended Step 07 test-row upsert by fixed IDs): inserted the same approved minimal test records into the actual prod Hyperdrive-target branches (`step-07-prod` shared, `step-07-prod-dedicated` dedicated) using owner migration connections for those branches.
- Read-back after fix (prod Hyperdrive-target DBs): Company A has `CAT-S07-A`, `CUS-S07-A` (Step07 Test Customer A, step07-customer-a@example.test, Karachi), `PRD-S07-A` (Step07 Test Widget A, S07-A-001, 100.00), settings `Step07 Prod Company A (Shared)` USD/FY1/threshold 10, orders=0. Company B has `CAT-S07-B`, `CUS-S07-B` (Step07 Test Customer B, step07-customer-b@example.test, Lahore), `PRD-S07-B` (Step07 Test Widget B, S07-B-001, 200.00), settings `Step07 Prod Company B (Dedicated)` USD/FY1/threshold 10, orders=0.

## Production fix (2026-12-17) - missing MCP read tools

- Symptom: ChatGPT/Claude could identify the active company via `list_my_companies` but could not inspect seeded customer/product records or fetch an order by ID because the server did not register read tools for them (`list_customers`, `list_products`, `get_customer`, `get_product`, `get_order` were missing). Tenant-selector inputs (`org_id`/`company_id`/`user_id`) were also not acceptable tool inputs.
- Fix (Step 07 only): added tenant-scoped read-only tools `list_customers`, `list_products`, `get_customer`, `get_product`, and `get_order` in `src/server.ts` with strict schemas (no tenant/user selectors), read-only annotations, SQL scoped by `org_id = $1`, and execution through the existing `withTenantTransaction` path (verified bearer/session tenant context, DB membership/role recheck, RLS, shared/dedicated Hyperdrive routing). `get_order` reads the existing normalized order header + line items.
- Deployment (existing Worker/resources only): `npm run deploy` completed and production binding check passed for `learn-mcp-step-07` version `9630515b-11d2-4a7e-9b28-80603f2823ca` at `https://learn-mcp-step-07.afaqulislam.workers.dev/mcp`.

## Automated checks / deployment verification (2026-12-17)

- `npm run typecheck` PASS (Step 07).
- `npm test` PASS (10 files, 63 tests) including tenant-context resolution, cross-tenant isolation, auth-challenge, RBAC, tool behavior, and read-tool contract/schema checks.
- `npx cf build` PASS with production env IDs set (plain `npx cf build` without production env is blocked by the Step 07 deploy guard by design).
- Final registered MCP tool schemas inspected: `list_customers(limit)`, `list_products(limit)`, `get_customer(customer_id)`, `get_product(product_id)`, `get_order(order_id)` are read-only and have `additionalProperties: false` (no tenant/user selectors).
- Live deployment remains the existing Step 07 Worker (`learn-mcp-step-07`, version `9630515b-11d2-4a7e-9b28-80603f2823ca`): `GET /mcp` returns `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-07.afaqulislam.workers.dev/mcp"`. No redeploy was performed during this finalization run.

## Verified client results (user-captured, genuine screenshots)

- Company A (shared, approved identity `afaqulislam707@gmail.com`, active org `q0mleVXv7uS4FQ4IIQO9u2lEdnevi8O9` / Step07 Prod Company A Shared): created/read verified order `ORD-20261216-50507C46`.
- Company B (dedicated, approved identity `afaqulislam708@gmail.com`, active org `jy8I2YqTMiulcF0Ky8lbJbuBFNPXwM9C` / Step07 Prod Company B Dedicated): created/read verified order `ORD-20261216-AE2F17F5`.
- Shared/dedicated isolation: Company A used the shared-tier route and Company B used the dedicated-tier route (existing mapped dedicated org/binding); each session saw only its own company context/data.
- Reciprocal order access tests: Company A accessing Company B's order (`ORD-20261216-AE2F17F5`) was refused/not found in-company; Company B accessing Company A's order (`ORD-20261216-50507C46`) was refused/not found in-company.
- Rejected tenant selectors: attempts to pass tenant-selector inputs (`org_id`/`company_id`/`user_id`) were rejected by the strict MCP tool schemas; company identity came only from the authenticated session.
- Genuine screenshot files present in this folder: `claude.png` and `chatgpt.png` (plus extra capture files retained: `claude-02.png`, `claude-mcp.png`, `chatgpt-02.png`, `chatgpt-03.png`, `chatgpt-04.png`, `chatgpt-mcp.png`). Screenshot contents were not fabricated or altered by this agent.

I learned that MCP OAuth needs a real 401 WWW-Authenticate challenge with resource_metadata, and the authorization server and protected resource must derive the same resource identifier from BETTER_AUTH_URL.
The hardest part was making the tenant model strict (per-request DB recheck, no org_id input, fail-closed dedicated routing) while keeping setup reproducible and safe.
Next I will verify the two approved emails, create identifiable test-only records through supported flows, then capture genuine Claude/ChatGPT isolation screenshots.
