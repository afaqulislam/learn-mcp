import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireMcpAuth } from "@better-auth/mcp";
import { cimdWorkerFetch, getAuth, makeAuth } from "../src/auth.ts";

function makeD1Shim(sqlite: DatabaseSync): D1Database {
	function makeStmt(sql: string, bound: unknown[] = []): any {
		return {
			bind(...args: unknown[]) {
				return makeStmt(sql, args);
			},
			async all() {
				const rows = sqlite.prepare(sql).all(...(bound as any[]));
				return { success: true, results: rows, meta: {} };
			},
			async first(col?: string) {
				const row = (sqlite.prepare(sql).get(...(bound as any[])) as Record<string, unknown> | undefined) ?? null;
				if (row && col) return row[col];
				return row;
			},
			async run() {
				const info = sqlite.prepare(sql).run(...(bound as any[]));
				return { success: true, results: [], meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
			},
			async raw() {
				const rows = sqlite.prepare(sql).all(...(bound as any[])) as Record<string, unknown>[];
				return rows.map((r) => Object.values(r));
			},
		};
	}
	return {
		prepare(sql: string) {
			return makeStmt(sql);
		},
		async batch(stmts: any[]) {
			const out = [];
			for (const s of stmts) out.push(await s.all());
			return out;
		},
		async exec(sql: string) {
			sqlite.exec(sql);
			return { count: 0, duration: 0 };
		},
	} as unknown as D1Database;
}

function createAuthTestDb(): D1Database {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON;");
	const sql = fs.readFileSync(path.resolve("better-auth_migrations/0001_init.sql"), "utf8");
	db.exec(sql);
	return makeD1Shim(db);
}

describe("Step 06 Better Auth & CIMD cache reuse", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("creates a fresh Better Auth instance per request (no cross-request promise reuse)", () => {
		const db1 = createAuthTestDb();
		const db2 = createAuthTestDb();
		const env1 = { BETTER_AUTH_SECRET: "secret-one-at-least-32-chars-long-1234", BETTER_AUTH_URL: "https://example.com", HYPERDRIVE: {} as Hyperdrive, AUTH_DB: db1 } as Env;
		const env2 = { BETTER_AUTH_SECRET: "secret-one-at-least-32-chars-long-1234", BETTER_AUTH_URL: "https://example.com", HYPERDRIVE: {} as Hyperdrive, AUTH_DB: db2 } as Env;

		const a1 = getAuth(env1, "https://example.com");
		const a2 = getAuth(env1, "https://example.com");
		const a3 = getAuth(env2, "https://example.com");
		const a4 = getAuth(env1, "https://other.example.com");

		expect(a1).not.toBe(a2);
		expect(a1).not.toBe(a3);
		expect(a1).not.toBe(a4);
	});

	it("rejects non-HTTPS, credentialed URLs, and non-GET/HEAD in cimdWorkerFetch", async () => {
		const fetcher = cimdWorkerFetch();
		await expect(fetcher("http://claude.ai/oauth/mcp-oauth-client-metadata")).rejects.toThrow(/HTTPS/i);
		await expect(fetcher("https://user:pass@claude.ai/oauth/mcp-oauth-client-metadata")).rejects.toThrow(/credentials/i);
		await expect(fetcher("https://claude.ai/oauth/mcp-oauth-client-metadata", { method: "POST" })).rejects.toThrow(/GET and HEAD/i);
	});

	it("retries once after a network error and returns the retry response", async () => {
		let calls = 0;
		vi.stubGlobal("fetch", async () => {
			calls += 1;
			if (calls === 1) throw new TypeError("Network connection lost.");
			return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		});

		const response = await cimdWorkerFetch()("https://claude.ai/oauth/mcp-oauth-client-metadata");
		expect(response.status).toBe(200);
		expect(calls).toBe(2);
	});

	it("tags a persistent network failure as transient so the stored client is served", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new TypeError("Network connection lost.");
		});

		const error = (await Promise.resolve(cimdWorkerFetch()("https://claude.ai/oauth/mcp-oauth-client-metadata")).catch((e: unknown) => e)) as Error & { code?: string };
		// Better Auth's CIMD plugin only falls back to metadataStaleIfError for
		// failures carrying one of its recognised transient codes.
		expect(error.code).toBe("ETIMEDOUT");
	});

	it("follows same-origin redirects and refuses cross-origin ones", async () => {
		const seen: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const target = String(input);
			seen.push(target);
			if (target === "https://claude.ai/oauth/mcp-oauth-client-metadata") {
				return new Response(null, { status: 302, headers: { location: "/oauth/metadata-final" } });
			}
			return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		});

		const response = await cimdWorkerFetch()("https://claude.ai/oauth/mcp-oauth-client-metadata");
		expect(response.status).toBe(200);
		expect(seen).toEqual(["https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/oauth/metadata-final"]);

		vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "https://evil.example/metadata" } }));
		await expect(cimdWorkerFetch()("https://claude.ai/oauth/mcp-oauth-client-metadata")).rejects.toThrow(/origin/i);
	});

	it("passes a 304 revalidation response through instead of treating it as a redirect", async () => {
		vi.stubGlobal("fetch", async () => new Response(null, { status: 304 }));
		const response = await cimdWorkerFetch()("https://claude.ai/oauth/mcp-oauth-client-metadata");
		expect(response.status).toBe(304);
	});

	it("caches CIMD metadata across authorize -> consent -> token and disables /token", async () => {		const db = createAuthTestDb();
		const baseURL = "https://learn-mcp-step-06.example.com";
		const env = { BETTER_AUTH_SECRET: "secret-one-at-least-32-chars-long-1234", BETTER_AUTH_URL: baseURL, HYPERDRIVE: {} as Hyperdrive, AUTH_DB: db } as Env;

		let cimdFetchCount = 0;
		const mockCimdFetch = async (input: RequestInfo | URL) => {
			cimdFetchCount++;
			return new Response(
				JSON.stringify({
					client_id: String(input),
					client_name: "Claude",
					redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
					token_endpoint_auth_method: "none",
				}),
				{
					status: 200,
					headers: {
						"content-type": "application/json",
						"cache-control": "public, max-age=3600",
					},
				},
			);
		};

		const auth = makeAuth(env, baseURL, mockCimdFetch);

		// /api/auth/token must be disabled per Better Auth MCP docs.
		const jwtTokenEndpoint = await auth.handler(new Request(`${baseURL}/api/auth/token`));
		expect(jwtTokenEndpoint.status).toBe(404);

		const codeVerifier = "test-pkce-code-verifier-with-enough-entropy-1234567890";
		const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
		const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
		const redirectUri = "https://claude.ai/api/mcp/auth_callback";
		const resource = `${baseURL}/mcp`;
		const authzUrl = `${baseURL}/api/auth/oauth2/authorize?response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent("openid profile email offline_access")}&state=st1&client_id=${encodeURIComponent(clientId)}&prompt=consent&code_challenge=${codeChallenge}&code_challenge_method=S256&resource=${encodeURIComponent(resource)}`;

		const r1 = await auth.handler(new Request(authzUrl));
		expect(r1.status).toBe(302);
		expect(cimdFetchCount).toBe(1);

		const r2 = await auth.handler(
			new Request(`${baseURL}/api/auth/sign-up/email`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: baseURL },
				body: JSON.stringify({ email: "claude-test@example.com", password: "Password12345!", name: "Claude Tester" }),
			}),
		);
		expect(r2.status).toBe(200);
		const cookie = r2.headers.get("set-cookie")?.split(";")[0] ?? "";

		const r3 = await auth.handler(new Request(authzUrl, { headers: { cookie } }));
		expect(r3.status).toBe(302);
		const q = new URL(r3.headers.get("location")!, baseURL).search.slice(1);

		const r4 = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/consent`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: baseURL, cookie },
				body: JSON.stringify({ accept: true, oauth_query: q }),
			}),
		);
		expect(r4.status).toBe(200);
		const consentJson = (await r4.json()) as { redirect: boolean; url: string };
		const code = new URL(consentJson.url).searchParams.get("code")!;
		expect(code).toBeTruthy();

		const t0 = Date.now();
		const r5 = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					redirect_uri: redirectUri,
					client_id: clientId,
					code_verifier: codeVerifier,
					resource,
				}).toString(),
			}),
		);
		const tokenElapsedMs = Date.now() - t0;
		expect(r5.status).toBe(200);
		expect(tokenElapsedMs).toBeLessThan(2000);
		// Reused CIMD cache across authorize -> consent -> token: no extra CIMD network fetch!
		expect(cimdFetchCount).toBe(1);

		const tokenJson = (await r5.json()) as { access_token: string };
		const protectedHandler = requireMcpAuth(
			auth as any,
			async (_req, claims) => new Response(JSON.stringify({ ok: true, sub: claims?.sub }), { status: 200 }),
			{ resource },
		);
		const r6 = await protectedHandler(
			new Request(resource, { method: "POST", headers: { authorization: `Bearer ${tokenJson.access_token}` } }),
		);
		expect(r6.status).toBe(200);
	});
});
