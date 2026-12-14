import { createMcpHandler } from "agents/mcp";
import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, resolveIdentity } from "./auth.ts";
import { createServer, type Identity } from "./server.ts";

export { createServer, type Identity };

function html(title: string, body: string, extraHeaders?: HeadersInit): Response {
	return new Response(
		`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.5}label{display:block;margin-top:12px}input{width:100%;padding:8px;margin-top:4px;box-sizing:border-box}button{margin-top:16px;padding:10px 16px;margin-right:8px}code{background:#f4f4f4;padding:2px 4px}.err{color:#b00020;margin-top:12px}.muted{color:#555;font-size:14px}</style></head><body>${body}</body></html>`,
		{ headers: { "content-type": "text/html; charset=utf-8", ...(extraHeaders as Record<string, string> | undefined) } },
	);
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

		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: CORS_HEADERS });
		}

		try {
			const auth = getAuth(env, baseURL);

			if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
				const resp = await (async () => {
					if (url.pathname === "/.well-known/oauth-authorization-server") {
						const proxied = new URL(request.url);
						proxied.pathname = "/api/auth/.well-known/oauth-authorization-server";
						const r = await auth.handler(new Request(proxied.toString(), request));
						if (r.status !== 404) return r;
					}
					if (url.pathname === "/.well-known/openid-configuration") {
						const proxied = new URL(request.url);
						proxied.pathname = "/api/auth/.well-known/openid-configuration";
						const r = await auth.handler(new Request(proxied.toString(), request));
						if (r.status !== 404) return r;
					}
					// Only forward real auth API paths and the MCP protected-resource
					// metadata paths. Unknown /.well-known/* suffixes (e.g. a client
					// mistakenly appending the issuer path to a discovery URL) must not be
					// handed to auth.handler, which can throw/cross-request-fail on them.
					const isAuthApi = url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/");
					const isProtectedResource =
						url.pathname === "/.well-known/oauth-protected-resource" ||
						url.pathname.startsWith("/.well-known/oauth-protected-resource/");
					if (!isAuthApi && !isProtectedResource) {
						return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
					}
					return auth.handler(request);
				})();

				// The OAuth authorize endpoint can answer with JSON {redirect,url} instead
				// of an HTTP redirect. A browser navigation (ChatGPT/Claude login handoff)
				// would then render JSON and strand the flow, so turn that into a real 302.
				if (
					request.method === "GET" &&
					url.pathname === "/api/auth/oauth2/authorize" &&
					resp.status === 200 &&
					(resp.headers.get("content-type") || "").includes("application/json")
				) {
					const body = (await resp.clone().json().catch(() => null)) as { redirect?: boolean; url?: string; uri?: string } | null;
					const location = body && (body.url || body.uri);
					if (location) {
						const target = new URL(location, baseURL);
						const allowed = target.origin === url.origin || target.protocol === "https:";
						if (allowed) {
							const headers = new Headers(resp.headers);
							headers.set("location", target.toString());
							headers.delete("content-type");
							return withCors(new Response(null, { status: 302, headers }));
						}
					}
				}

				return withCors(resp);
			}
			if (url.pathname === "/login") {
				const body = `
<h1>Sign in to Stockroom Sales</h1>
<p class="muted">Sign in to continue MCP authorization. Your signed request is preserved automatically.</p>
<div id="msg" class="err" style="display:none"></div>
<label>Email <input id="email" type="email" autocomplete="email" /></label>
<label>Password <input id="password" type="password" autocomplete="current-password" /></label>
<label id="nameWrap" style="display:none">Name (for sign up) <input id="name" type="text" autocomplete="name" /></label>
<button id="signin" type="button">Sign in</button>
<button id="toggle" type="button">Create account</button>
<script>
const q = ${JSON.stringify(url.search.slice(1))};
const msg = (t) => { const el=document.getElementById('msg'); el.style.display='block'; el.textContent=t; };
async function continueAuthorize() {
  const dest = '/api/auth/oauth2/authorize' + (q ? ('?' + q) : '');
  const r = await fetch(dest, { credentials:'include', redirect:'manual' });
  if (r.type === 'opaqueredirect') { window.location.href = dest; return; }
  if (r.status >= 300 && r.status < 400) {
    const loc = r.headers.get('location');
    if (loc) { window.location.href = new URL(loc, window.location.origin).toString(); return; }
  }
  const j = await r.json().catch(() => null);
  const url = j && (j.url || j.uri);
  if (url) { window.location.href = new URL(url, window.location.origin).toString(); return; }
  if (!r.ok) throw new Error((j && (j.message || j.error_description)) || ('Authorization failed (' + r.status + ')'));
  window.location.href = dest;
}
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
    await continueAuthorize();
  } catch (e) { msg(String(e && e.message || e)); }
};
</script>`;
				return withCors(html("Sign in", body));
			}

			if (url.pathname === "/consent") {
				const body = `
<h1>Authorize MCP client</h1>
<p>The MCP client is requesting access to your Stockroom sales data (scoped to your company). It can read orders and summaries and create new orders for your company.</p>
<div id="msg" class="err" style="display:none"></div>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>
<script>
const q = ${JSON.stringify(url.search.slice(1))};
const msg = (t) => { const el=document.getElementById('msg'); el.style.display='block'; el.textContent=t; };
function goTo(value) {
  const target = typeof value === 'string' ? value : (value && (value.url || value.uri));
  if (!target) return false;
  window.location.href = new URL(target, window.location.origin).toString();
  return true;
}
async function continueAuthorize() {
  const dest = '/api/auth/oauth2/authorize' + (q ? ('?' + q) : '');
  const r = await fetch(dest, { credentials:'include', redirect:'manual' });
  if (r.type === 'opaqueredirect') { window.location.href = dest; return true; }
  if (r.status >= 300 && r.status < 400) return goTo(r.headers.get('location'));
  const j = await r.json().catch(() => null);
  if (goTo(j)) return true;
  if (!r.ok) throw new Error((j && (j.message || j.error_description)) || ('Authorization failed (' + r.status + ')'));
  window.location.href = dest;
  return true;
}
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
    if (goTo(j)) return;
    if (!r.ok) { msg((j && (j.message || j.error_description)) || ('Consent failed ('+r.status+')')); return; }
    await continueAuthorize();
  } catch(e){ msg(String(e && e.message || e)); }
}
document.getElementById('allow').onclick = () => submit(true);
document.getElementById('deny').onclick = () => submit(false);
</script>`;
				return withCors(html("Consent", body));
			}

			if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
				const protectedHandler = requireMcpAuth(
					auth as any,
					async (req: Request, claims: any) => {
						const identity = await resolveIdentity(env, baseURL, (claims ?? {}) as Record<string, unknown>);
						const handler = createMcpHandler(
							() => createServer({ connectionString: env.HYPERDRIVE.connectionString }, async () => identity),
							{ route: "/mcp" },
						);
						return handler(req, env, ctx);
					},
					{ resource: `${baseURL}/mcp` },
				);
				return withCors(await protectedHandler(request));
			}

			return withCors(
				new Response("Not Found. Use /mcp (MCP, OAuth protected) or /api/auth/* (auth).", {
					status: 404,
					headers: { "content-type": "text/plain; charset=utf-8" },
				}),
			);
		} catch (err) {
			const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
			console.error("step-06-neon-production error", message);
			return withCors(
				new Response(JSON.stringify({ ok: false, error: message }), {
					status: 500,
					headers: { "content-type": "application/json; charset=utf-8" },
				}),
			);
		}
	},
};
