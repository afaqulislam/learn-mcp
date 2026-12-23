Step 08 `/mcp` URL: **https://learn-mcp-step-08.afaqulislam.workers.dev/mcp**

## What was built

- `db/migrations/008_semantic_search_pgvector.sql`: enables `vector`, adds `products.description` and `products.description_embedding vector(1024)`, and creates `policy_documents` / `policy_passages` with `org_id` in every key, `vector(1024)` embeddings, and forced RLS (`USING` + `WITH CHECK` on `current_setting('app.tenant_id', true)`). It also pins `app_connector`'s `search_path` to `public` and removes EXECUTE on newly installed pgvector functions, so installing the extension cannot widen the connector's privileges.
- `src/embeddings.ts`: `embedText` uses the Worker's `AI` binding with `@cf/baai/bge-m3` (1,024 dimensions) and fails loudly on a missing binding or wrong dimension count. `EMBEDDING_MODE=deterministic` is a local, network-free embedder for tests and CI. The real model's maximum accepted cosine distance is **0.45**; deterministic CI uses **0.75** because its distance scale differs.
- `src/server.ts`: added read-only `search_sales_policy` (top three cited passages with document, line, distance and similarity; abstains above the distance threshold) and `find_products` (semantic match over company product descriptions), plus admin/owner-only `add_policy_document`. All three schemas are strict and reject `org_id`, `company_id` and `user_id`; company identity comes only from the verified session. `list_my_companies` is registered for signed-in users.
- `src/db.ts`: every tenant transaction now pins `search_path` to `public` and sets `app.tenant_id` locally. Tools never open a raw connection or choose a tenant. Dedicated routing is fail-closed (`TenantDatabaseRoutingError`) when a dedicated-tier org is not in the allowlist.
- `src/auth.ts`: Better Auth + `mcpPlugin` issues OAuth tokens; `customAccessTokenClaims` derives `activeOrganizationId` from the signed-in user's D1 session/membership (verified, fail-closed). No org ID is accepted from tool input.
- `src/index.ts`: `/login` supports real Better Auth sign-up/sign-in and then company create/list/set-active (`/api/auth/organization/create|list|set-active`) before continuing `/api/auth/oauth2/authorize`. `/mcp` rejects `org_id` query param and uses `requireMcpAuth` + verified tenant resolution.
- `scripts/embed.ts` (`npm run embed`): embeds shared/dedicated fixture or real org IDs with real Workers AI. For real Better Auth org IDs use `npm run embed -- --seed --org-a <real-shared-org-id> --org-b <real-dedicated-org-id>`.
- `evals/retrieval.json`: twelve questions — six per company, five answerable and one off-topic abstention each. `npm run eval:retrieval` measures retrieval on both databases with real embeddings; `npm run eval:retrieval:ci` runs the same set in memory with no database or network.
- `.github/workflows/step-08-retrieval.yml`: CI runs typecheck, tests and the deterministic retrieval eval.

## Scoring formula and thresholds

Search uses pgvector's cosine distance operator `<=>` (`embedding <=> query_embedding`). **Smaller distance means closer.** For each returned passage the tool reports `similarity = 1 - distance` alongside the raw distance, document ID and line number. A question is answered only if the best distance is **less than or equal to the threshold**; when the best distance is above the threshold the tool returns no passages, `abstained: true`, and a message telling the model to say the policies do not cover the question. Top K is 3.

- Real `@cf/baai/bge-m3` (production and `npm run eval:retrieval`): **threshold 0.45**. In threshold tuning, the farthest expected passage was **0.327** and the nearest off-topic distance was **0.510**, so 0.45 separates them with margin. In the final split-database run the farthest expected passage was **0.326851**.
- Deterministic local embedder (Vitest and CI, `npm run eval:retrieval:ci`): **threshold 0.75**. Its distance scale differs; the farthest expected passage was **0.655** and the nearest off-topic distance was **0.891**.

## Resources used (Step 08 only; nothing from Step 07)

| Resource | ID / name |
| --- | --- |
| Worker | `learn-mcp-step-08`, version `0bc7b910-c42d-4cd3-a269-b94c8760cd8d` |
| Neon shared branch | `step-08` (`br-flat-breeze-biqagtu8`, parent `step-07`, project `raspy-salad-79951137`) |
| Neon dedicated database | separate Free project `learn-mcp-step-08-dedicated` (`cold-night-65276691`), primary branch `main` (`br-restless-boat-bic4srpr`, region `aws-ap-southeast-1`, Postgres 18) |
| D1 auth database | `learn-mcp-step-08-auth` (`7ddbcc59-a1e9-4935-b047-0af18812355b`) |
| KV settings namespace | `learn-mcp-step-08-settings` (`85ef519e574845c1804ce9f00afe6ff7`) |
| Hyperdrive (shared) | `learn-mcp-step-08-shared` (`f5b185db3779407e8a26110bc528b8e0`) |
| Hyperdrive (dedicated) | `learn-mcp-step-08-dedicated` (`d2df434f281b4df2b81564d2c306780a`) |

Both Hyperdrive configs have query caching disabled. The `AI` binding uses `@cf/baai/bge-m3`. No existing Neon branch was deleted and no paid plan or billing action was taken.

## Real org verification (verified 2026-12-23)

- Step 08 D1 contains exactly **1 shared** real Better Auth organization (Company A, tier `shared`) and **1 dedicated** real Better Auth organization (Company B, tier `dedicated`), with real member records. (IDs provided by user and verified present in D1; not reprinted.)
- `npm run embed -- --seed --org-a <real-Company-A-id> --org-b <real-Company-B-id>` was run successfully: demo sales rows seeded and **9/9 policy passages + 8/8 product descriptions** embedded for each real org using real Workers AI `@cf/baai/bge-m3` (1024 dims). Company A data in shared Neon DB; Company B data in dedicated Neon DB.
- DB-side verification as `app_connector` (`rolbypassrls=false`, both DBs, real org IDs): Company A context on shared DB sees 9 passages / 3 docs / 8 embedded products; real Company B context on same DB sees 0/0/0; no-tenant sees 0. Company B context on dedicated DB sees 9/3/8; Company A context sees 0/0/0; no-tenant sees 0. Forced RLS true on `policy_documents`, `policy_passages`, `products`.

## Binding conflict / secret configuration (resolved)

- **Cause:** previous production binding `DEDICATED_DB_ORG_IDS` was `plain_text` (empty), conflicting with secret update.
- **Fix deployed:** config now declares `DEDICATED_DB_ORG_IDS` as `bindings.secret()` (same app env name). Deployed version `0bc7b910-c42d-4cd3-a269-b94c8760cd8d` shows `DEDICATED_DB_ORG_IDS` as `secret_text` (value hidden). Real Company B org ID was configured as the production secret during deploy (no secret printed). Unrelated bindings unchanged.

## Client testing (reported by user; genuine screenshots in folder)

The user reported the following real Claude/ChatGPT test outcomes. Screenshot files are present in this folder (valid PNGs): `claude.png`, `claude-02.png`, `claude-mcp.png`, `chatgpt.png`, `chatgpt-02.png`, `chatgpt-03.png`, `chatgpt-04.png`, `chatgpt-05.png`, `chatgpt-06.png`, `chatgpt-mcp.png`. I could not inspect image contents in this environment (image input not supported), but verified file presence/PNG headers.

**Company A (shared)**
- Claude and ChatGPT identified Company A as active.
- First-time buyer discount: maximum 5%, supported by `discount-policy`, line 1.
- Repeat customer discount: maximum 10% above $500, supported by line 2.
- Mining equipment warranty question: correctly abstained because available policy passages did not support an answer.
- Best warehouse stock-scanning product: PROD-007 Handheld Stock Terminal.
- Requests for another company's policies returned no passages (client-level refusal/empty result).

**Company B (dedicated)**
- Claude and ChatGPT identified Company B as active.
- First-time buyer discount: maximum 8%, supported by `discount-policy`, line 1.
- Repeat customer discount: maximum 15% above $500, supported by line 2.
- Mining equipment warranty question: correctly abstained.
- Best warehouse stock-scanning product: PROD-007 Handheld Stock Terminal.
- Requests for another company's policies returned no passages (client-level refusal/empty result).

**Evidence note:** the client-level "no passages / refusal" confirms the tool response behaved safely in those sessions. **Database-level isolation is independently verified** by app_connector/RLS probes (foreign real tenant sees 0 rows; no-tenant sees 0) and by automated cross-tenant tests/eval (`wrongTenantLeaks: 0`, `isolationOk: true`). Client refusal alone is not used as the only isolation proof.

## Product catalog corrections (applied)

Real client testing and DB inspection found mismatched product descriptions (present in both Company A and Company B records, and in migration source). Corrected with explicit approval for these 3 products only (no other production records changed):

| Product | Name (canonical) | Old description (wrong) | Corrected description |
|---|---|---|---|
| PROD-001 | Thermal Label Printer (CAT-01 Hardware) | "A compact insulated cooler box for keeping food and drinks cold during transport." | "A thermal label printer for printing shipping and product labels." |
| PROD-002 | Shipping Labels (1000) (CAT-02 Consumables) | "A sturdy reusable bottle for carrying drinking water through the workday." | "A roll of 1,000 shipping labels for packages and inventory." |
| PROD-003 | USB Barcode Scanner (CAT-01 Hardware) | "A pack of plain paper bags for packing small retail orders." | "A USB barcode scanner for scanning product codes at checkout or in the warehouse." |

**Applied (both shared and dedicated production Neon DBs, real Company A/B tenant rows only):** updated the 3 descriptions and set `description_embedding = NULL` for those 3 rows, then regenerated embeddings via existing supported workflow (`npm run embed -- --org-a <real-Company-A-org-id> --org-b <real-Company-B-org-id>`, real IDs used; not printed). **Verified:** both DBs show corrected descriptions and `has_embedding=true`, `dims=1024` for PROD-001/002/003. No migrations run; no other product records changed.

**Repo source fix:** `db/migrations/008_semantic_search_pgvector.sql` updated with the same three descriptions.

## Checks actually run

| Check | Result |
|---|---|
| `npm run typecheck` (`cf workers types && tsc --noEmit`) | PASS |
| `npm test` (full Vitest suite, Workers runtime plugin) | **PASS — 88 passed, 0 skipped, 0 failed** (12 files) |
| `npm run eval:retrieval:ci` (deterministic, no DB/network) | PASS — found in top three **10/10**, correct abstentions **2/2**, threshold **0.75**, topK 3, wrongTenantLeaks 0 |
| Real-AI eval 401 diagnosis/fix | Initial run failed with Workers AI 401 (`Authentication error`). Cause: stale local Cloudflare OAuth token used by `scripts/embedding-env.ts` fallback (no secret printed). Fix: refreshed local cf auth session (cf CLI command succeeded), confirmed AI REST auth returned 200; reran eval. |
| `npm run eval:retrieval` (real Neon + Workers AI, rerun after fix) | PASS — **10/10 found in top three**, **2/2 correct abstentions**, wrong-tenant leaks **0**, `isolationOk: true`, threshold **0.45**, topK 3, model `@cf/baai/bge-m3`, dims 1024. Raw evidence `evals/last-run.json` (git-ignored). |
| Product description DB correction + re-embed (real orgs, both DBs) | PASS — 3 rows updated per real org (shared+dedicated), stale embeddings nulled, re-embedded; verified corrected descriptions + `has_embedding=true`, `dims=1024`. |
| Product-search + tenant-isolation tests after correction | PASS — `test/semantic-search.test.ts` + `test/tenancy/cross-tenant.integration.test.ts`: **2 files, 27 tests passed**. |
| Real-org DB/RLS/tenant-isolation probe (`app_connector`, both DBs) | PASS — own tenant visible, foreign tenant 0, no-tenant 0; `rolbypassrls=false`; forced RLS true |
| Production-configured `npx cf build` (STEP08_PROD_* env, no secrets printed) | PASS |
| Live `POST /mcp` without session | PASS (fail-closed) — 401 + WWW-Authenticate resource metadata |
| Live OAuth metadata / protected-resource | PASS — OAuth metadata 200 with CIMD support; protected-resource 200; login UI live |

## Screenshot evidence (genuine files present)

All 10 PNG files exist and have valid PNG headers. Best OAuth/MCP connection evidence: `claude-mcp.png`, `chatgpt-mcp.png`. Tool/result evidence: `claude.png`, `claude-02.png`, `chatgpt.png`, `chatgpt-02.png`, `chatgpt-03.png`, `chatgpt-04.png`, `chatgpt-05.png`, `chatgpt-06.png`. (Contents not visually inspected by agent due to model image-input limitation; files were not modified.)

## Defence video note

It has been confirmed from mentors of the FDE and Startup Founders Enterprise WhatsApp group that the defence video will be recorded in the last step and the link will be provided only at the last stage.


Reflection: what I learned — Real Workers AI embeddings aur deterministic CI embeddings ke distance scales alag hote hain, isliye dono ke liye alag tuned threshold chahiye; active org claim sirf verified D1 membership ke baad dena safe hai.
Reflection: what was hard and how I got past it — product descriptions product names se mismatch thay; source migration fix ki, lekin production DB update/embedding regen ke liye approval gate rakha.
Reflection: what I will learn next on my own — approval ke baad product descriptions DB mein correct karke embeddings regenerate karunga aur Claude/ChatGPT mein product search quality dobara verify karunga.
