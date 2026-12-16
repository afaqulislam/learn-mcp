# Step 07 tenancy decision record

## Isolation models compared

| Model | Isolation | Cost | Migrations | Noisy neighbours | Backups/compliance | Step 07 choice |
| --- | --- | --- | --- | --- | --- | --- |
| Shared schema with row-level security | Good when every query is tenant-pinned and RLS is forced; one mistake in a query can be contained by RLS | Lowest | One migration set | Possible; limit per tenant, then move a tenant to its own database | One backup, with tenant filtering for exports | Default for small distributors |
| Schema per tenant | Stronger separation inside one database | Medium | Migration runner must visit every schema | Partial; still one compute/database | Per-schema export is possible but more work | Not chosen |
| Database or Neon project per tenant | Strongest isolation and easiest per-tenant restore | Highest | Same migration set must reach every database | Best; separate compute/storage | Simplest per-tenant compliance story | Enterprise tier only |

Stockroom serves many small distributors on shared tables with forced row-level security, and one large retailer on its own Neon database behind a named Hyperdrive binding. Tools see one data layer; they never choose a tier.

The runtime chooses tier from the signed-in organization's `tier` field (or `metadata.tier` when that field is absent), rechecked on every request. The `tenants` table is maintained by migrations/scripts as platform metadata; it is deliberately not queried by tools.

## Company identity and membership

- The company comes only from the verified Better Auth session's active organization. No tool, resource or prompt accepts `org_id` or `user_id` as input; `org_id` in the MCP URL is rejected with 400.
- Membership and role are re-read from D1 on every request through `getActiveMember`, so removal or demotion takes effect on the next call.
- `list_my_companies` is read-only and tells the user to reconnect to change company. There is no `switch_company` tool.
- `update_company_settings`, `invite_member` and `remove_member` require an `admin`/`owner` role from that fresh membership check.
- Invitations are accepted only through Better Auth's signed-in organization route. `requireEmailVerificationOnInvitation: true` plus the plugin's own checks enforce both email match and `emailVerified`. The Worker sends no email.
- Company settings live in Neon under RLS and are cached in Workers KV under `org:<orgId>:settings`. Updates clear that tenant-scoped key.

## Tenant helpers

- `tenantKey(ctx, ...parts)` produces company-prefixed KV keys.
- `tenantObjectName(ctx, object)` produces `org:<orgId>:user:<userId>:<object>` names for future Durable Objects.
- `tenantEnvelope(ctx)` produces `{ orgId, userId, requestId }` for future queue messages, Workflow runs, tasks and events.
- These are helpers only. Step 07 does not add Durable Object, Queue or Workflow runtime isolation; Steps 11 to 14 introduce those runtimes.

## Development resources created (Step 07 only; no Step 06 reuse)

- D1 auth DB: `learn-mcp-step-07-auth` (`ea11b93c-0b5c-4e66-af39-29f506ce1df0`), Better Auth migration applied local and remote.
- KV namespace: `learn-mcp-step-07-settings` (`01906472678e4fe89a0b793fb2d758b1`).
- Neon shared branch: `step-07` (`br-icy-fog-bizxjd4z`, project `raspy-salad-79951137`).
- Neon dedicated branch: `step-07-dedicated` (`br-withered-hall-bizp9uid`, project `raspy-salad-79951137`).
- Hyperdrive shared: `learn-mcp-step-07-shared` (`f2fd07303f1c4b52911c5ee18ced838d`), caching disabled.
- Hyperdrive dedicated: `learn-mcp-step-07-dedicated` (`9d4913d3f99d47f588c5f144e78194cd`), caching disabled.
- Same migrations applied to both Step 07 dev DBs (`npm run pg:migrate`, `npm run pg:migrate:all`).

## Production resources (existing, no new resources created)

- Worker: `learn-mcp-step-07`, deployed version `4fa15fef-3cc2-4a62-9a42-e063979e6e10`.
- D1 auth DB: `02f7f2ec-dd7b-431c-b6ad-aadd4a62b997`.
- KV namespace: `1b0db20accb947c794426fbedca2db9f`.
- Shared Hyperdrive: `990047c605134acab97da52233b87336`; dedicated Hyperdrive: `b09a9a848a2b4506a05d1562bce1fcf3`; both have caching disabled.
- `DEDICATED_DB_ORG_ID` text binding maps the approved dedicated production org (`Step07 Prod Company B / Dedicated`, org ID recorded in git-ignored `.prod-test-accounts.json`) to the existing dedicated Hyperdrive binding. No raw connection strings stored.
- Only `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` are Worker secrets; values were not read, printed or changed.

## Commands/results

- `npm run typecheck` - PASS.
- `npx cf build` - PASS.
- `npm test` - PASS (9 files, 55 tests, 0 skipped).
- `npm run dev:manual-prep` - PASS (33 checks, dev resources only).

## Production identity/setup evidence (approved emails)

- Approved emails used only: `afaqulislam707@gmail.com` (User A) and `afaqulislam708@gmail.com` (User B). No other addresses invented.
- Both users created through supported Better Auth sign-up/sign-in flows on production; sessions confirmed. Both currently `emailVerified=false` (no email sender configured).
- Company A created (shared tier metadata) for User A; Company B created (dedicated tier metadata) for User B. Each user is owner/member of own company. No existing production data changed/deleted.
- D1 read-only state after setup: 2 users, 0 verified, 2 organizations, 2 owner memberships, 0 verification rows, 0 invitations.

## Invitation / verification status

- Code/config: `organization({ requireEmailVerificationOnInvitation: true })`; no `sendVerificationEmail` configured.
- Production runtime check: `POST /api/auth/send-verification-email` returned `400 VERIFICATION_EMAIL_NOT_ENABLED` for both approved users.
- Production runtime check: User A invited User B; B's accept attempt returned `403 EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION` (correct). Non-member cross-company activation returned `403 USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION`.
- Correct verified-email acceptance in production: **not completed** (blocked by missing email sender/verification). Dev-resource verified-email acceptance remains PASS.

## Final verification (2026-12-17)

- 
pm run typecheck: PASS.
- 
pm test: PASS (10 files, 63 tests).
- 
px cf build with production env IDs: PASS. Plain 
px cf build is blocked by the Step 07 deploy guard unless production env is explicitly set (safety check).
- Live MCP endpoint (existing deployed Worker, no redeploy in this finalization): https://learn-mcp-step-07.afaqulislam.workers.dev/mcp (version 9630515b-11d2-4a7e-9b28-80603f2823ca); unauthenticated /mcp returns 401 with WWW-Authenticate resource metadata.
- Registered MCP read tools confirmed in schema inspection: list_customers, list_products, get_customer, get_product, get_order (read-only, strict, no tenant/user selector inputs).

## Verified client evidence (user-captured)

- Company A (shared, faqulislam707@gmail.com, org q0mleVXv7uS4FQ4IIQO9u2lEdnevi8O9): created/read order ORD-20261216-50507C46.
- Company B (dedicated, faqulislam708@gmail.com, org jy8I2YqTMiulcF0Ky8lbJbuBFNPXwM9C, mapped to dedicated Hyperdrive binding): created/read order ORD-20261216-AE2F17F5.
- Shared/dedicated isolation: Company A operated on the shared route; Company B operated on the dedicated route. Each session saw only its own company context/data.
- Reciprocal order access tests: Company A requesting Company B order ORD-20261216-AE2F17F5 was refused/not found in-company; Company B requesting Company A order ORD-20261216-50507C46 was refused/not found in-company.
- Rejected tenant selectors: org_id/company_id/user_id tool inputs were rejected by strict schemas; tenant came only from authenticated session.
- Genuine screenshots present: claude.png, chatgpt.png (extra captures also present). No screenshots fabricated or altered by this agent.

## Not claimed / blocked

- No new production deploy/resources/secrets/database changes during this finalization run.
- No additional test orders created.
- No git commit/tag/push/PR/submission performed.
