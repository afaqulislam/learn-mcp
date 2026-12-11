https://learn-mcp-step-02.afaqulislam.workers.dev/mcp

# Step 02 Notes

## What this is
Step 02 (Stockroom notes toolset) deployed as a separate Cloudflare Worker MCP server with a stateless Streamable HTTP `/mcp` endpoint. Notes are stored in Workers KV (binding `NOTES`) so data survives across separate requests and Worker instances.

## Live endpoint
- MCP URL: `https://learn-mcp-step-02.afaqulislam.workers.dev/mcp`
- Worker URL: `https://learn-mcp-step-02.afaqulislam.workers.dev`
- Worker name: `learn-mcp-step-02`
- KV namespace (NOTES binding): `learn-mcp-step-02-notes` (`8928e7df44ab4a25a364779d85d3e220`)

## Tools (4)
- `list_notes` (read-only): list note summaries with optional `tag` filter and `limit` (1-50). Returns structured summaries (no full content dump).
- `get_note` (read-only): fetch one note by `id` with full content; returns clear `note_not_found` error suggesting `list_notes`.
- `create_note` (non-destructive write): create a note with tight schema (`title`, `content`, optional `tags[]`), returns created note + generated ID.
- `delete_note` (destructive): delete a note by `id`; marked `destructiveHint: true`; returns recoverable not-found error if missing.

All tools return structured content plus a short human-readable text summary.

## Setup / commands run (actual)
From `step-02-tool-design/`:
- `npm install` (PASS)
- `npm run typecheck` (PASS; runs `wrangler types && tsc --noEmit`)
- `npm test` (PASS; Vitest + `@cloudflare/vitest-plugin`, 1 file, 5 tests passed)
- `npx wrangler kv namespace create "learn-mcp-step-02-notes"` (created namespace/binding ID used in `wrangler.jsonc`)
- `npm run deploy` (PASS; deployed to Cloudflare Workers)

Note: local test initially failed because `compatibility_date` was set to a future UTC date (`2026-12-12`) for local miniflare; changed to `2026-12-11` (today UTC) and tests passed.

## Verification evidence (actual)
### MCP Inspector CLI (deployed `/mcp`)
Command used:
- `npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-02.afaqulislam.workers.dev/mcp --transport http --method tools/list`

Observed: 4 tools listed (`list_notes`, `get_note`, `create_note`, `delete_note`) with descriptions, input schemas, and annotations (`readOnlyHint`/`destructiveHint` set as required).

### Automated deployed MCP tool calls (separate HTTP requests)
A Node script against the deployed `/mcp` endpoint confirmed:
- `create_note` created a note (returned generated ID + structured note)
- `list_notes` returned the created note summary
- `get_note` returned full note content
- `get_note` missing ID returned `isError: true` with `note_not_found` and guidance to call `list_notes`
- invalid `create_note` input (`title: ""`) returned an input validation error (not a crash)
- `delete_note` deleted the note, then `get_note` on same ID returned recoverable not-found error
- persistence check: created a second note and fetched it in a later separate request (found), then deleted it (cleanup)

### Bug fix verification (Claude-reported case, deployed)
Reproduced/fixed the reported case on the deployed endpoint (separate requests):
- Created `MCP Verification` / `Testing Step 02 Notes Management server.` (no tags)
- `get_note` returned the full note in **structuredContent.note.content** and also included the exact content in the human-readable text block (`Content:` line)
- `list_notes` returned the note summary with `preview`, `tags` (`[]`), `createdAt`, and `updatedAt` in structured output, and the text block included preview/tags/timestamps for the item
- Cleanup delete performed after verification

Root cause: `get_note`/`list_notes` returned the data in `structuredContent` but the human-readable MCP `content` text was only a short header/summary sentence (missing full note content and missing list-item preview/tags/timestamps). Fix: format full note details into `get_note`/`create_note` text and include per-note summary lines (preview/tags/timestamps) in `list_notes`/`delete_note` text while keeping structured output unchanged.

### Step 01 still working
- `https://learn-mcp-step-01.afaqulislam.workers.dev/mcp` tools/list responded (HTTP 200, returned `greet` and `get_time`).
- `greet(name="Stockroom")` tool call returned the expected greeting (HTTP 200).

### Claude / ChatGPT verification
- Claude: PASS (manual UI verification completed by user after fix; screenshot: `claude.png`)
- ChatGPT: PASS (manual UI verification completed by user after fix; screenshot: `chatgpt.png`)
- Screenshot files in this folder: `claude.png`, `chatgpt.png`

## Files added for the bad-vs-good comparison
- `src/bad-tool-design.example.ts` (intentionally bad/vague tool design)
- `TOOL-DESIGN-COMPARISON.md` (why the good design is easier for the model to call correctly)

## Reflection
- What I learned: Tool quality is mostly interface design for the model (names, descriptions, tight schemas, annotations, and structured/recoverable errors), not just backend logic.
- What was hard / how I got past it: The `agents` SDK's `createMcpHandler` typing/shape differed from my first assumption; I inspected the installed types and switched to a stateless per-request handler that closes over `env` so KV works safely.
- What I will learn next on my own: How to make tool discovery/calling even more reliable in real clients (naming/description wording tests) and how to add pagination/search patterns before moving to Postgres-backed storage.
