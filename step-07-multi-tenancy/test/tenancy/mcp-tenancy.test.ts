import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.ts";
import type { TenantContext } from "../../src/tenant.ts";
import { parseDedicatedDatabasesJson, TenantDatabaseRoutingError, withTenantTransaction } from "../../src/db.ts";

async function connect(ctx: TenantContext, options?: {
	getCachedSettings?: (key: string) => Promise<string | null>;
	putCachedSettings?: (key: string, value: string) => Promise<void>;
	deleteCachedSettings?: (key: string) => Promise<void>;
	authApi?: any;
}) {
	const server = createServer(
		{
			routing: {
				sharedConnectionString: "postgres://unused.local/shared",
				dedicatedConnectionStrings: { "org-enterprise": "postgres://unused.local/dedicated-enterprise" },
			},
			...options,
		},
		async () => ctx,
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "step07-tenancy-test", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

const memberA: TenantContext = { orgId: "org_a", userId: "user_a", role: "member", tier: "shared", requestId: "req-a" };
const adminA: TenantContext = { orgId: "org_a", userId: "admin_a", role: "admin", tier: "shared", requestId: "req-admin-a" };
const removedA: TenantContext = { orgId: "org_a", userId: "removed_a", role: "none", tier: "shared", requestId: "req-removed" };
const demotedA: TenantContext = { orgId: "org_a", userId: "was_admin_a", role: "member", tier: "shared", requestId: "req-demoted" };

describe("Step 07 MCP tenancy controls (in-process)", () => {
	it("does not expose a switch_company tool", async () => {
		const { client, server } = await connect(memberA);
		const tools = await client.listTools();
		expect(tools.tools.some((t) => t.name === "switch_company")).toBe(false);
		await client.close();
		await server.close();
	});

	it("rejects tool inputs that try to pass org_id/user_id", async () => {
		const { client, server } = await connect(adminA);
		const res = await client.callTool({
			name: "update_company_settings",
			arguments: { org_id: "org_b", currency: "USD" },
		});
		expect(res.isError).toBe(true);

		const res2 = await client.callTool({
			name: "remove_member",
			arguments: { org_id: "org_b", user_id: "user_b" },
		});
		expect(res2.isError).toBe(true);
		await client.close();
		await server.close();
	});

	it("denies a removed member when tenant context is resolved as no-membership", async () => {
		const { client, server } = await connect(removedA);
		const res = await client.callTool({ name: "list_orders", arguments: {} });
		expect(res.isError).toBe(true);
		expect((res.structuredContent as any).error).toBe("forbidden");
		await client.close();
		await server.close();
	});

	it("denies admin tools for a demoted admin (member role)", async () => {
		const { client, server } = await connect(demotedA, {
			authApi: {
				listCompaniesForUser: vi.fn().mockResolvedValue([{ id: "org_a", name: "A", role: "member" }]),
				inviteMember: vi.fn(),
				removeMember: vi.fn(),
			},
		});
		const res = await client.callTool({ name: "update_company_settings", arguments: { currency: "PKR" } });
		expect(res.isError).toBe(true);
		expect((res.structuredContent as any).error).toBe("forbidden");

		const invite = await client.callTool({ name: "invite_member", arguments: { email: "x@example.com", role: "member" } });
		expect(invite.isError).toBe(true);
		expect((invite.structuredContent as any).error).toBe("forbidden");
		await client.close();
		await server.close();
	});

	it("uses tenant-scoped KV keys for company settings cache reads", async () => {
		const getCachedSettings = vi.fn().mockResolvedValue(JSON.stringify({
			companyName: "Acme",
			currency: "USD",
			fiscalYearStartMonth: 1,
			salesThreshold: 10,
			updatedAt: "2026-12-15T00:00:00.000Z",
		}));
		const putCachedSettings = vi.fn().mockResolvedValue(undefined);
		const { client, server } = await connect(memberA, { getCachedSettings, putCachedSettings });
		const res = await client.callTool({ name: "get_company_settings", arguments: {} });
		expect(res.isError).not.toBe(true);
		expect(getCachedSettings).toHaveBeenCalledWith("org:org_a:settings");
		expect(putCachedSettings).not.toHaveBeenCalled();
		const sc = res.structuredContent as any;
		expect(sc.ok).toBe(true);
		expect(sc.settings.companyName).toBe("Acme");
		expect(sc.cache).toBe("hit");
		await client.close();
		await server.close();
	});

	it("parses dedicated DB routing JSON and rejects invalid shapes", () => {
		expect(parseDedicatedDatabasesJson(undefined)).toEqual({});
		expect(parseDedicatedDatabasesJson('{"org-enterprise":"postgres://x"}')).toEqual({ "org-enterprise": "postgres://x" });
		expect(() => parseDedicatedDatabasesJson('["bad"]')).toThrow();
		expect(() => parseDedicatedDatabasesJson('{"org":""}')).toThrow();
	});

	it("selects dedicated DB only for dedicated tier and fails closed when missing", async () => {
		const ctx = { orgId: "org-enterprise", userId: "u1", role: "admin" as const, tier: "dedicated" as const, requestId: "r1" };
		await expect(
			withTenantTransaction({ sharedConnectionString: "postgres://unused/shared", dedicatedConnectionStrings: {} }, ctx, async () => "ok"),
		).rejects.toBeInstanceOf(TenantDatabaseRoutingError);

		// Shared tier must not require dedicated mapping.
		const sharedCtx = { ...ctx, tier: "shared" as const, orgId: "org-shared" };
		await expect(
			withTenantTransaction({ sharedConnectionString: "", dedicatedConnectionStrings: {} }, sharedCtx, async () => "ok"),
		).rejects.toThrow(/not configured/i);
	});
});
