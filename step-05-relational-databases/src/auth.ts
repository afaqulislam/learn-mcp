import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { mcp as mcpPlugin } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { organization } from "better-auth/plugins/organization";
import { D1Dialect } from "kysely-d1";
import type { Identity } from "./server.ts";

export function cimdWorkerFetch(): ClientMetadataResourceFetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const target = typeof input === "string" || input instanceof URL ? new URL(String(input)) : new URL(input.url);
		if (target.protocol !== "https:") {
			throw new Error("CIMD metadata fetch requires HTTPS");
		}
		if (target.username || target.password) {
			throw new Error("CIMD metadata URL must not contain credentials");
		}
		const method = (init?.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "HEAD") {
			throw new Error("CIMD metadata fetch only permits GET and HEAD");
		}
		// Cloudflare Workers fetch() does not expose post-DNS IP pinning; platform egress
		// blocks private/special-use IPs, while redirect:"manual" + 3xx check blocks hops.
		const response = await fetch(input, { ...init, method, redirect: "manual" });
		if (response.redirected || (response.status >= 300 && response.status < 400)) {
			throw new Error("Redirects are not allowed for CIMD metadata fetch");
		}
		return response;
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
			mcpPlugin({ resource: `${baseURL}/mcp`, loginPage: "/login", consentPage: "/consent" }),
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
				metadataStaleIfError: "24h",
			}),
		],
		emailAndPassword: { enabled: true },
	});
}

// Reuse Better Auth (and its in-memory CIMD metadataCache) per Worker isolate so
// /oauth2/token hits the warm CIMD cache populated during /oauth2/authorize.
const authCacheByDb = new WeakMap<D1Database, Map<string, ReturnType<typeof makeAuth>>>();

export function getAuth(env: Env, baseURL: string): ReturnType<typeof makeAuth> {
	let byKey = authCacheByDb.get(env.AUTH_DB);
	if (!byKey) {
		byKey = new Map();
		authCacheByDb.set(env.AUTH_DB, byKey);
	}
	const cacheKey = `${baseURL}::${env.BETTER_AUTH_SECRET}`;
	let auth = byKey.get(cacheKey);
	if (!auth) {
		auth = makeAuth(env, baseURL);
		byKey.set(cacheKey, auth);
	}
	return auth;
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
