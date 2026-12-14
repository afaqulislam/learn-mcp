import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type Identity } from "../src/server.ts";
import { BUSINESS_QUESTIONS, QUESTION_DEFINITIONS } from "../src/sales-queries.ts";

async function connectTestClient(identity: Identity) {
	const server = createServer({ connectionString: "" }, async () => identity);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "step06-test-client", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

describe("Step 06 MCP server contract", () => {
	it("exposes the 3 schema tools plus list, summary and create tools", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "member",
		});
		const listed = await client.listTools();
		const names = listed.tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"answer_business_question",
			"compare_designs",
			"create_order",
			"describe_schema",
			"get_sales_summary",
			"list_orders",
		]);

		for (const tool of listed.tools) {
			if (tool.name === "create_order") {
				expect(tool.annotations?.readOnlyHint).toBe(false);
				expect(tool.annotations?.destructiveHint).toBe(false);
				expect(tool.annotations?.idempotentHint).toBe(false);
			} else {
				expect(tool.annotations?.readOnlyHint).toBe(true);
				expect(tool.annotations?.destructiveHint).toBe(false);
				expect(tool.annotations?.idempotentHint).toBe(true);
			}
		}
		await client.close();
		await server.close();
	});

	it("returns all 5 normalized 3NF tables and describes forced RLS from describe_schema", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "admin",
		});
		const res = await client.callTool({ name: "describe_schema", arguments: {} });
		expect(res.isError).not.toBe(true);
		const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
		expect(text).toContain("catalog_price: numeric(12,2)");
		expect(text).toContain("Primary Key: (org_id, order_id, product_id)");
		expect(text).toContain("Foreign Keys:");
		expect(text).toContain("customers (1) -> (many) orders");
		expect(text).toContain("forced on every business table");
		const sc = res.structuredContent as any;
		expect(sc.ok).toBe(true);
		const tableNames = sc.schema.tables.map((t: any) => t.name).sort();
		expect(tableNames).toEqual(["categories", "customers", "order_items", "orders", "products"]);
		for (const table of sc.schema.tables) {
			expect(table.primaryKey).toContain("org_id");
			expect(table.sampleRows).toBeUndefined();
		}
		expect(sc.availableQuestions).toHaveLength(10);
		expect(sc.security.rowLevelSecurity).toBe("forced");
		expect(sc.security.connectorRole).toBe("app_connector");
		await client.close();
		await server.close();
	});

	it("denies tool calls when identity has no company membership", async () => {
		const { client, server } = await connectTestClient({
			orgId: "unknown",
			userId: "user-1",
			role: "none",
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

	it("rejects org_id and unknown fields because every input schema is strict", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "admin",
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
		await client.close();
		await server.close();
	});

	it("validates filters and cursors before touching the database", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "member",
		});
		const badRange = await client.callTool({
			name: "list_orders",
			arguments: { from: "2026-12-31", to: "2026-01-01" },
		});
		expect(badRange.isError).toBe(true);
		expect((badRange.structuredContent as any).error).toBe("invalid_range");

		const badDate = await client.callTool({
			name: "list_orders",
			arguments: { from: "2026-02-31" },
		});
		expect(badDate.isError).toBe(true);

		const badCursor = await client.callTool({
			name: "list_orders",
			arguments: { cursor: "not-a-cursor" },
		});
		expect(badCursor.isError).toBe(true);
		expect((badCursor.structuredContent as any).error).toBe("invalid_cursor");

		const badSummary = await client.callTool({
			name: "get_sales_summary",
			arguments: { groupBy: "month", from: "2026-12-31", to: "2026-01-01" },
		});
		expect(badSummary.isError).toBe(true);
		expect((badSummary.structuredContent as any).error).toBe("invalid_range");

		const duplicateProduct = await client.callTool({
			name: "create_order",
			arguments: {
				customer_id: "CUST-001",
				items: [
					{ product_id: "PROD-001", quantity: 1 },
					{ product_id: "PROD-001", quantity: 2 },
				],
			},
		});
		expect(duplicateProduct.isError).toBe(true);
		expect((duplicateProduct.structuredContent as any).error).toBe("duplicate_product");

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
