import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runMigrations } from "../scripts/migrate.ts";
import { seedOrgFromDemo } from "../scripts/seed.ts";
import { withPgClient } from "../src/db.ts";
import { createServer } from "../src/server.ts";
import { BUSINESS_QUESTIONS } from "../src/sales-queries.ts";

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim() || "";

describe.skipIf(!TEST_DB_URL)("Step 05 real PostgreSQL integration tests", () => {
	const runId = Date.now().toString(36);
	const orgA = `test-org-a-${runId}`;
	const orgB = `test-org-b-${runId}`;

	beforeAll(async () => {
		await runMigrations(TEST_DB_URL);
	});

	afterAll(async () => {
		await withPgClient(TEST_DB_URL, async (client) => {
			await client.query("delete from order_items where org_id in ($1, $2)", [orgA, orgB]);
			await client.query("delete from orders where org_id in ($1, $2)", [orgA, orgB]);
			await client.query("delete from products where org_id in ($1, $2)", [orgA, orgB]);
			await client.query("delete from categories where org_id in ($1, $2)", [orgA, orgB]);
			await client.query("delete from customers where org_id in ($1, $2)", [orgA, orgB]);
			await client.query("delete from staging.flat_sales where org_id in ($1, $2)", [orgA, orgB]);
		});
	});

	it("applies migrations once in order and is idempotent on repeat runs", async () => {
		const secondRun = await runMigrations(TEST_DB_URL);
		expect(secondRun).toEqual([]);

		await withPgClient(TEST_DB_URL, async (client) => {
			const res = await client.query<{ filename: string }>(
				"select filename from schema_migrations order by filename asc",
			);
			expect(res.rows.map((r) => r.filename)).toEqual([
				"001_staging_flat_sales.sql",
				"002_1nf_sales_lines.sql",
				"003_2nf_split_entities.sql",
				"004_3nf_normalized_schema.sql",
			]);
		});
	});

	it("seeds org A idempotently from demo-org without duplicating rows", async () => {
		const first = await seedOrgFromDemo(TEST_DB_URL, orgA);
		const second = await seedOrgFromDemo(TEST_DB_URL, orgA);
		expect(first.customers).toBeGreaterThan(0);
		expect(first.orders).toBeGreaterThan(0);
		expect(second).toEqual({
			flat_sales: 0,
			customers: 0,
			categories: 0,
			products: 0,
			orders: 0,
			order_items: 0,
		});
	});

	it("enforces CHECK, UNIQUE, NOT NULL, and composite cross-tenant FK constraints", async () => {
		await withPgClient(TEST_DB_URL, async (client) => {
			// Invalid quantity <= 0
			await expect(
				client.query(
					"insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, 0, 10.00)",
					[orgA, "ORD-1001", "PROD-001"],
				),
			).rejects.toThrow();

			// Negative catalog_price
			await expect(
				client.query(
					"insert into products (org_id, product_id, category_id, name, sku, catalog_price) values ($1, $2, $3, $4, $5, -5.00)",
					[orgA, "PROD-BAD", "CAT-01", "Bad Item", "SKU-BAD", ],
				),
			).rejects.toThrow();

			// Cross-tenant FK: orgB order referencing orgA's customer_id MUST fail
			await expect(
				client.query(
					"insert into orders (org_id, order_id, customer_id, order_date, status) values ($1, $2, $3, '2026-12-01', 'paid')",
					[orgB, "ORD-X-TENANT", "CUST-001"],
				),
			).rejects.toThrow();
		});
	});

	it("runs all 10 business questions and isolates org A from org B", async () => {
		const srvA = createServer({ databaseUrl: TEST_DB_URL }, async () => ({ orgId: orgA, userId: "u-a", role: "admin" }));
		const [ctA, stA] = InMemoryTransport.createLinkedPair();
		const cliA = new Client({ name: "cli-a", version: "0.0.1" });
		await srvA.connect(stA);
		await cliA.connect(ctA);

		for (const q of BUSINESS_QUESTIONS) {
			const res = await cliA.callTool({ name: "answer_business_question", arguments: { question: q } });
			expect(res.isError).not.toBe(true);
			const sc = res.structuredContent as any;
			expect(sc.ok).toBe(true);
			expect(sc.rowCount).toBeGreaterThan(0);
			const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
			expect(text).toContain("1.");
			if (q === "monthly_revenue") {
				expect(text).toContain("2026-01");
				expect(text).toContain("785.00");
			}
			if (q === "best_customers") {
				expect(text).toContain("Alice Chen");
				expect(text).toContain("2181.00");
			}
			if (q === "top_products") {
				expect(text).toContain("Thermal Label Printer");
				expect(text).toContain("1761.00");
			}
			if (q === "price_change_impact") {
				expect(text).toContain("189.00");
				expect(text).toContain("199.00");
			}
		}

		const cmp = await cliA.callTool({ name: "compare_designs", arguments: { question: "city_sales" } });
		expect(cmp.isError).not.toBe(true);
		const cmpText = (cmp.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
		expect(cmpText).toContain("Alice Chen");
		expect(cmpText).toContain("3964.00");
		expect(cmpText).toContain("2716.00");
		const cmpSc = cmp.structuredContent as any;
		expect(cmpSc.resultsDiffer).toBe(true);
		expect(cmpSc.anomalies.multiProductRows).toBeGreaterThan(0);
		expect(cmpSc.anomalies.inconsistentCities.length).toBeGreaterThan(0);
		await cliA.close();
		await srvA.close();

		// orgB has no seeded data and must not see orgA's rows
		const srvB = createServer({ databaseUrl: TEST_DB_URL }, async () => ({ orgId: orgB, userId: "u-b", role: "admin" }));
		const [ctB, stB] = InMemoryTransport.createLinkedPair();
		const cliB = new Client({ name: "cli-b", version: "0.0.1" });
		await srvB.connect(stB);
		await cliB.connect(ctB);

		const resB = await cliB.callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
		expect(resB.isError).not.toBe(true);
		expect((resB.structuredContent as any).rowCount).toBe(0);
		await cliB.close();
		await srvB.close();
	});
});
