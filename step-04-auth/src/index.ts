import { createMcpHandler } from "agents/mcp";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { mcp as mcpPlugin, requireMcpAuth } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { organization } from "better-auth/plugins/organization";
import { D1Dialect } from "kysely-d1";

// Step 04: Auth-enabled MCP server with Better Auth + D1 + Organization
// Company (org) is the tenant. User identity comes from the verified MCP token.
// Role is re-checked from the membership table on every request.

const SERVER_NAME = "learn-mcp-step-04";
const SERVER_VERSION = "0.0.1";

type Identity = { orgId: string; userId: string; role: "admin" | "member" | "owner" | "none" };

type Note = { id: string; title: string; content: string; tags: string[]; createdAt: string; updatedAt: string };
type NoteSummary = { id: string; title: string; tags: string[]; createdAt: string; updatedAt: string; preview: string; content: string };

function makeAuth(env: Env, baseURL: string) {
	return betterAuth({
		secret: env.BETTER_AUTH_SECRET,
		baseURL,
		database: {
			dialect: new D1Dialect({ database: env.AUTH_DB }),
			type: "sqlite",
		},
		// Allow MCP OAuth redirects from Claude/ChatGPT and local dev.
		trustedOrigins: [baseURL, "https://claude.ai", "https://chatgpt.com"],
		plugins: [
			organization({ creatorRole: "admin" }),
			jwt({ disableSettingJwtHeader: true }),
			mcpPlugin({ resource: `${baseURL}/mcp`, loginPage: "/login", consentPage: "/consent" }),
			cimd({
				// Worker-safe fetch for CIMD metadata documents. Better Auth validates URL shape/safety.
				// Use redirect:"manual" (Workers rejects redirect:"error" without a compat flag) and
				// explicitly block redirects to avoid SSRF-style hops.
				fetchClientMetadataResource: (async (input: RequestInfo | URL, init?: RequestInit) => {
					const response = await fetch(input, { ...init, redirect: "manual" });
					if (response.status >= 300 && response.status < 400) {
						throw new Error("Redirects are not allowed for CIMD metadata fetch");
					}
					return response;
				}) as ClientMetadataResourceFetch,
			}),
		],
		emailAndPassword: { enabled: true },
	});
}

function preview(content: string): string {
	return content.length > 120 ? content.slice(0, 120) + "..." : content;
}

async function readUserNote(env: Env, orgId: string, userId: string, noteId: string): Promise<Note | null> {
	const key = `org:${orgId}:user:${userId}:note:${noteId}`;
	const note = await env.NOTES.get<Note>(key, "json");
	if (!note || typeof note !== "object") return null;
	if (typeof note.id !== "string" || typeof note.title !== "string" || typeof note.content !== "string" || !Array.isArray(note.tags) || typeof note.createdAt !== "string" || typeof note.updatedAt !== "string") return null;
	return note;
}
async function writeUserNote(env: Env, orgId: string, userId: string, note: Note): Promise<void> {
	await env.NOTES.put(`org:${orgId}:user:${userId}:note:${note.id}`, JSON.stringify(note));
}
async function deleteUserNote(env: Env, orgId: string, userId: string, noteId: string): Promise<void> {
	await env.NOTES.delete(`org:${orgId}:user:${userId}:note:${noteId}`);
}
async function listUserNotes(env: Env, orgId: string, userId: string): Promise<NoteSummary[]> {
	const notes: Note[] = [];
	const prefix = `org:${orgId}:user:${userId}:note:`;
	const listed = await env.NOTES.list({ prefix });
	for (const k of listed.keys) {
		const noteId = k.name.slice(prefix.length);
		const note = await readUserNote(env, orgId, userId, noteId);
		if (note) notes.push(note);
	}
	notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return notes.map((n) => ({ id: n.id, title: n.title, tags: n.tags, createdAt: n.createdAt, updatedAt: n.updatedAt, preview: preview(n.content), content: n.content }));
}

function getTenantIdentity(env: Env, request: Request): Promise<Identity> {
	// Identity is resolved per request from the verified token claims.
	// Role is re-checked from the membership table on every request.
	// This function is filled in by the request handler via a closure; see createServer.
	return Promise.resolve({ orgId: "unknown", userId: "unknown", role: "none" });
}

export function createServer(env: Env, getIdentity: () => Promise<Identity>): McpServer {
	const server = new McpServer(
		{ name: SERVER_NAME, version: SERVER_VERSION },
		{ capabilities: { resources: { listChanged: true } } },
	);
	// Use untyped handle to avoid SDK generic friction in this step.
	const s: any = server;

	s.registerTool("list_notes", {
		title: "List notes",
		description: "List notes for the signed-in user in their company. Optionally filter by tag. Never returns another user's notes.",
		inputSchema: z.object({
			tag: z.string().trim().min(1).max(32).regex(/^[a-z0-9][a-z0-9-_]{0,31}$/, "Tag must be lowercase letters, numbers, dash or underscore").optional().describe("Optional tag filter"),
			limit: z.number().int().min(1).max(50).default(20).describe("Maximum notes to return (1-50)"),
		}),
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	}, async ({ tag, limit }: { tag?: string; limit: number }) => {
		const { orgId, userId } = await getIdentity();
		const notes = await listUserNotes(env, orgId, userId);
		const nt = tag?.trim().toLowerCase();
		const filtered = nt ? notes.filter((n) => n.tags.includes(nt)) : notes;
		const limited = filtered.slice(0, limit);
		let text = filtered.length === 0 ? "No notes found. Use create_note to add a note." : `Found ${filtered.length} note(s).`;
		if (nt) text += ` Filtered by tag \"${nt}\".`;
		if (limited.length > 0) text += "\n" + limited.map((n) => `- ${n.title} (id: ${n.id}) | tags: ${n.tags.join(", ") || "(none)"} | created: ${n.createdAt}`).join("\n");
		return { content: [{ type: "text" as const, text }], structuredContent: { ok: true, count: limited.length, totalMatched: filtered.length, filter: { tag: nt ?? null, limit }, notes: limited } };
	});

	s.registerTool("get_note", {
		title: "Get note",
		description: "Read one note by id for the signed-in user in their company.",
		inputSchema: z.object({ id: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]{1,64}$/, "Note ID must be letters, numbers, dash or underscore") }),
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	}, async ({ id }: { id: string }) => {
		const { orgId, userId } = await getIdentity();
		const note = await readUserNote(env, orgId, userId, id.trim());
		if (!note) return { content: [{ type: "text" as const, text: `Note not found: \"${id}\". It may not exist or may belong to another user/company.` }], isError: true, structuredContent: { ok: false, error: "not_found", id } };
		return { content: [{ type: "text" as const, text: `Title: ${note.title}\nID: ${note.id}\nTags: ${note.tags.join(", ") || "(none)"}\nCreated: ${note.createdAt}\nUpdated: ${note.updatedAt}\n\n${note.content}` }], structuredContent: { ok: true, note } };
	});

	s.registerTool("create_note", {
		title: "Create note",
		description: "Create a note for the signed-in user in their company.",
		inputSchema: z.object({
			title: z.string().trim().min(1).max(120).describe("Note title (1-120 chars)"),
			content: z.string().trim().min(1).max(4000).describe("Note content (1-4000 chars)"),
			tags: z.array(z.string().trim().min(1).max(32).regex(/^[a-z0-9][a-z0-9-_]{0,31}$/, "Tag must be lowercase letters, numbers, dash or underscore")).max(10).optional().describe("Optional tags"),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	}, async ({ title, content, tags }: { title: string; content: string; tags?: string[] }) => {
		const { orgId, userId } = await getIdentity();
		if (!title?.trim()) return { content: [{ type: "text" as const, text: "Title cannot be empty." }], isError: true };
		if (!content?.trim()) return { content: [{ type: "text" as const, text: "Content cannot be empty." }], isError: true };
		const cleanTags = (tags ?? []).map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0 && /^[a-z0-9][a-z0-9-_]{0,31}$/.test(t));
		const now = new Date().toISOString();
		const note: Note = { id: crypto.randomUUID(), title: title.trim(), content: content.trim(), tags: cleanTags, createdAt: now, updatedAt: now };
		await writeUserNote(env, orgId, userId, note);
		// listChanged notification is best-effort; the handler/client may support it.
		try { await (server as any).sendResourceListChanged?.(); } catch { /* ignore */ }
		return { content: [{ type: "text" as const, text: `Created note \"${note.title}\" (${note.id}).` }], structuredContent: { ok: true, note, resourceUri: `note://${note.id}` } };
	});

	s.registerTool("delete_note", {
		title: "Delete note",
		description: "Delete a note owned by the signed-in user in their company. Destructive but idempotent for missing-owned-note checks are explicit.",
		inputSchema: z.object({ id: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]{1,64}$/, "Note ID must be letters, numbers, dash or underscore") }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
	}, async ({ id }: { id: string }) => {
		const { orgId, userId } = await getIdentity();
		const note = await readUserNote(env, orgId, userId, id.trim());
		if (!note) return { content: [{ type: "text" as const, text: `Note not found: \"${id}\". Nothing was deleted.` }], isError: true, structuredContent: { ok: false, error: "not_found", id } };
		await deleteUserNote(env, orgId, userId, id.trim());
		try { await (server as any).sendResourceListChanged?.(); } catch { /* ignore */ }
		const deletedSummary = { id: note.id, title: note.title, tags: note.tags, createdAt: note.createdAt, updatedAt: note.updatedAt, preview: preview(note.content) };
		return { content: [{ type: "text" as const, text: `Deleted note \"${note.title}\" (${note.id}).` }], structuredContent: { ok: true, deletedId: note.id, deletedNote: deletedSummary } };
	});

	s.registerTool("list_company_members", {
		title: "List company members",
		description: "Admin-only. Lists members of the current company. Members receive a 403-style error.",
		inputSchema: z.object({}),
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	}, async () => {
		const { orgId, userId, role } = await getIdentity();
		// Role is checked on every call (not only hidden from list). This is the authorization decision.
		if (role !== "admin" && role !== "owner") {
			return {
				content: [{ type: "text" as const, text: "Forbidden: only company admins can list company members." }],
				isError: true,
				structuredContent: { ok: false, error: "forbidden", message: "Only admins can list company members.", orgId, userId, role },
			};
		}
		// Minimal real lookup from D1 membership table created by Better Auth organization plugin.
		let members: Array<{ id: string; userId: string; role: string; createdAt: string }> = [];
		try {
			const rows = await env.AUTH_DB.prepare(
				"SELECT id, userId, role, createdAt FROM member WHERE organizationId = ? ORDER BY createdAt ASC",
			).bind(orgId).all<{ id: string; userId: string; role: string; createdAt: string }>();
			members = rows.results ?? [];
		} catch {
			// If the table name differs in the generated schema, return a clear error.
			return {
				content: [{ type: "text" as const, text: "Could not read company members from the auth database. Make sure Better Auth migrations were applied." }],
				isError: true,
				structuredContent: { ok: false, error: "db_error", orgId },
			};
		}
		return {
			content: [{ type: "text" as const, text: `Found ${members.length} member(s) in company ${orgId}.` }],
			structuredContent: { ok: true, orgId, count: members.length, members },
		};
	});

	// note resource template - scoped to current user/company
	const noteTemplate = new ResourceTemplate("note://{id}", {
		list: async () => {
			const { orgId, userId } = await getIdentity();
			const notes = await listUserNotes(env, orgId, userId);
			return {
				resources: notes.map((n) => ({
					uri: `note://${n.id}`,
					name: n.title,
					title: n.title,
					description: `Note (${n.id})${n.tags.length ? ` [${n.tags.join(", ")}]` : ""}`,
					mimeType: "text/plain",
				})),
			};
		},
	});

	s.registerResource("note", noteTemplate, {
		title: "Stockroom note",
		description: "Read-only note content for the signed-in user in their company.",
		mimeType: "text/plain",
	}, async (uri: URL) => {
		const { orgId, userId } = await getIdentity();
		const noteId = uri.hostname || uri.pathname.replace(/^\//, "");
		const note = await readUserNote(env, orgId, userId, noteId);
		if (!note) {
			throw new Error(`Resource not found: ${uri.toString()}. Use resources/list to see available notes.`);
		}
		const text = [
			`Note: ${note.title}`,
			`ID: ${note.id}`,
			`Tags: ${note.tags.join(", ") || "(none)"}`,
			`Created: ${note.createdAt}`,
			`Updated: ${note.updatedAt}`,
			"",
			"Content:",
			note.content,
		].join("\n");
		return { contents: [{ uri: uri.toString(), mimeType: "text/plain", text }] };
	});

	// summarize_notes prompt
	s.registerPrompt("summarize_notes", {
		title: "Summarize notes",
		description: "Create a manager summary prompt for the signed-in user's notes.",
		argsSchema: { tag: z.string().trim().min(1).max(32).regex(/^[a-z0-9][a-z0-9-_]{0,31}$/, "Tag must be lowercase letters, numbers, dash or underscore").optional().describe("Optional tag scope") },
	}, async ({ tag }: { tag?: string }) => {
		const nt = tag?.trim().toLowerCase();
		const scopeLine = nt ? `Scope: only notes tagged \"${nt}\".` : "Scope: all available notes.";
		const tagInstruction = nt ? `Use list_notes with tag \"${nt}\" to find matching notes.` : "Use list_notes to find available notes.";
		const text = [
			"Summarize Stockroom account notes for a manager.",
			scopeLine,
			"",
			"How to prepare:",
			`1. ${tagInstruction}`,
			"2. Read each note via note://{id} or get_note.",
			"3. Group related notes by account/topic.",
			"4. Call out follow-ups, deadlines, and owners/dates.",
			"5. Keep result concise and factual. Do not invent details.",
			"",
			"Return:",
			"- A short overall summary",
			"- Key follow-ups/actions",
			"- Any risks or missing information",
		].join("\n");
		return {
			title: nt ? `Summarize notes tagged ${nt}` : "Summarize notes",
			description: nt ? `User template for summarizing notes tagged \"${nt}\".` : "User template for summarizing available Stockroom notes.",
			messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
		};
	});

	return server;
}

async function ensurePersonalOrg(env: Env, userId: string): Promise<string | null> {
	// First sign-in: create a personal company so every user belongs to a company.
	// This runs only when the user has no membership yet.
	const now = new Date().toISOString();
	const orgId = crypto.randomUUID();
	const slug = `personal-${userId.slice(0, 8)}-${orgId.slice(0, 8)}`.toLowerCase();
	const name = "Personal Company";
	const memberId = crypto.randomUUID();
	try {
		// Double-check to avoid duplicates on concurrent first requests.
		const existing = await env.AUTH_DB.prepare(
			"SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
		).bind(userId).first<{ organizationId: string }>();
		if (existing?.organizationId) return existing.organizationId;

		await env.AUTH_DB.prepare(
			"INSERT INTO organization (id, name, slug, logo, createdAt, metadata) VALUES (?, ?, ?, ?, ?, ?)",
		).bind(orgId, name, slug, null, now, null).run();
		await env.AUTH_DB.prepare(
			"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
		).bind(memberId, orgId, userId, "admin", now).run();
		return orgId;
	} catch {
		// If slug/id collided or another request created it, read it back.
		try {
			const row = await env.AUTH_DB.prepare(
				"SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
			).bind(userId).first<{ organizationId: string }>();
			return row?.organizationId ?? null;
		} catch {
			return null;
		}
	}
}

async function resolveIdentity(env: Env, _baseURL: string, claims: Record<string, unknown>): Promise<Identity> {
	const userId = String(claims.sub ?? "");
	if (!userId) return { orgId: "unknown", userId: "unknown", role: "none" };

	// Company comes from the verified token when present (selected at connect). Never from tool args.
	const tokenOrgId = (claims.org_id ?? claims.organization_id ?? claims.activeOrganizationId ?? claims.active_organization_id) as string | undefined;

	let orgId = typeof tokenOrgId === "string" && tokenOrgId ? tokenOrgId : "";

	// If token has no org, fall back to the user's first membership (deterministic).
	if (!orgId) {
		try {
			const row = await env.AUTH_DB.prepare(
				"SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
			).bind(userId).first<{ organizationId: string; role: string }>();
			if (row?.organizationId) orgId = row.organizationId;
		} catch {
			// ignore
		}
	}

	// First sign-in / no company yet: create a personal company (admin).
	if (!orgId) {
		orgId = (await ensurePersonalOrg(env, userId)) ?? "";
	}
	if (!orgId) return { orgId: "unknown", userId, role: "none" };

	// Role is looked up in the membership table on EVERY request (no stale token role).
	try {
		const row = await env.AUTH_DB.prepare(
			"SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
		).bind(orgId, userId).first<{ role: string }>();
		const role = (row?.role as Identity["role"]) ?? "none";
		return { orgId, userId, role };
	} catch {
		return { orgId, userId, role: "none" };
	}
}

function html(title: string, body: string, extraHeaders?: HeadersInit): Response {
	return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.5}label{display:block;margin-top:12px}input{width:100%;padding:8px;margin-top:4px;box-sizing:border-box}button{margin-top:16px;padding:10px 16px;margin-right:8px}code{background:#f4f4f4;padding:2px 4px}.err{color:#b00020;margin-top:12px}.muted{color:#555;font-size:14px}</style></head><body>${body}</body></html>`, {
		headers: { "content-type": "text/html; charset=utf-8", ...(extraHeaders as Record<string, string> | undefined) },
	});
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c));
}

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Authorization, mcp-protocol-version, mcp-session-id, Last-Event-ID",
	"Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
	"Access-Control-Max-Age": "86400",
};

function withCors(response: Response): Response {
	const headers = new Headers(response.headers);
	for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const baseURL = env.BETTER_AUTH_URL || `${url.protocol}//${url.host}`;

		// CORS preflight for browser-based MCP clients (Claude/ChatGPT connectors).
		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: CORS_HEADERS });
		}

		try {
			const auth = makeAuth(env, baseURL);

			// Better Auth routes (OAuth/OIDC/MCP discovery, sign-in, token, etc.)
			if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
				// Some clients probe root well-known paths; Better Auth serves OAuth/OIDC metadata under /api/auth.
				if (url.pathname === "/.well-known/oauth-authorization-server") {
					const proxied = new URL(request.url);
					proxied.pathname = "/api/auth/.well-known/oauth-authorization-server";
					const resp = await auth.handler(new Request(proxied.toString(), request));
					if (resp.status !== 404) return withCors(resp);
				}
				if (url.pathname === "/.well-known/openid-configuration") {
					const proxied = new URL(request.url);
					proxied.pathname = "/api/auth/.well-known/openid-configuration";
					const resp = await auth.handler(new Request(proxied.toString(), request));
					if (resp.status !== 404) return withCors(resp);
				}
				return withCors(await auth.handler(request));
			}
			// Minimal login/consent pages for the MCP OAuth flow.
			// Better Auth redirects here with signed OAuth query params; we must preserve them.
			if (url.pathname === "/login") {
				const q = escapeHtml(url.search.slice(1));
				const body = `
<h1>Sign in to Stockroom Notes</h1>
<p class="muted">Sign in to continue the MCP authorization. The signed request is preserved automatically.</p>
<div id="msg" class="err" style="display:none"></div>
<label>Email <input id="email" type="email" autocomplete="email" /></label>
<label>Password <input id="password" type="password" autocomplete="current-password" /></label>
<label id="nameWrap" style="display:none">Name (for sign up) <input id="name" type="text" autocomplete="name" /></label>
<button id="signin" type="button">Sign in</button>
<button id="toggle" type="button">Create account</button>
<script>
const q = ${JSON.stringify(url.search.slice(1))};
const msg = (t) => { const el=document.getElementById('msg'); el.style.display='block'; el.textContent=t; };
let signup = false;
document.getElementById('toggle').onclick = () => {
  signup = !signup;
  document.getElementById('nameWrap').style.display = signup ? 'block' : 'none';
  document.getElementById('signin').textContent = signup ? 'Create account & sign in' : 'Sign in';
  document.getElementById('toggle').textContent = signup ? 'I already have an account' : 'Create account';
};
document.getElementById('signin').onclick = async () => {
  msg('');
  const email = document.getElementById('email').value.trim();
  const password = document.getElementById('password').value;
  const name = document.getElementById('name').value.trim() || email.split('@')[0] || 'User';
  if (!email || !password) return msg('Email and password are required.');
  try {
    if (signup) {
      const r = await fetch('/api/auth/sign-up/email', { method:'POST', headers:{'content-type':'application/json'}, credentials:'include', body: JSON.stringify({email,password,name}) });
      const j = await r.json().catch(()=> ({}));
      if (!r.ok) return msg(j.message || j.error_description || ('Sign up failed ('+r.status+')'));
    } else {
      const r = await fetch('/api/auth/sign-in/email', { method:'POST', headers:{'content-type':'application/json'}, credentials:'include', body: JSON.stringify({email,password}) });
      const j = await r.json().catch(()=> ({}));
      if (!r.ok) return msg(j.message || j.error_description || ('Sign in failed ('+r.status+')'));
    }
    // Continue OAuth flow with the original signed query.
    window.location.href = '/api/auth/oauth2/authorize' + (q ? ('?' + q) : '');
  } catch (e) { msg(String(e && e.message || e)); }
};
</script>`;
				return withCors(html("Sign in", body));
			}
			if (url.pathname === "/consent") {
				const body = `
<h1>Authorize MCP client</h1>
<p>The MCP client is requesting access to your Stockroom notes (scoped to your company/account).</p>
<div id="msg" class="err" style="display:none"></div>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>
<script>
const q = ${JSON.stringify(url.search.slice(1))};
const msg = (t) => { const el=document.getElementById('msg'); el.style.display='block'; el.textContent=t; };
async function submit(accept){
  msg('');
  try {
    const r = await fetch('/api/auth/oauth2/consent', {
      method:'POST',
      headers:{'content-type':'application/json'},
      credentials:'include',
      body: JSON.stringify({ accept, oauth_query: q || undefined })
    });
    const j = await r.json().catch(()=>null);
    if (j && j.redirect && j.url) { window.location.href = j.url; return; }
    if (j && j.uri) { window.location.href = j.uri; return; }
    if (!r.ok) { msg((j && (j.message || j.error_description)) || ('Consent failed ('+r.status+')')); return; }
    // fallback: try continuing authorize
    window.location.href = '/api/auth/oauth2/authorize' + (q ? ('?' + q) : '');
  } catch(e){ msg(String(e && e.message || e)); }
}
document.getElementById('allow').onclick = () => submit(true);
document.getElementById('deny').onclick = () => submit(false);
</script>`;
				return withCors(html("Consent", body));
			}

			// Protected MCP endpoint - requires a valid OAuth access token.
			if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
				// requireMcpAuth verifies the token and returns 401 + WWW-Authenticate with resource metadata when missing/invalid.
				const protectedHandler = requireMcpAuth(auth as any, async (req: Request, claims: any) => {
					const identity = await resolveIdentity(env, baseURL, (claims ?? {}) as Record<string, unknown>);
					const handler = createMcpHandler(() => createServer(env, async () => identity), { route: "/mcp" });
					return handler(req, env, ctx);
				}, { resource: `${baseURL}/mcp` });
				return withCors(await protectedHandler(request));
			}

			return withCors(new Response("Not Found. Use /mcp (MCP, OAuth protected) or /api/auth/* (auth).", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }));
		} catch (err) {
			const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
			console.error("step-04-auth error", message);
			return withCors(new Response(JSON.stringify({ ok: false, error: message }), { status: 500, headers: { "content-type": "application/json; charset=utf-8" } }));
		}
	},
};
