import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.ts";
import type { TenantContext } from "../src/tenant.ts";
import { BUSINESS_QUESTIONS, QUESTION_DEFINITIONS } from "../src/sales-queries.ts";

async function connectTestClient(ctx: TenantContext) {
	const server = createServer(
		{ routing: { sharedConnectionString: "postgres://unused.local/test" }, embeddingEnv: { EMBEDDING_MODE: "deterministic" } },
		async () => ctx,
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "STEP08-test-client", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

describe("Step 09 MCP server contract", () => {
	it("exposes schema, analytics, company and member tools", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "member",
			tier: "shared",
			requestId: "req-test-1",
		});
		const listed = await client.listTools();
		const names = listed.tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"add_policy_document",
			"answer_business_question",
			"compare_designs",
			"create_order",
			"describe_schema",
			"find_products",
			"get_company_settings",
			"get_customer",
			"get_order",
			"get_product",
			"get_sales_summary",
			"invite_member",
			"list_customers",
			"list_my_companies",
			"list_orders",
			"list_products",
			"remove_member",
			"search_sales_policy",
			"update_company_settings",
		]);

		const byName = new Map(listed.tools.map((t) => [t.name, t]));
		expect(byName.get("create_order")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("update_company_settings")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("invite_member")?.annotations?.idempotentHint).toBe(false);
		expect(byName.get("remove_member")?.annotations?.destructiveHint).toBe(true);
		expect(byName.get("list_my_companies")?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get("get_company_settings")?.annotations?.readOnlyHint).toBe(true);
		for (const name of ["list_customers", "list_products", "get_customer", "get_product", "get_order", "search_sales_policy", "find_products"]) {
			expect(byName.get(name)?.annotations?.readOnlyHint, `${name} is read-only`).toBe(true);
			expect(byName.get(name)?.annotations?.destructiveHint, `${name} is not destructive`).toBe(false);
		}
		expect(byName.get("add_policy_document")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("add_policy_document")?.annotations?.destructiveHint).toBe(true);
		expect(byName.get("add_policy_document")?.annotations?.idempotentHint).toBe(true);
		await client.close();
		await server.close();
	});

	it("returns schema and forced RLS description from describe_schema", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "admin",
			tier: "shared",
			requestId: "req-test-admin",
		});
		const res = await client.callTool({ name: "describe_schema", arguments: {} });
		expect(res.isError).not.toBe(true);
		const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
		expect(text).toContain("catalog_price: numeric(12,2)");
		expect(text).toContain("Primary Key: (org_id, order_id, product_id)");
		expect(text).toContain("forced on every business table");
		const sc = res.structuredContent as any;
		expect(sc.ok).toBe(true);
		const tableNames = sc.schema.tables.map((t: any) => t.name).sort();
		expect(tableNames).toEqual(["categories", "customers", "order_items", "orders", "products"]);
		expect(sc.security.rowLevelSecurity).toBe("forced");
		await client.close();
		await server.close();
	});

	it("denies tool calls when tenant context has no company membership", async () => {
		const { client, server } = await connectTestClient({
			orgId: "unknown",
			userId: "user-1",
			role: "none",
			tier: "shared",
			requestId: "req-bad",
		});
		const res = await client.callTool({ name: "describe_schema", arguments: {} });
		expect(res.isError).toBe(true);
		expect((res.structuredContent as any).error).toBe("forbidden");
		await client.close();
		await server.close();
	});

	it("rejects arbitrary SQL via enum validation on answer_business_question and compare_designs", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "member",
			tier: "shared",
			requestId: "req-test-2",
		});
		const bad1 = await client.callTool({
			name: "answer_business_question",
			arguments: { question: "SELECT * FROM users" },
		});
		expect(bad1.isError).toBe(true);

		const bad2 = await client.callTool({
			name: "compare_designs",
			arguments: { question: "DROP TABLE orders" },
		});
		expect(bad2.isError).toBe(true);
		await client.close();
		await server.close();
	});

	it("keeps tenant and user selectors out of every record-read tool schema", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "member",
			tier: "shared",
			requestId: "req-read-schemas",
		});
		try {
			const listed = await client.listTools();
			const expectedProperties: Record<string, string[]> = {
				list_customers: ["limit"],
				list_products: ["limit"],
				get_customer: ["customer_id"],
				get_product: ["product_id"],
				get_order: ["order_id"],
			};
			for (const [name, properties] of Object.entries(expectedProperties)) {
				const tool = listed.tools.find((t) => t.name === name);
				expect(tool, `${name} is registered`).toBeDefined();
				const schema = tool!.inputSchema as { properties?: Record<string, unknown>; additionalProperties?: unknown };
				expect(Object.keys(schema.properties ?? {}).sort()).toEqual(properties);
				expect(schema.additionalProperties).toBe(false);
				for (const selector of ["org_id", "company_id", "user_id"]) {
					expect(schema.properties?.[selector], `${name} has no ${selector}`).toBeUndefined();
				}
			}
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("rejects org_id/user_id and unknown fields because tool schemas are strict", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "admin",
			tier: "shared",
			requestId: "req-test-3",
		});
		const withOrg = await client.callTool({
			name: "list_orders",
			arguments: { org_id: "another-company" },
		});
		expect(withOrg.isError).toBe(true);

		const badCreate = await client.callTool({
			name: "create_order",
			arguments: {
				org_id: "another-company",
				customer_id: "CUST-001",
				items: [{ product_id: "PROD-001", quantity: 1 }],
			},
		});
		expect(badCreate.isError).toBe(true);

		const badSettings = await client.callTool({
			name: "update_company_settings",
			arguments: { org_id: "other", currency: "USD" },
		});
		expect(badSettings.isError).toBe(true);
		await client.close();
		await server.close();
	});

	it("validates member tool inputs and rejects missing-company switch behavior by design", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "admin",
			tier: "shared",
			requestId: "req-test-4",
		});
		const badInvite = await client.callTool({ name: "invite_member", arguments: { email: "not-an-email" } });
		expect(badInvite.isError).toBe(true);

		const badRemove = await client.callTool({ name: "remove_member", arguments: {} });
		expect(badRemove.isError).toBe(true);

		const tools = await client.listTools();
		expect(tools.tools.some((t) => t.name === "switch_company")).toBe(false);
		await client.close();
		await server.close();
	});

	it("defines 10 fixed, parameterized SQL queries scoped by $1 (org_id)", () => {
		expect(BUSINESS_QUESTIONS).toHaveLength(10);
		for (const name of BUSINESS_QUESTIONS) {
			const def = QUESTION_DEFINITIONS[name];
			expect(def.normalizedSql).toContain("$1");
			expect(def.flatSql).toContain("$1");
			expect(def.normalizedSql.toLowerCase()).toContain("org_id = $1");
			expect(def.flatSql.toLowerCase()).toContain("org_id = $1");
		}
	});
});
