import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { mcp as mcpPlugin } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { organization } from "better-auth/plugins/organization";
import { D1Dialect } from "kysely-d1";
import { mcpResourceFor } from "./mcp-resource.ts";
import type { Identity } from "./server.ts";
import { resolveTenantContextWithAuth, identityFromTenantContext } from "./tenant-context.ts";

const CIMD_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// The CIMD plugin only falls back to its stored copy of a client's metadata when
// a refresh failure looks transient, and it recognises transience by an errno
// style `code`. Workers network errors carry none, so a flaky fetch used to
// surface to the user as invalid_client. Tagging the failure keeps sign-in alive
// from the cached document for up to metadataStaleIfError.
const CIMD_TRANSIENT_CODE = "ETIMEDOUT";

/** A refusal of the fetch itself (bad URL, cross-origin redirect), never retried. */
class CimdFetchPolicyError extends Error {}

function cimdTransportFailure(cause: unknown): Error & { code: string } {
	const detail = cause instanceof Error ? cause.message : String(cause);
	const err = new Error(`CIMD client metadata fetch failed (transient): ${detail}`, { cause }) as Error & {
		code: string;
	};
	err.code = CIMD_TRANSIENT_CODE;
	return err;
}

function parseCimdUrl(input: string | URL): URL | null {
	try {
		const url = input instanceof URL ? new URL(input.toString()) : new URL(input);
		if (url.protocol !== "https:" || !url.pathname || url.pathname === "/") return null;
		return url;
	} catch {
		return null;
	}
}

/**
 * A host-or-IP allow/deny rule for CIMD metadata URLs. Patterns are literal
 * hostnames (`"localhost"`), exact IPs (`"169.254.169.254"`), or single-star
 * wildcards for a hostname suffix (`"*.internal"`) or an IPv4 prefix
 * (`"10.*"`). A rule matches when its pattern matches the hostname OR (for
 * literal IP rules) the resolved IP. No pattern ever grants a private range:
 * private-IP blocking is decided by the caller.
 */
export type CimdRule = { pattern: string; reason: string };

/** A URL the allow/deny rules deliberately refuse (distinct from a broken URL). */
class CimdUrlPolicyError extends Error {}

type CimdDecision = "deny" | "allow" | "none";
interface CimdMatch {
	decision: Exclude<CimdDecision, "none">;
	pattern: string;
	reason: string;
}

function ipv4ToInt(host: string): number | null {
	const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!m) return null;
	const parts = m.slice(1).map(Number);
	if (parts.some((n) => n > 255)) return null;
	return (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0;
}

function inCidr(host: string, base: string, prefix: number): boolean {
	const h = ipv4ToInt(host);
	const b = ipv4ToInt(base);
	if (h === null || b === null) return false;
	const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
	return (h & mask) === (b & mask);
}

export function isPrivateOrLocalHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || host === "::") {
		return true;
	}
	const mapped = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
	const v4 = mapped ? mapped[1] : host;

	if (inCidr(v4, "10.0.0.0", 8) || inCidr(v4, "172.16.0.0", 12) || inCidr(v4, "192.168.0.0", 16)) return true;
	if (inCidr(v4, "127.0.0.0", 8) || inCidr(v4, "169.254.0.0", 16) || inCidr(v4, "100.64.0.0", 10)) return true;
	if (inCidr(v4, "0.0.0.0", 8) || inCidr(v4, "192.0.2.0", 24) || inCidr(v4, "198.51.100.0", 24)) return true;
	if (inCidr(v4, "203.0.113.0", 24) || inCidr(v4, "224.0.0.0", 4) || inCidr(v4, "240.0.0.0", 4)) return true;

	if (host.includes(":")) {
		if (host.startsWith("fc") || host.startsWith("fd")) return true;
		if (/^fe[89ab]/.test(host)) return true;
	}
	return false;
}

function matchesCimdPattern(pattern: string, hostname: string, resolvedIp: string): boolean {
	const host = hostname.toLowerCase();
	const pat = pattern.toLowerCase();
	if (!pat.includes("*")) {
		return host === pat || resolvedIp === pat;
	}
	if (pat.endsWith(".*")) {
		const prefix = pat.slice(0, -1);
		return host.startsWith(prefix) || resolvedIp.startsWith(prefix);
	}
	if (pat.startsWith("*.")) {
		const suffix = pat.slice(1);
		return host.endsWith(suffix);
	}
	return host === pat;
}

function matchCimdRules(rules: CimdRule[], hostname: string, resolvedIp: string): CimdMatch | null {
	for (const rule of rules) {
		if (matchesCimdPattern(rule.pattern, hostname, resolvedIp)) {
			return { decision: "deny", pattern: rule.pattern, reason: rule.reason };
		}
	}
	return null;
}

function resolvePinnedIp(hostname: string, lookup: (hostname: string) => string | null): string {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	const literal = ipv4ToInt(host) !== null || host.includes(":") ? host : null;
	const resolved = literal ?? lookup(host);
	if (!resolved) {
		throw new CimdFetchPolicyError(`CIMD client_id hostname did not resolve to an address: ${hostname}`);
	}
	return resolved;
}

function describeCimdRule(rule: CimdMatch): string {
	return `${rule.pattern} (${rule.reason})`;
}

function enforceCimdUrlPolicy(
	parsed: URL,
	policy: { denyRules: CimdRule[]; allowRules: CimdRule[]; lookup: (hostname: string) => string | null },
): { pinnedIp: string } {
	const resolvedIp = resolvePinnedIp(parsed.hostname, policy.lookup);
	const deny = matchCimdRules(policy.denyRules, parsed.hostname, resolvedIp);
	if (deny) {
		throw new CimdUrlPolicyError(`CIMD client_id is blocked by deny rule: ${describeCimdRule(deny)}`);
	}
	const allow = matchCimdRules(policy.allowRules, parsed.hostname, resolvedIp);
	if (!allow && isPrivateOrLocalHost(parsed.hostname)) {
		throw new CimdUrlPolicyError("CIMD client_id must not target a private or local address");
	}
	if (!allow && isPrivateOrLocalHost(resolvedIp)) {
		throw new CimdUrlPolicyError("CIMD client_id resolved to a private or local address");
	}
	return { pinnedIp: resolvedIp };
}

export interface CimdFetchOptions {
	fetchImpl?: typeof fetch;
	denyRules?: CimdRule[];
	allowRules?: CimdRule[];
	/** Test seam: resolve a hostname to an IP string; return null for NXDOMAIN. */
	lookup?: (hostname: string) => string | null;
}

export function createCimdWorkerFetch(options: CimdFetchOptions = {}): ClientMetadataResourceFetch {
	const fetchImpl = options.fetchImpl ?? fetch;
	const denyRules = options.denyRules ?? [];
	const allowRules = options.allowRules ?? [];
	const lookup = options.lookup ?? ((hostname: string) => (ipv4ToInt(hostname) !== null || hostname.includes(":") ? hostname : hostname));

	return (async (input: string | URL, init?: RequestInit): Promise<Response> => {
		const parsed = parseCimdUrl(input);
		if (!parsed) {
			throw new CimdFetchPolicyError("CIMD client_id must be a valid https URL with a path");
		}

		const { pinnedIp } = enforceCimdUrlPolicy(parsed, { denyRules, allowRules, lookup });
		const method = (init?.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "HEAD") {
			throw new CimdFetchPolicyError(`CIMD client metadata fetch refused method ${method}`);
		}

		let current = parsed;
		for (let redirects = 0; redirects < 5; redirects += 1) {
			const pinned = enforceCimdUrlPolicy(current, { denyRules, allowRules, lookup });
			const requestUrl = new URL(current.toString());
			let headers = new Headers(init?.headers);
			const hostIsIp = ipv4ToInt(current.hostname) !== null || current.hostname.includes(":");
			const pinnedIsIp = ipv4ToInt(pinned.pinnedIp) !== null || pinned.pinnedIp.includes(":");
			// Only pin when lookup resolved to a concrete IP. The default lookup
			// returns the hostname unchanged; rewriting in that case would set a
			// forbidden Host header in Workers and break real CIMD clients.
			if (!hostIsIp && pinnedIsIp && pinned.pinnedIp !== current.hostname) {
				requestUrl.hostname = pinned.pinnedIp;
				try {
					headers.set("Host", current.hostname);
				} catch {
					// Workers forbid setting Host; skip pinning header in that runtime.
				}
			}

			let response: Response;
			try {
				response = await fetchImpl(requestUrl.toString(), {
					...init,
					method,
					headers,
					redirect: "manual",
				});
			} catch (cause) {
				throw cimdTransportFailure(cause);
			}

			if (!CIMD_REDIRECT_STATUSES.has(response.status)) {
				return response;
			}

			const location = response.headers.get("location");
			if (!location) {
				throw new CimdFetchPolicyError("CIMD redirect response was missing a Location header");
			}
			const next = new URL(location, current);
			if (next.protocol !== "https:") {
				throw new CimdFetchPolicyError("CIMD redirect target must use https");
			}
			current = next;
		}

		throw new CimdFetchPolicyError("CIMD client metadata fetch exceeded redirect limit");
	}) as unknown as ClientMetadataResourceFetch;
}

export const cimdWorkerFetch = createCimdWorkerFetch();

export interface EnvWithDb {
	DB: D1Database;
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL: string;
}

/**
 * Derive the active-company claim at OAuth token issuance from the signed-in
 * user's D1 session and current membership. Never accepts an org ID from the
 * client or from a tool: the browser selects the company through Better Auth's
 * `/organization/set-active` endpoint, and we verify membership before stamping
 * the claim. Every MCP request still re-checks membership and role in D1.
 */
export async function activeOrgClaimForUser(db: D1Database | undefined, userId: string): Promise<string | null> {
	if (!db || !userId) return null;
	try {
		const session = await db
			.prepare(
				"SELECT activeOrganizationId FROM session WHERE userId = ? AND activeOrganizationId IS NOT NULL AND activeOrganizationId <> '' ORDER BY updatedAt DESC, createdAt DESC LIMIT 1",
			)
			.bind(userId)
			.first<{ activeOrganizationId: string | null }>();
		let orgId = session?.activeOrganizationId ?? null;
		if (!orgId) {
			// Only auto-select when the user belongs to exactly one real company.
			const rows = await db
				.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2")
				.bind(userId)
				.all<{ organizationId: string }>();
			const orgs = (rows.results ?? []).map((r) => String(r.organizationId)).filter(Boolean);
			orgId = orgs.length === 1 ? orgs[0] : null;
		}
		if (!orgId) return null;
		const membership = await db
			.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
			.bind(orgId, userId)
			.first<{ role: string | null }>();
		if (!membership?.role || membership.role === "none") return null;
		return orgId;
	} catch {
		// Fail closed: no org claim; the tenant module still verifies membership.
		return null;
	}
}

export function createAuth(env: EnvWithDb) {
	const baseURL = env.BETTER_AUTH_URL || "http://localhost:8787";
	const secret = env.BETTER_AUTH_SECRET;
	if (!secret || secret.length < 32) {
		throw new Error("BETTER_AUTH_SECRET is missing or too short (min 32 chars)");
	}

	return betterAuth({
		baseURL,
		secret,
		disabledPaths: ["/token"],
		database: {
			dialect: new D1Dialect({ database: env.DB }),
			type: "sqlite",
		},
		trustedOrigins: [baseURL, "https://claude.ai", "https://chatgpt.com"],
		emailAndPassword: { enabled: true },
		plugins: [
			jwt({ disableSettingJwtHeader: true }),
			mcpPlugin(
				{
					// These pages are served by src/index.ts. The old /sign-in value
					// redirected OAuth clients to a 404 and broke real MCP connects.
					loginPage: "/login",
					consentPage: "/consent",
					resource: mcpResourceFor(baseURL),
					// Binds a verified active-company claim into the OAuth access token so a
					// signed-in user who belongs to both Company A and Company B can pick
					// which company the MCP connection speaks for (never from tool input).
					customAccessTokenClaims: async ({ user }: { user?: { id?: string } | null }) => {
						const orgId = user?.id ? await activeOrgClaimForUser(env.DB, String(user.id)) : null;
						return orgId ? { activeOrganizationId: orgId } : {};
					},
				} as any,
			),
			organization({
				// Invitation acceptance must only succeed for the signed-in user whose
				// verified email matches the invitation email. The Better Auth
				// organization plugin enforces both checks when this flag is enabled.
				requireEmailVerificationOnInvitation: true,
			}),
			cimd({
				// @better-auth/cimd option name is fetchClientMetadataResource (not fetch).
				fetchClientMetadataResource: cimdWorkerFetch,
				metadataProfile: "mcp-2026-07-28",
				metadataStaleIfError: "24h",
			}),
		],
	});
}

export type Auth = ReturnType<typeof createAuth>;

export function getAuth(env: EnvWithDb): { auth: Auth; baseURL: string } {
	const baseURL = env.BETTER_AUTH_URL || "http://localhost:8787";
	// Create per request: env.DB is request-scoped in Workers.
	// Reusing an auth instance across requests can tie D1 work to a completed
	// request context and cause cross-request promise resolution errors.
	return { auth: createAuth(env), baseURL };
}

// Back-compat exports (older code in this step used them).
export function makeAuth(db: D1Database, baseURL: string, secret: string): Auth {
	return createAuth({ DB: db, BETTER_AUTH_URL: baseURL, BETTER_AUTH_SECRET: secret });
}

export async function ensurePersonalOrg(_env: unknown, _userId: string): Promise<string | null> {
	// Step 08 uses real organization membership; no implicit personal-org fallback.
	return null;
}

export async function resolveIdentity(auth: Auth, request: Request): Promise<Identity> {
	// Kept for compatibility with older tests/callers. Real requests must use
	// resolveTenantContext(), which also returns tier and requestId and rechecks DB state.
	const ctx = await resolveTenantContextWithAuth(auth, request, crypto.randomUUID());
	return identityFromTenantContext(ctx);
}
