https://learn-mcp-step-09.afaqulislam.workers.dev/mcp

# Step 09 Notes

## Status
- Step 09 is implemented, deployed and verified on its own Cloudflare/Neon resources (never Step 07 or Step 08 resources).
- Deployed Worker: `learn-mcp-step-09`, version `85c84d93-0f51-4394-9a8e-523a89e0be45` (production binding check passed).
- No git operations performed: review, commit, tag `step-09-done` and push in GitHub Desktop.

## Step 09 resources (own, never reused)
- D1 auth database: `learn-mcp-step-09-auth` (`5c5cd129-d971-40ca-b7fb-7401c355b975`), Better Auth migration `0001_init.sql` applied (local and remote).
- Workers KV: `learn-mcp-step-09-notes` (`d6093a171fc043d7ab927d6fb6239444`).
- Shared Neon project `learn-mcp-step-09-shared` (`still-hall-03818346`), branch `main` (`br-solitary-cherry-biqubb34`); Hyperdrive `learn-mcp-step-09-shared` (`ea571275da72486086c5b294232a0ef2`), query caching disabled.
- Dedicated Neon project `cold-night-65276691`, branch `step-09` (`br-bitter-frog-bizfeloq`, created from `step-08`); Hyperdrive `learn-mcp-step-09-dedicated` (`99b23cde1ac44a8fb4579111aaafb199`), query caching disabled.
- All 8 business migrations (`001`–`008`) applied to both Step 09 Neon databases; `app_connector` exists on both with `rolbypassrls=false`.
- Secrets set via deploy secrets file / Worker secret bindings: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DEDICATED_DB_ORG_IDS` (all `secret_text`; values never printed or committed).

## What was built
- MCP Apps widgets (React, Vite-built, self-contained HTML bundles) served as `ui://` resources:
  - `ui://widgets/orders-table.html` -> `list_orders` (orders table)
  - `ui://widgets/sales-chart.html` -> `get_sales_summary` (sales chart)
  - `ui://widgets/order-form.html` -> `create_order` (order form; calls tools through host via `app.callServerTool`)
- Standard MCP Apps metadata only (`@modelcontextprotocol/ext-apps`): tool `_meta.ui.resourceUri` (+ legacy `ui/resourceUri`) and resource `mimeType: text/html;profile=mcp-app` from `RESOURCE_MIME_TYPE`. No Claude- or ChatGPT-specific APIs.
- Shared widget helper `widgets/shared/mcp-app.ts` calls `app.connect()` (required before `ontoolresult` and `callServerTool`) and syncs host theme (`applyDocumentTheme`, `applyHostStyleVariables`, `applyHostFonts`, `onhostcontextchanged`); `widgets/shared/styles.css` has light and `[data-theme="dark"]` palettes.
- Tool descriptions updated so the model picks table, chart or form based on user intent.
- Widget build script: `npm run build:widgets` (`scripts/build-widgets.mjs`) runs before dev/deploy/typecheck/test; generated bundles are gitignored build output.
- Step 09 naming/config updated (`learn-mcp-step-09`, `STEP09_*` env vars, compatibility date `2026-12-24`).

## Real tenant onboarding and data (verified)
- Real Better Auth sign-up and organization creation via `https://learn-mcp-step-09.afaqulislam.workers.dev/login` (no fabricated identities):
  - Company A `ZOio7Uwh2UjUH3YvkasdZncl76e9MME1`, metadata `{"tier":"shared"}`, 1 owner member
  - Company B `YU6n4LahdJqerpsdZPMPmLt9NSiSG9I1`, metadata `{"tier":"dedicated"}`, 1 owner member
  - Active D1 session has `activeOrganizationId` set to Company B.
- `DEDICATED_DB_ORG_IDS` was updated (approved secret update) to the real Company B org ID so Company B routes to the dedicated Hyperdrive binding; all other orgs fail closed with `TenantDatabaseRoutingError`.
- Real company-scoped data seeded and embedded with `npm run embed -- --seed --org-a ZOio7Uwh2UjUH3YvkasdZncl76e9MME1 --org-b YU6n4LahdJqerpsdZPMPmLt9NSiSG9I1` (Workers AI `@cf/baai/bge-m3`), plus one distinguishable order per company inserted under its own RLS tenant transaction (`ORD-STEP09-A` on shared, `ORD-STEP09-B` on dedicated).
- Live tool results (verified against real seeded data):
  - Company A (shared): 25 orders, `ORD-STEP09-A` present and `ORD-STEP09-B` absent, 6 customers, 8 products, 8 sales-summary rows, product-grouped revenue 7539.50
  - Company B (dedicated): 25 orders, `ORD-STEP09-B` present and `ORD-STEP09-A` absent, 6 customers, 8 products, 8 sales-summary rows, product-grouped revenue 7511.50
- RLS checks as `app_connector` (`rolbypassrls=false`, `relforcerowsecurity=true` on all 6 business tables): own-org context sees 25 orders on each database; foreign-org context sees 0 on both; a non-allowlisted dedicated org is denied before any DB connection.

## Verification (this session)
- `npm run build:widgets`: 3 widgets built (`orders-table`, `sales-chart`, `order-form`), ~675 KB each, React production build, no dev warnings.
- `npm run typecheck`: passed (`build:widgets && cf workers types && tsc --noEmit`).
- `npm test`: passed (13 files, 90 tests; includes widget resource and tool-to-widget link tests).
- `npm run eval:retrieval:ci`: passed (10/10 found, 2/2 abstentions, 0 cross-tenant leaks, deterministic threshold 0.75).
- MCP tool/resource check against real seeded data: 3/3 tool-to-widget links, 3/3 `ui://` resources with `text/html;profile=mcp-app` and the `connect()` + host-theme bundle fix.
- `npm run deploy`: production binding check passed; live `/mcp` returns 401 with `WWW-Authenticate` and OAuth resource metadata, `/login` 200, `/.well-known/oauth-protected-resource/mcp` 200, `/.well-known/oauth-authorization-server` 200, `/api/auth/ok` 200. Latest version bindings include all Step 09 D1/KV/Hyperdrive/AI/secret bindings.

## Manual client verification (done by learner)
- Connected `https://learn-mcp-step-09.afaqulislam.workers.dev/mcp` in **Claude** (claude.ai or Claude Desktop) and in **ChatGPT** (custom MCP server in ChatGPT Plugins) with the real Better Auth account, and tested the three widget prompts:
  1. "Show my recent orders in the orders table widget."
  2. "Give me a sales by month chart in the sales chart widget."
  3. "Create an order in the order form widget for customer CUST-001 with 2 of PROD-001, status paid."
- Screenshots saved in this step folder:
  - Claude: `claude.png`, `claude-02.png`, `claude-03.png`
  - ChatGPT: `chatgpt.png`, `chatgpt-02.png`, `chatgpt-03.png`, `chatgpt-04.png`
- defence video: per mentor confirmation in the FDE and Startup Founders Enterprise WhatsApp group, the defence video will be recorded in the last step and its link provided only at the last stage.

## Reflection
- Learned: MCP Apps widgets are MCP resources (`ui://`) linked from tools by `_meta.ui.resourceUri`; the widget renders tool results and can call server tools back through the host, with the server re-checking tenant identity on every callback.
- Hard part / how I got past it: making widgets self-contained for a Workers-hosted MCP server and giving Step 09 its own D1/KV/Neon/Hyperdrive bindings without touching Step 07/08; I built React widgets with Vite into inlined HTML strings, fixed the missing `app.connect()` handshake and host theme sync, and verified every live binding and RLS boundary after deploy.
- Next: build Step 10 (Skills over MCP) on this server, sharing a skill across companies while keeping per-company skills tenant-scoped, and decide when a reusable procedure belongs in a skill instead of a widget.
