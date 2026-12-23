# Step 08 tenant isolation

## Boundaries

- Company (`orgId`), user, role and tier are resolved once per request from the verified token by the tenant module. No tool, resource or prompt takes a company or user ID. The three new tools use `.strict()` Zod schemas, so `org_id`, `company_id` and `user_id` are rejected at the protocol boundary.
- Shared-tier companies use the Step 08 Neon shared branch (`step-08`). The dedicated-tier company uses a separate Neon Free project (`learn-mcp-step-08-dedicated`, primary branch `main`), which is an independent Postgres database so a dedicated tenant's rows never share storage with shared-tier tenants. Both databases carry `policy_documents` and `policy_passages` with `FORCE ROW LEVEL SECURITY` and `USING` / `WITH CHECK` policies on `current_setting('app.tenant_id', true)`. Verified: `relrowsecurity=true`, `relforcerowsecurity=true`, `app_connector.rolbypassrls=false`.
- Every read and write goes through `withTenantTransaction`. It pins `search_path` to `public` and sets `app.tenant_id` with `set_config(..., true)` inside the transaction, so the value is local to that transaction. Tools never open a raw connection and never choose a tenant.
- Dedicated routing is keyed only by real Better Auth org IDs in the `DEDICATED_DB_ORG_IDS` allowlist. A dedicated-tier org whose real org ID is not allowlisted fails closed with `TenantDatabaseRoutingError` instead of being misrouted into shared data.
- `/login` supports real Better Auth company creation/list/selection (`/api/auth/organization/create|list|set-active`). `customAccessTokenClaims` stamps a verified `activeOrganizationId` only when the signed-in user has a matching D1 membership. `resolveTenantContext` rechecks D1 membership/role on every MCP request.
- KV/cache keys and log fields keep the `org:<orgId>:...` prefix from the tenant helpers. Background work is out of scope for this step.
- `add_policy_document` is admin/owner only. It embeds outside the transaction (bounded by 60 passages) and replaces the old document and all its passages inside one tenant transaction, so a failure cannot leave a half-written document.

## Embedding and retrieval flow

1. `npm run embed` reads only rows visible under the current tenant and embeds each passage and product description with `@cf/baai/bge-m3` (1,024 dimensions). It writes vectors only with the tenant GUC set and a matching `org_id`. For real orgs, use `--seed --org-a <real-shared-org-id> --org-b <real-dedicated-org-id>`.
2. `search_sales_policy` embeds the user's query, ranks `policy_passages` by `embedding <=> query` with `org_id` scoped by RLS, returns at most three cited passages with `similarity = 1 - distance`, and abstains when the best cosine distance exceeds 0.45 (real model). No raw vector is returned.
3. `find_products` performs the same tenant-scoped vector ranking over `products.description_embedding`.
4. Both tools return `orgId` from the verified session, never from tool input; a guessed `org_id` is rejected by the strict schema before the tool runs.

## Evidence (verified)

- Real Step 08 D1 organizations exist: 1 shared (Company A) and 1 dedicated (Company B) with real member records (user-provided IDs verified present in D1; not reprinted).
- Real-org seeding/embeddings completed for both real orgs: 9 passages + 3 docs + 8 embedded products per org. Company A data in shared Neon DB; Company B data in dedicated Neon DB.
- `app_connector` DB verification (real org IDs, both DBs): own tenant sees 9/3/8, foreign real tenant sees 0/0/0, no-tenant sees 0. `rolbypassrls=false`; forced RLS true.
- `npm test`: **88 passed, 0 failed, 0 skipped** (12 files) including tenant isolation, dedicated routing, real-org allowlist/active-org claim, and deterministic retrieval.
- `npm run eval:retrieval:ci`: 10/10 found, 2/2 abstentions, wrongTenantLeaks 0.
- `npm run eval:retrieval` (real Neon + Workers AI): 10/10 found, 2/2 correct abstentions, 0 wrong-tenant leaks, `isolationOk: true`.

## Production routing configuration (verified)

- Deployed Worker `learn-mcp-step-08` version `0bc7b910-c42d-4cd3-a269-b94c8760cd8d` has `DEDICATED_DB_ORG_IDS` as a `secret_text` binding (value hidden). The real Company B org ID is configured in that secret (configured during deploy; not printed). Company A is not in the dedicated allowlist and uses shared Hyperdrive.
- Hyperdrive bindings unchanged: shared `f5b185db3779407e8a26110bc528b8e0` (step-08 Neon branch), dedicated `d2df434f281b4df2b81564d2c306780a` (separate Neon project).
- Live unauthenticated `/mcp` returns 401.

## Remaining manual proof

- Real end-to-end OAuth MCP session proof (Company A/B selection, `list_my_companies`, live dedicated routing) still requires manual Claude/ChatGPT authorization/screenshots. Not fabricated.
