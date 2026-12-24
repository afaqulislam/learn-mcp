# Step 09 Tenancy

## Tenant boundary
- Tenant identity comes only from the verified MCP bearer/session identity resolved server-side (`resolveTenantContext` / Better Auth). No tool, resource, or widget input accepts `org_id`, `userId`, or company selector; `org_id` in the MCP URL is rejected with 400.
- Every request re-checks DB membership/role/tier before tool execution. The MCP handler resolves tenant context per request.

## Real Step 09 organizations (Better Auth D1)
- Company A `ZOio7Uwh2UjUH3YvkasdZncl76e9MME1` — metadata `{"tier":"shared"}` — routes to Step 09 shared Hyperdrive.
- Company B `YU6n4LahdJqerpsdZPMPmLt9NSiSG9I1` — metadata `{"tier":"dedicated"}` — allowlisted in `DEDICATED_DB_ORG_IDS`, routes to Step 09 dedicated Hyperdrive.
- Any dedicated org not in `DEDICATED_DB_ORG_IDS` fails closed with `TenantDatabaseRoutingError` before opening a DB connection.

## Data isolation
- Shared-tier companies use the shared Neon Step 09 branch (`still-hall-03818346` / `br-solitary-cherry-biqubb34`) through Step 09 Hyperdrive `learn-mcp-step-09-shared`, query caching disabled.
- Dedicated-tier companies route only when the real org ID is in the `DEDICATED_DB_ORG_IDS` allowlist (secret binding) to Step 09 Hyperdrive `learn-mcp-step-09-dedicated` (`cold-night-65276691` / `br-bitter-frog-bizfeloq`), query caching disabled. Non-allowlisted dedicated orgs fail closed.
- Business rows are scoped by `org_id` and protected by Postgres RLS (`app.tenant_id` transaction setting) via `withTenantTransaction`. Both Step 09 Neon databases have all 8 migrations applied and `app_connector` with `rolbypassrls=false`.
- KV/settings keys are tenant-scoped (`tenantKey` / org-prefixed).

## MCP Apps / widgets
- UI resources (`ui://widgets/*.html`) are static widget bundles; they contain no company data.
- Widget data comes only from tool results returned by tenant-checked tools.
- Widget-initiated tool calls (`app.callServerTool`) go through the host back to the MCP server, where the same tenant/auth checks run again (`list_orders`, `list_customers`, `list_products`, `create_order`, `get_sales_summary`).

## Verification status
- Local code/tests/typecheck, retrieval eval, production deploy with live binding check, and RLS/dedicated-routing checks for the real Company A/B orgs all passed (see `NOTES.md`).
- Company A sees `ORD-STEP09-A` and not `ORD-STEP09-B`; Company B sees `ORD-STEP09-B` and not `ORD-STEP09-A`; own-org context sees 25 orders on each database, foreign-org context sees 0 on both; non-allowlisted dedicated org fails closed.
- Claude/ChatGPT widget rendering was checked manually by the learner with the real signed-in account; screenshots are saved in this folder as `claude.png` / `claude-02.png` / `claude-03.png` and `chatgpt.png` / `chatgpt-02.png` / `chatgpt-03.png` / `chatgpt-04.png` (see `NOTES.md`).
