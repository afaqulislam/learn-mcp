import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type Identity } from "../src/server.ts";
import { BUSINESS_QUESTIONS, QUESTION_DEFINITIONS } from "../src/sales-queries.ts";

async function connectTestClient(identity: Identity) {
	const server = createServer({ databaseUrl: "" }, async () => identity);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "step05-test-client", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

describe("Step 05 MCP server contract", () => {
	it("exposes exactly the 3 read-only business-data tools", async () => {
		const { client, server } = await connectTestClient({
			orgId: "org-test",
			userId: "user-1",
			role: "member",
		});
		const listed = await client.listTools();
		const names = listed.tools.map((t) => t.name).sort();
		expect(names).toEqual(["answer_business_question", "compare_designs", "describe_schema"]);

		for (const tool of listed.tools) {
			expect(tool.annotations?.readOnlyHint).toBe(true);
			expect(tool.annotations?.destructiveHint).toBe(false);
			expect(tool.annotations?.idempotentHint).toBe(true);
		}
		await client.close();
		await server.close();
	});

	it("returns all 5 normalized 3NF tables and composite tenant keys from describe_schema", async () => {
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
		const sc = res.structuredContent as any;
		expect(sc.ok).toBe(true);
		const tableNames = sc.schema.tables.map((t: any) => t.name).sort();
		expect(tableNames).toEqual(["categories", "customers", "order_items", "orders", "products"]);
		for (const table of sc.schema.tables) {
			expect(table.primaryKey).toContain("org_id");
			expect(table.sampleRows).toBeUndefined();
		}
		expect(sc.availableQuestions).toHaveLength(10);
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
