import { afterEach, describe, expect, it, vi } from "vitest";
import { createCimdWorkerFetch, getAuth, isPrivateOrLocalHost } from "../src/auth.ts";

function makeD1Shim(): D1Database {
	// Minimal shim; getAuth() only constructs Better Auth and does not execute queries.
	return {
		prepare() {
			throw new Error("D1 shim not implemented for this test");
		},
		async batch() {
			return [];
		},
		async exec() {
			return { count: 0, duration: 0 };
		},
	} as unknown as D1Database;
}

describe("Step 08 Better Auth & CIMD fetch safety", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("creates a fresh Better Auth instance per request (avoids cross-request D1 context reuse)", () => {
		const db = makeD1Shim();
		const env1 = { BETTER_AUTH_SECRET: "secret-one-at-least-32-chars-long-1234", BETTER_AUTH_URL: "https://example.com/mcp", DB: db } as any;
		const env2 = { BETTER_AUTH_SECRET: "secret-one-at-least-32-chars-long-1234", BETTER_AUTH_URL: "https://other.example.com/mcp", DB: db } as any;

		const a1 = getAuth(env1);
		const a2 = getAuth(env1);
		const a3 = getAuth(env2);

		expect(a1.auth).not.toBe(a2.auth);
		expect(a1.auth).not.toBe(a3.auth);
		expect(a1.baseURL).toBe("https://example.com/mcp");
		expect(a3.baseURL).toBe("https://other.example.com/mcp");
	});

	it("rejects non-HTTPS, bad URL, and non-GET/HEAD in CIMD fetch", async () => {
		const fetcher = createCimdWorkerFetch();
		await expect(fetcher("http://claude.ai/oauth/mcp-oauth-client-metadata")).rejects.toThrow();
		await expect(fetcher("https://localhost/oauth/mcp-oauth-client-metadata")).rejects.toThrow();
		await expect(fetcher("https://claude.ai/oauth/mcp-oauth-client-metadata", { method: "POST" } as any)).rejects.toThrow();
	});

	it("follows same-origin redirects and refuses cross-protocol/private redirect targets", async () => {
		const seen: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const target = String(input);
			seen.push(target);
			if (target === "https://claude.ai/oauth/mcp-oauth-client-metadata") {
				return new Response(null, { status: 302, headers: { location: "/oauth/metadata-final" } });
			}
			return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		});

		const response = await (createCimdWorkerFetch() as any)("https://claude.ai/oauth/mcp-oauth-client-metadata");
		expect(response.status).toBe(200);
		expect(seen).toEqual(["https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/oauth/metadata-final"]);

		vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "http://evil.example/metadata" } }));
		await expect((createCimdWorkerFetch() as any)("https://claude.ai/oauth/mcp-oauth-client-metadata")).rejects.toThrow(/https/i);
	});

	it("treats persistent network failures as transient-coded errors", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new TypeError("Network connection lost.");
		});

		const error = (await Promise.resolve((createCimdWorkerFetch() as any)("https://claude.ai/oauth/mcp-oauth-client-metadata")).catch((e: unknown) => e)) as Error & { code?: string };
		expect(error.code).toBe("ETIMEDOUT");
	});

	it("detects private/local hosts", () => {
		expect(isPrivateOrLocalHost("localhost")).toBe(true);
		expect(isPrivateOrLocalHost("127.0.0.1")).toBe(true);
		expect(isPrivateOrLocalHost("10.0.0.5")).toBe(true);
		expect(isPrivateOrLocalHost("claude.ai")).toBe(false);
	});
});
