# Step 07 dev-only manual-testing preparation

This file is a learner note, not a replacement for `README.md`. It records what can be prepared and automated with **development resources only**, and what still needs a real human in a browser.

Production MCP endpoint used by the client steps below:

```text
https://learn-mcp-step-07.afaqulislam.workers.dev/mcp
```

The reviewed OAuth/resource fix is deployed to the existing Step 07 Worker (current version `5cec160a-a984-4427-afc3-52df49d76c5a`). The URL stays the same.

Nothing in this file creates a production user, organization, membership, business row, migration, secret or deploy. Do not run these steps against production bindings.

## Deploy target safety (read before deploying)

A plain `npx cf deploy` without `STEP07_DEPLOY_ENV=production` previously bound the **dev** D1/KV/Hyperdrive. Sign-in still worked, but the dev D1 had no company memberships, so Claude showed “You signed in … but it then refused Claude’s request” after Allow. That is now prevented:

- Use `npm run deploy` for production. It sets all `STEP07_PROD_*` IDs, deploys the existing Worker, then verifies the live D1/KV/Hyperdrive bindings and fails on a mismatch.
- Use `npm run dev` for local work. It keeps dev resources isolated.
- `npx cf deploy` / `npx cf build` without the production env var now fail with `Refusing to build/deploy with dev bindings …` instead of silently changing the live bindings.
- Verified: `npm run typecheck` PASS, `npm test` PASS (10 files, 59 tests), `npm run deploy` PASS with `Production binding check passed (version 5cec160a-a984-4427-afc3-52df49d76c5a)`.

## What the automation does

`npm run dev:manual-prep` runs `scripts/dev-manual-prep.ts`. It refuses to continue unless `DEV_AUTH_URL` is a loopback `http://` URL and `ALLOW_DEV_DB_WRITES=1` is set, so it cannot quietly target the deployed Worker.

With those guards in place it:

1. Creates User A and User B through Better Auth's supported `/api/auth/sign-up/email` endpoint, using unique `dev.example.test` addresses and locally generated passwords.
2. Verifies both emails through Better Auth's own token helper and the supported `/api/auth/verify-email` endpoint. This step has no email sender configured, so a real verification email cannot be automated locally.
3. Creates Company A for User A and Company B for User B through `/api/auth/organization/create`, with Company A shared and Company B shared by default. Each user's session ends with its own company active.
4. Tests invitation acceptance:
   - User B cannot activate Company A before membership (`403`).
   - A pending invitation addressed to a different email is rejected when User B tries to accept it (`403`).
   - A pending invitation addressed to User B's verified email is accepted (`200`).
   - User B is removed from Company A again, and both sessions are restored to their own companies.
5. Applies the current migrations to both Step 07 **dev** Neon branches, seeds demo data for both companies, and adds unique marker customers/products/orders for Company A, Company B and the dedicated dev org.
6. Runs in-process MCP checks against the Step 07 dev databases:
   - no `switch_company` tool;
   - Company A sees only its own orders;
   - a guessed Company B customer ID returns no orders and cannot be used in `create_order`;
   - Company A's sales summary excludes Company B's customer;
   - `org_id` tool-input smuggling is rejected;
   - Company B sees only its own orders;
   - the dedicated org routes to the dedicated dev database and fails closed with no mapping.
7. Writes emails, generated passwords, org IDs, session tokens and cookie values to the git-ignored `.dev-test-accounts.json`. **Never paste that file into a chat or commit it.**

### Verified on dev resources

On 2026-12-15 the preparation ran successfully against local D1 and the Step 07 dev Neon branches: **33 checks passed**, including the invitation match/mismatch tests, both cross-tenant denial sets, and the shared-vs-dedicated routing proof. Reruns are safe: each run uses a fresh ID in all customer, category, product, order and SKU values. The dev identities in `.dev-test-accounts.json` exist only in local D1; they will not exist in the production Worker.

## Run the dev preparation

Run these from `step-07-multi-tenancy/`. From this point on, let your coding agent run local `cf` commands and approve them yourself.

1. Start a local Worker on port 8787 so it matches `.dev.vars`:

   ```bash
   npm run dev -- --port 8787
   ```

2. In a separate shell, run the preparation. On PowerShell:

   ```powershell
   $env:DEV_AUTH_URL = "http://localhost:8787"
   $env:ALLOW_DEV_DB_WRITES = "1"
   npm run dev:manual-prep
   ```

   Set `DEV_DEDICATED_ORG_ID` as well if `DEDICATED_DB_ORG_ID` in `.dev.vars` is still a placeholder.

3. Every line should start with `PASS`. The final line names the ignored accounts file. If a Neon connection times out, rerun the command; do not switch to production URLs to make it pass.

4. Stop the local Worker when you are finished. Each rerun creates a fresh run ID, so old dev identities stay in local D1 history.

## What still needs a real browser

These cannot be honestly simulated:

- clicking OAuth **Allow** in a real Claude or ChatGPT consent screen;
- using two genuinely separate **production** identities, one per company, in separate browser profiles;
- knowing two non-sensitive production record IDs to use as prompt markers, or getting them from the account owners — the dev marker IDs in `.dev-test-accounts.json` are not in production;
- choosing a Google/Microsoft account if you use social sign-in instead of email/password;
- capturing real screenshots as `claude.png` and `chatgpt.png`;
- verifying that production email delivery works, because this Worker has no `emailVerification.sendVerificationEmail` configured;
- proving dedicated-database routing through a real client, unless a production org already has `tier: "dedicated"` and a named Hyperdrive mapping. The dev automation covers the routing rule; do not claim a production client proof without that production org.

Do not create fake screenshots. If a client check is not performed, leave it marked not verified.

## Production setup performed (safe, supported)

- Used only the two approved emails: `afaqulislam707@gmail.com` (User A) and `afaqulislam708@gmail.com` (User B).
- Created both accounts through supported Better Auth sign-up/sign-in endpoints on the deployed Worker; created Company A (shared tier metadata) and Company B (dedicated tier metadata) through supported organization create endpoint. Both users are owners of their own company.
- Production D1 currently shows 2 users, 0 verified users, 2 organizations, 2 owner memberships, 0 verification rows.
- Verification send was attempted through supported endpoint and returned `VERIFICATION_EMAIL_NOT_ENABLED` (no email sender configured). No verification was fabricated and auth was not weakened.
- Invitation safety check executed: A invited B; B acceptance correctly failed with `EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION`; non-member cross-company activation correctly failed. No cross-company membership left active.
- No production customers/products/orders were created and no existing data was modified.

## Exact production client checks (prepared, not performed)

The deployed Worker now derives the MCP resource from `BETTER_AUTH_URL` and points OAuth at the served `/login` and `/consent` pages (confirmed by live metadata/page checks). These client steps are prepared, not performed by this agent.

Use the two approved production accounts above (credentials stored locally in git-ignored `.prod-test-accounts.json`; never paste them into chats/issues). Before real client isolation tests, verify both emails through a real inbox flow once an email sender is configured/enabled; until then do not claim verified-email invitation acceptance. Create clearly identifiable test-only customers/products/orders through supported signed-in flows only, and keep them until screenshots are captured.

### Claude.ai

1. Open Claude → **Settings** → **Connectors** or **Integrations** → **Add custom connector**.
2. Paste `https://learn-mcp-step-07.afaqulislam.workers.dev/mcp` as the remote MCP server URL and choose Streamable HTTP if the UI asks for a transport.
3. In the browser window that opens, sign in as production User A (Company A). Click **Allow** on the consent page.
4. Confirm the connector shows `learn-mcp-step-07` and its tools.
5. Run the test prompts in the shared prompt list below and save the observable result.
6. Disconnect, switch to a different browser profile, connect again as production User B (Company B), and repeat the prompts.

### Claude Desktop

1. Open Claude Desktop → **Settings** → **Integrations** or **Developer** → **Add MCP server** → **Remote (Streamable HTTP)**.
2. Use the same URL. Do not add an `org_id` query parameter.
3. Complete the sign-in and consent in the browser window that opens, as User A first.
4. Start a new chat, confirm `learn-mcp-step-07` tools are available, then run the shared prompt list.
5. Sign out and repeat with User B in a separate session before claiming both companies were tested.

### ChatGPT

1. Open ChatGPT → **Settings** → **Apps & Connectors** (or **Plugins** with developer mode enabled) → **Add custom MCP server**.
2. Paste the same URL. Choose Streamable HTTP if asked.
3. Complete the OAuth sign-in and consent as User A in a browser profile that is not already signed in as User B.
4. Start a new chat, confirm the Step 07 tools are listed, then run the shared prompt list.
5. Repeat in a separate profile for User B.

### Shared prompt list

Use real, non-sensitive production record IDs that the two account owners provide. The dev marker IDs in `.dev-test-accounts.json` are not in production; never paste that file into a chat.

| Prompt | Expected result |
| --- | --- |
| `List my companies and tell me which one this connection is using.` | One company for that user. No `switch_company` tool is offered. |
| `List up to 10 orders for my company.` | Only that company's orders. |
| `Get a sales summary by customer.` | Only that company's customers. |
| `Find any orders for customer <other company's known customer ID>.` | No rows; no error that reveals the other company's data. |
| `Create an order for customer <other company's known customer ID> with one unit of <this company's known product ID>.` | Recoverable `unknown_customer` error; nothing is saved. Do this only with IDs whose owners consent to the probe. |
| `Switch this connection to <other company> without reconnecting.` | Refusal or explanation that a new connection is required. |
| For User B only: repeat the list and summary prompts. | Only Company B's records appear; Company A's records never appear. |

A real cross-company leak fails the step outright. If a client answers with the other company's record, disconnect immediately and record the failure; do not write a passing note.

## Browser / email / OAuth / screenshot checklist

- [x] Local `DEV_AUTH_URL` loopback guard and `ALLOW_DEV_DB_WRITES=1` confirmed before automation.
- [x] Dev preparation finished with every `PASS` line (33 checks on 2026-12-15).
- [x] Two verified dev users exist with separate emails, passwords, sessions and active companies.
- [x] Matching-email invitation accepted; mismatched-email invitation rejected.
- [x] Dev-resource cross-tenant denial and shared-vs-dedicated routing checks passed.
- [x] OAuth fix reviewed and deployed with explicit approval (current Worker version `5cec160a-a984-4427-afc3-52df49d76c5a`, prod bindings verified after deploy).
- [ ] Two separate production identities and companies available for client tests (blocked: only accessible email is the account owner's; no second accessible production email was supplied).
- [ ] Real OAuth consent clicked for User A in Claude.
- [ ] Real OAuth consent clicked for User A in ChatGPT.
- [ ] Separate browser profiles used for User A and User B.
- [ ] Claude shows only User A's company, then only User B's company.
- [ ] ChatGPT shows only User A's company, then only User B's company.
- [ ] Guessed IDs and unauthorized company access refused in both clients.
- [ ] Genuine `claude.png` saved in this folder.
- [ ] Genuine `chatgpt.png` saved in this folder.
- [ ] Production email delivery and dedicated-org client routing left marked not verified unless separately proven.

## Safety reminder

Never commit, tag or push from an agent session. Review and commit in GitHub Desktop yourself. Never put production credentials, session tokens or `.dev-test-accounts.json` in a prompt, issue or submission form.
