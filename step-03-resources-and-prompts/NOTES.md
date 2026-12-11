https://learn-mcp-step-03.afaqulislam.workers.dev/mcp

# Step 03 Notes

## What this is
Step 03 extends the Step 02 notes MCP server with the other two MCP primitives: **resources** and **prompts**. It keeps the same 4 tools (`list_notes`, `get_note`, `create_note`, `delete_note`) and the same Workers KV-backed note storage, but runs as a separate Worker with its own KV namespace.

## Live endpoint / deployment
- Worker: `learn-mcp-step-03`
- MCP URL: `https://learn-mcp-step-03.afaqulislam.workers.dev/mcp`
- Separate KV namespace (NOTES binding): `learn-mcp-step-03-notes` (`aaeebb973aea45a2a7d0d3b87a1c4e91`)

## Tools, resources, and prompts (what belongs where and why)
- **Tools (model-controlled):** `create_note`, `list_notes`, `get_note`, `delete_note`. The model decides when to call these during a task. `create_note` and `delete_note` are tools because they change state (KV writes/deletes). `list_notes` and `get_note` are tools because they are query-shaped lookups the model can choose while solving a request (and they remain a reliable fallback when clients do not expose resources/prompts).
- **Resource (application/user-controlled context):** each note is exposed as a read-only resource at `note://{id}` (resource template `note://{id}`), listed by `resources/list` and read by `resources/read`. Resources fit fixed-address note content the user/host can intentionally attach to context; reading does not mutate state.
- **Prompt (user-controlled template):** `summarize_notes` (optional `tag`). A prompt is a reusable message template a person picks (often from a menu). It returns instructions/messages for the model to follow (using `list_notes` and note resources / `get_note`), not a completed summary.

## Why prompts are less commonly used today, and how MCP skills differ
MCP prompts are still in the spec, but they are less commonly used in practice because client support/surfacing is inconsistent and a prompt only provides a starter template. MCP skills differ because a skill is reusable procedure/content the model can load when the task actually needs it (model-selected, loaded on demand), instead of relying on a user to pick a prompt. Skills also package richer procedural guidance and travel better across clients/workflows.

## Automated validation (actual)
- Typecheck: PASS (`npm run typecheck`)
- Tests: PASS (`npm test`, 2 test files, 6 tests)
- Deployment: PASS (`wrangler deploy` to `learn-mcp-step-03`)
- Deployed JSON-RPC verification: PASS (tools/resources/templates/read/prompts methods verified on deployed `/mcp`)

## Claude verification (actual)
- `create_note`, `list_notes`, `get_note`: PASS
- Created note ID: `e7975461-0613-4e19-bbdc-2b399ba78d5f`
- Exact note content: `Testing Step 03 MCP resources and prompts from Claude.`
- Claude UI did not expose resource listing/reading or prompt listing/execution.
- Screenshots: `claude.png`, `claude-02.png`

## ChatGPT verification (actual)
- `create_note`, `list_notes`, `get_note`: PASS
- Created note ID: `0dbb63a1-8395-4079-96ac-1511aa4bd8e0`
- Exact note content: `Testing Step 03 MCP tools and resources from ChatGPT.`
- ChatGPT UI did not expose resource listing/reading or prompt listing/execution.
- Screenshots: `chatgpt.png`, `chatgpt-02.png`

## MCP Inspector verification (fallback, actual)
Inspector was used as fallback because the chat clients did not expose resources/prompts in their UI.
- Resource template `note://{id}`: PASS
- Resources listing: PASS
- Resource reading: PASS (exact note content and metadata returned)
- `summarize_notes` prompt listing: PASS
- `summarize_notes` execution with `tag=verification`: PASS

## Notifications (actual / limitation)
- Automated test confirms `sendResourceListChanged()` is called after successful create/delete (`test/notifications.test.ts`).
- Actual two-curl `subscriptions/listen` demonstration returned JSON-RPC error `-32601 Method not found` (so this runtime/SDK path did not expose `subscriptions/listen`).
- Actual live notification delivery was **not** verified (and is not claimed). The code uses handler-scoped `server.sendResourceListChanged()` after create/delete.

## Reflection
- What I learned: Tools, resources, and prompts map to different control models (model, app/user, user), so the same notes data can be exposed in clearer ways without replacing working tools.
- What challenged me and how I handled it: The `subscriptions/listen` two-curl check returned `Method not found`, so I documented the limitation honestly and relied on automated notification-call tests plus deployed MCP/Inspector verification instead of claiming live delivery.
- What I will study next: I will study MCP skills (Step 10) to understand how model-loaded procedures compare with prompts in real client workflows.
