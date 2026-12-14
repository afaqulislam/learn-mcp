import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { mcp as mcpPlugin } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { organization } from "better-auth/plugins/organization";
import { D1Dialect } from "kysely-d1";
import type { Identity } from "./server.ts";

const CIMD_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// The CIMD plugin only falls back to its stored copy of a client's metadata when
// a refresh failure looks transient, and it recognises transience by an errno
// style `code`. Workers network errors carry none, so a flaky fetch used to
// surface to the user as invalid_client. Tagging the failure keeps sign-in alive
// from the cached document for up to metadataStaleIfError.
const CIMD_TRANSIENT_CODE = "ETIMEDOUT";

/** A refusal of the fetch itself (bad URL, cross-origin redirect), never retried. */
class CimdFetchPolicyError extends Error {}

function cimdTransportFailure(cause: unknown): Error {
	const error = new Error("CIMD metadata fetch failed at the network layer");
	(error as Error & { code?: string }).code = CIMD_TRANSIENT_CODE;
	(error as { cause?: unknown }).cause = cause;
	return error;
}

export function cimdWorkerFetch(): ClientMetadataResourceFetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const target = typeof input === "string" || input instanceof URL ? new URL(String(input)) : new URL(input.url);
		if (target.protocol !== "https:") throw new CimdFetchPolicyError("CIMD metadata fetch requires HTTPS");
		if (target.username || target.password) throw new CimdFetchPolicyError("CIMD metadata URL must not contain credentials");
		const method = (init?.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "HEAD") throw new CimdFetchPolicyError("CIMD metadata fetch only permits GET and HEAD");

		const headers = new Headers(init?.headers);
		if (!headers.has("accept")) headers.set("accept", "application/json");
		// Some client hosts gate datacenter traffic on a plausible User-Agent.
		if (!headers.has("user-agent")) headers.set("user-agent", "learn-mcp-mcp/1.0");
		const signal = init?.signal ?? undefined;
		// Stay inside the plugin's 5 second budget so one retry still fits.
		const deadline = Date.now() + 4_000;
		let lastError: unknown;

		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				let current = target;
				for (let hop = 0; hop <= 2; hop += 1) {
					const response = await fetch(current, { method, headers, redirect: "manual", signal });
					// 304 answers a conditional refresh; it is not a redirect.
					if (response.status === 304) return response;
					if (!CIMD_REDIRECT_STATUSES.has(response.status)) return response;

					const location = response.headers.get("location");
					if (!location) throw new CimdFetchPolicyError("CIMD metadata redirect had no Location header");
					const next = new URL(location, current);
					// The document must stay on the client_id's own origin.
					if (next.origin !== target.origin) throw new CimdFetchPolicyError("CIMD metadata redirect left the client_id origin");
					current = next;
				}
				throw new CimdFetchPolicyError("CIMD metadata fetch followed too many redirects");
			} catch (error) {
				if (error instanceof CimdFetchPolicyError) throw error;
				lastError = error;
				if (signal?.aborted || Date.now() >= deadline) break;
			}
		}

		throw cimdTransportFailure(lastError);
	}) as ClientMetadataResourceFetch;
}

export function makeAuth(
	env: Env,
	baseURL: string,
	fetchClientMetadataResource: ClientMetadataResourceFetch = cimdWorkerFetch(),
) {
	return betterAuth({
		secret: env.BETTER_AUTH_SECRET,
		baseURL,
		disabledPaths: ["/token"],
		database: {
			dialect: new D1Dialect({ database: env.AUTH_DB }),
			type: "sqlite",
		},
		trustedOrigins: [baseURL, "https://claude.ai", "https://chatgpt.com"],
		plugins: [
			organization({ creatorRole: "admin" }),
			jwt({ disableSettingJwtHeader: true }),
			mcpPlugin({
				resource: `${baseURL}/mcp`,
				loginPage: "/login",
				consentPage: "/consent",
			}),
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
				metadataStaleIfError: "24h",
			}),
		],
		emailAndPassword: { enabled: true },
	});
}

// Create a fresh Better Auth instance per request.
// Reusing one instance across requests can leak request-scoped promises in
// Workers (causing "promise created by a request that has since ended").
// CIMD client metadata is persisted in D1 and our fetch wrapper is resilient,
// so the in-memory CIMD cache is not required for correctness.
export function getAuth(env: Env, baseURL: string): ReturnType<typeof makeAuth> {
	return makeAuth(env, baseURL);
}

async function ensurePersonalOrg(env: Env, userId: string): Promise<string | null> {
	const now = new Date().toISOString();
	const orgId = crypto.randomUUID();
	const slug = `personal-${userId.slice(0, 8)}-${orgId.slice(0, 8)}`.toLowerCase();
	const memberId = crypto.randomUUID();
	try {
		const existing = await env.AUTH_DB.prepare(
			"SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
		).bind(userId).first<{ organizationId: string }>();
		if (existing?.organizationId) return existing.organizationId;

		await env.AUTH_DB.prepare(
			"INSERT INTO organization (id, name, slug, logo, createdAt, metadata) VALUES (?, ?, ?, ?, ?, ?)",
		).bind(orgId, "Personal Company", slug, null, now, null).run();
		await env.AUTH_DB.prepare(
			"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
		).bind(memberId, orgId, userId, "admin", now).run();
		return orgId;
	} catch {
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

export async function resolveIdentity(env: Env, _baseURL: string, claims: Record<string, unknown>): Promise<Identity> {
	const userId = String(claims.sub ?? "");
	if (!userId) return { orgId: "unknown", userId: "unknown", role: "none" };

	const tokenOrgId = (claims.org_id ?? claims.organization_id ?? claims.activeOrganizationId ?? claims.active_organization_id) as string | undefined;
	let orgId = typeof tokenOrgId === "string" && tokenOrgId ? tokenOrgId : "";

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

	if (!orgId) {
		orgId = (await ensurePersonalOrg(env, userId)) ?? "";
	}
	if (!orgId) return { orgId: "unknown", userId, role: "none" };

	// Re-check role from D1 membership table on every request.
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
