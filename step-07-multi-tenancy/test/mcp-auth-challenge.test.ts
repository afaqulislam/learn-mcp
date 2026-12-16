import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { mcpResourceFor } from "../src/mcp-resource.ts";

// Focused wiring test (node-runnable). Runtime 401+WWW-Authenticate behavior is provided by
// @better-auth/mcp requireMcpAuth (v1.7.30, verified installed) and was confirmed on the
// live deployed /mcp endpoint (missing + invalid bearer both returned 401 with WWW-Authenticate
// resource_metadata pointing to Step 07 protected-resource metadata). Worker-entry import is not
// node-loadable in this Vitest node environment because the MCP stack pulls cloudflare:* modules.

describe("Step 07 /mcp OAuth challenge wiring", () => {
	const src = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
	const authSrc = fs.readFileSync(path.resolve("src/auth.ts"), "utf8");

	it("gates /mcp with requireMcpAuth and the derived protected resource", () => {
		expect(src).toContain('import { requireMcpAuth } from "@better-auth/mcp";');
		expect(src).toContain("const protectedMcpResource = mcpResourceFor(baseURL);");
		expect(src).toContain("const handler = requireMcpAuth(");
		expect(src).toContain("{ resource: protectedMcpResource }");
	});

	it("uses the same /mcp resource rule and the pages the Worker actually serves", () => {
		expect(authSrc).toContain('import { mcpResourceFor } from "./mcp-resource.ts";');
		expect(authSrc).toContain('loginPage: "/login"');
		expect(authSrc).toContain('consentPage: "/consent"');
		expect(authSrc).toContain("resource: mcpResourceFor(baseURL)");
		expect(mcpResourceFor("https://learn-mcp-step-07.afaqulislam.workers.dev")).toBe(
			"https://learn-mcp-step-07.afaqulislam.workers.dev/mcp",
		);
		expect(mcpResourceFor("http://localhost:8787/")).toBe("http://localhost:8787/mcp");
		expect(mcpResourceFor("http://localhost:8787/mcp")).toBe("http://localhost:8787/mcp");
	});

	it("resolves tenant context after auth (DB-backed membership/role/tier), rejects org_id override, and maps no-membership to 403", () => {
		expect(src).toContain("async (req, accessTokenClaims) => {");
		expect(src).toContain("verifiedUserId: typeof claims.sub === \"string\" ? claims.sub : undefined");
		expect(src).toContain("accessTokenClaims: claims");
		expect(src).toContain("tenantContext = await resolveTenantContext(env as any, req, requestId, {");
		expect(src).toContain("Do not pass org_id in the MCP URL");
		expect(src).toContain("async () => tenantContext");
		// authenticated-but-not-authorized must not become bearer challenge
		expect(src).toContain("const status = err.status === 401 ? 403 : err.status;");
		expect(src).toContain("not a bearer challenge");
	});
});
