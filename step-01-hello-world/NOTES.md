https://learn-mcp-step-01.afaqulislam.workers.dev/mcp

# Step 01 Notes

## What this is
Minimal remote MCP server for Step 01 (Stockroom proof-of-reach), deployed as a Cloudflare Worker with a Streamable HTTP MCP endpoint at `/mcp`.

## Live endpoint
- MCP URL: `https://learn-mcp-step-01.afaqulislam.workers.dev/mcp`
- Worker URL: `https://learn-mcp-step-01.afaqulislam.workers.dev`
- Worker name: `learn-mcp-step-01` (Cloudflare account subdomain: `afaqulislam.workers.dev`)

## Tools
- `greet` (required `name: string`): returns a friendly greeting containing the supplied name.
- `get_time` (optional `timezone: string`, IANA): returns the current time. Defaults to UTC. Handles invalid timezones with a clear error (`isError: true`) and does not crash.

## How to run / test / deploy
Run commands from `step-01-hello-world/`.

```powershell
npm install
npm run typecheck   # runs: wrangler types && tsc --noEmit
npm test            # Vitest + @cloudflare/vitest-plugin concurrency test
npm run dev         # local Worker (Wrangler)
npm run deploy      # deploy to Cloudflare (requires login + workers.dev subdomain)
```

Local MCP endpoint (when dev server is running): `http://127.0.0.1:8787/mcp`

MCP Inspector (manual UI check):
```powershell
npx @modelcontextprotocol/inspector
```
Connect to the local or deployed `/mcp` URL using Streamable HTTP, list tools, and call `greet` / `get_time`.

## Implementation decisions
- Followed the Step 01 README/AGENTS (Wrangler workflow) rather than the prompt's `cf` CLI instruction (conflict noted before implementation).
- Used Cloudflare stateless MCP handler: `createMcpHandler` from `agents/mcp`.
- Used MCP SDK v2 package `@modelcontextprotocol/server` pinned to `2.4.0` (the peer dependency version declared by installed `agents@0.36.0`).
- Also installed `@modelcontextprotocol/sdk@1.32.2` because `agents@0.36.0` declares it as a peer dependency (not imported by our code).
- Created the handler once at module scope, but created a fresh `McpServer` and registered tools inside a per-request factory (`createServer`) to avoid request-state sharing.
- Kept the server stateless (no module-level request data, no in-memory session state).
- Used Zod 4 object schemas for tool inputs and returned structured content plus a short text summary.
- Invalid timezone handling uses `Intl.DateTimeFormat` validation and returns a clear MCP tool error result (`isError: true`) instead of throwing.
- `compatibility_date` set to `2026-12-11` (UTC). No `nodejs_compat` flag.

## Checks actually run (evidence)
- `npm install` in `step-01-hello-world/`: passed.
- `npm run typecheck` (`wrangler types && tsc --noEmit`): passed.
- `npm test` (`vitest run`): passed (1 test file, 1 test passed). Concurrency test sent 20 concurrent `tools/call` requests to `greet` with different names and verified each response contained its own name (no mixing).
- Local dev server (`npm run dev`): started successfully at `http://127.0.0.1:8787`.
- Local MCP endpoint checks (direct JSON-RPC over HTTP): passed.
  - `tools/list` returned `greet` and `get_time`.
  - `greet` with `{"name":"Afaq"}` returned greeting containing `Afaq`.
  - `get_time` with `{}` returned current UTC time.
  - `get_time` with `{"timezone":"Asia/Karachi"}` returned Asia/Karachi time.
  - `get_time` with `{"timezone":"Mars/Olympus"}` returned clear invalid-timezone error (`isError: true`).
- Deployment (`npx wrangler deploy`): passed after Cloudflare login and workers.dev subdomain registration.
  - Actual deployed URL: `https://learn-mcp-step-01.afaqulislam.workers.dev`
  - Actual MCP endpoint: `https://learn-mcp-step-01.afaqulislam.workers.dev/mcp`
- Deployed MCP endpoint verification (direct JSON-RPC over HTTP): passed for `tools/list`, `greet`, and invalid-timezone `get_time` error case.
- Claude connector (verified by user): successfully called `greet` and returned `Hello, Afaq! Welcome to Stockroom's MCP server.`
- ChatGPT connector (verified by user): successfully called `greet` and returned `Hello, Afaq! Welcome to Stockroom's MCP server.`

## MCP Inspector Verification
- Date/time (local): 2026-12-11 21:13:46 +05:00
- Inspector (official): `@modelcontextprotocol/inspector@2.19.0` (CLI mode) on Node `v24.22.3` / npx `11.14.0`
- Target (deployed): `https://learn-mcp-step-01.afaqulislam.workers.dev/mcp`
- Result: **PASS**

Actual CLI checks run (official MCP Inspector):
- `tools/list` -> PASS (`greet` and `get_time` returned with expected schemas/annotations)
- `tools/call greet` (`name=Afaq`) -> PASS (`Hello, Afaq! Welcome to Stockroom's MCP server.`)
- `tools/call get_time` (`timezone=Asia/Karachi`) -> PASS (returned Asia/Karachi time with `GMT+5`)
- `tools/call get_time` (`timezone=Mars/Olympus`) -> PASS (expected error handling: `isError:true`, `invalid_timezone`, clear message)

Note: Inspector browser UI was also launched/attempted, but tool-result screenshots were not captured reliably; no fake screenshots were added. CLI verification above is the recorded PASS evidence.

## Manual actions I performed
- Approved file creation/edits and command execution in OpenCode.
- Completed Cloudflare browser login (`wrangler login`).
- Registered Cloudflare `workers.dev` subdomain (`afaqulislam.workers.dev`) in dashboard.
- Approved deployment.
- Connected the deployed MCP server in Claude and verified a successful `greet` call.
- Connected the deployed MCP server in ChatGPT and verified a successful `greet` call.
- Saved `claude.png` and `chatgpt.png` in `step-01-hello-world/`.

## Errors encountered and fixes
- `npm install` failed initially because `@cloudflare/vitest-plugin@^0.13.0` did not exist; fixed by using a real version (`^1.11.3`) and compatible `vitest`/`typescript` versions.
- Typecheck failed initially because the vitest plugin config import path/types were not aligned with installed package exports; fixed by switching to `cloudflareTest` from `@cloudflare/vitest-plugin` and adding `test/env.d.ts` reference for `cloudflare:test` types.
- `npm test` failed after install with missing `@modelcontextprotocol/sdk/types.js` import from `agents`; fixed by adding the peer dependency `@modelcontextprotocol/sdk@1.32.2`.
- Concurrency test initially failed to parse SSE response format; fixed by adding an SSE-aware JSON-RPC response parser in the test.
- Concurrency test had a false-negative name assertion (`User-1` is contained in `User-10`); fixed by using distinct non-substring names.
- First deploy failed because no `workers.dev` subdomain was registered and Wrangler could not auto-register `learn-mcp-step-01`; fixed after manual subdomain registration, then deploy succeeded.

## Tooling used
- OpenCode v2.5.0
- Big Pickle
- Wrangler
- TypeScript
- Vitest

## Status
- Completed: server implementation, local typecheck, Vitest concurrency test, local MCP tool checks, Cloudflare deploy, deployed MCP endpoint verification, Claude connector verification, ChatGPT connector verification, screenshots present (`claude.png`, `chatgpt.png`), MCP Inspector verification **PASS** (official Inspector CLI against deployed `/mcp`: `tools/list`, `greet name=Afaq`, `get_time timezone=Asia/Karachi`, invalid timezone `Mars/Olympus` error case).
- Note: Inspector browser UI tool-result screenshots were not captured (not faked); CLI verification passed.

## Claude / ChatGPT integration notes (honest status)
- Claude: verified by user. The deployed connector successfully called `greet` and returned: `Hello, Afaq! Welcome to Stockroom's MCP server.` Screenshot file present: `claude.png`.
- ChatGPT: verified by user. The deployed connector successfully called `greet` and returned: `Hello, Afaq! Welcome to Stockroom's MCP server.` Screenshot file present: `chatgpt.png`.

## Reflection
1. What did I learn?
I learned how to build and deploy a minimal remote MCP server on Cloudflare Workers. I learned how the `/mcp` endpoint works, how to create the `greet` and `get_time` tools with typed inputs, and how to test them locally and after deployment. I also learned how to connect the deployed MCP server to Claude and ChatGPT and confirm that both could call the `greet` tool successfully.

2. What was difficult, and how did I solve it?
The difficult part for me was handling setup and tooling issues. I faced some setup and compatibility issues with the development tools and MCP dependencies. I also had to complete Cloudflare login and workers.dev subdomain setup before deployment worked. I solved these problems by checking the correct package versions, fixing the config and test issues, and finishing the Cloudflare setup step by step until the typecheck, tests, deployment, and endpoint verification all passed.

3. What will I study next on my own?
Next, I want to study MCP tool design more deeply, especially how to write better tool descriptions and schemas so AI clients choose the right tool. I also want to learn the next MCP features in the bootcamp and build more useful MCP servers.
