import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../scripts/migrate.ts";
import { seedOrgFromDemo } from "../scripts/seed.ts";
import { BUSINESS_QUESTIONS } from "../src/sales-queries.ts";
import {
	CONNECTOR_DB_URL,
	DB_READY,
	MARKER_A,
	ORG_A,
	OWNER_DB_URL,
	cleanupOrgs,
	connectTool,
	contentText,
	insertMarkerRows,
	withConnector,
	withOwner,
} from "./helpers.ts";

interface OrderRow {
	order_id: string;
	order_date: string;
	status: string;
	customer_id: string;
	total: string;
}

describe.skipIf(!DB_READY)("Step 08 sales tools against a real Neon branch", () => {
	beforeAll(async () => {
		await runMigrations(OWNER_DB_URL);
		await seedOrgFromDemo(OWNER_DB_URL, ORG_A);
		await insertMarkerRows(ORG_A, MARKER_A);
	}, 120_000);

	afterAll(async () => {
		await withOwner(async (client) => {
			await client.query("alter table order_items drop constraint if exists STEP08_rollback_probe");
		});
		await cleanupOrgs();
	}, 120_000);

	it("keeps the demo seed idempotent and exposes valid discovery IDs", async () => {
		const tableNames = ["categories", "customers", "products", "orders", "order_items", "flat_sales"] as const;
		const countRows = async () => {
			const out: Record<string, number> = {};
			for (const table of tableNames) {
				const relation = table === "flat_sales" ? "staging.flat_sales" : table;
				const res = await withOwner(
					(client) => client.query<{ n: number }>(`select count(*)::int as n from ${relation} where org_id = $1`, [ORG_A]),
				);
				out[table] = res.rows[0].n;
			}
			return out;
		};

		const before = await countRows();
		const secondSeed = await seedOrgFromDemo(OWNER_DB_URL, ORG_A);
		expect(secondSeed).toEqual({
			flat_sales: 0,
			customers: 0,
			categories: 0,
			products: 0,
			orders: 0,
			order_items: 0,
		});
		expect(await countRows()).toEqual(before);

		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const customers = await client.callTool({
				name: "answer_business_question",
				arguments: { question: "best_customers" },
			});
			const products = await client.callTool({
				name: "answer_business_question",
				arguments: { question: "top_products" },
			});
			expect(customers.isError).not.toBe(true);
			expect(products.isError).not.toBe(true);
			expect((customers.structuredContent as any).rowCount).toBeGreaterThan(0);
			expect((products.structuredContent as any).rowCount).toBeGreaterThan(0);

			const customerIds = (customers.structuredContent as any).rows.map((row: { customer_id: string }) => row.customer_id);
			const productIds = (products.structuredContent as any).rows.map((row: { product_id: string }) => row.product_id);
			for (const id of customerIds) {
				const found = await withConnector(ORG_A, (tx) =>
					tx.query("select 1 from customers where org_id = $1 and customer_id = $2", [ORG_A, id]),
				);
				expect(found.rowCount, `discovered customer ${id}`).toBe(1);
			}
			for (const id of productIds) {
				const found = await withConnector(ORG_A, (tx) =>
					tx.query("select 1 from products where org_id = $1 and product_id = $2", [ORG_A, id]),
				);
				expect(found.rowCount, `discovered product ${id}`).toBe(1);
			}
		} finally {
			await client.close();
			await server.close();
		}
	}, 120_000);

	it("pages through every order exactly once, newest first", async () => {
		const expected = await withOwner((client) =>
			client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [ORG_A]),
		);
		expect(expected.rows[0].n).toBeGreaterThan(2);

		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const seen: string[] = [];
			const dates: string[] = [];
			let cursor: string | undefined;
			let pages = 0;
			do {
				const res = await client.callTool({
					name: "list_orders",
					arguments: { limit: 3, ...(cursor ? { cursor } : {}) },
				});
				expect(res.isError).not.toBe(true);
				const sc = res.structuredContent as any;
				expect(sc.orders.length).toBeLessThanOrEqual(3);
				for (const order of sc.orders as OrderRow[]) {
					seen.push(order.order_id);
					dates.push(order.order_date);
				}
				cursor = sc.nextCursor ?? undefined;
				pages += 1;
				expect(pages).toBeLessThan(100);
			} while (cursor);

			expect(seen.length).toBe(expected.rows[0].n);
			expect(new Set(seen).size).toBe(seen.length);
			for (let i = 1; i < dates.length; i += 1) {
				if (dates[i] === dates[i - 1]) {
					expect(seen[i] <= seen[i - 1]).toBe(true);
				} else {
					expect(dates[i] <= dates[i - 1]).toBe(true);
				}
			}
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("applies status, customer, product and date filters, including with a cursor", async () => {
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const byCustomer = await client.callTool({
				name: "list_orders",
				arguments: { customer_id: MARKER_A.customerId, limit: 100 },
			});
			expect(byCustomer.isError).not.toBe(true);
			const customerSc = byCustomer.structuredContent as any;
			expect(customerSc.rowCount).toBe(1);
			expect(customerSc.orders[0].order_id).toBe(MARKER_A.orderId);

			const byProduct = await client.callTool({
				name: "list_orders",
				arguments: { product_id: MARKER_A.productId, limit: 100 },
			});
			expect((byProduct.structuredContent as any).orders.map((o: OrderRow) => o.order_id)).toEqual([
				MARKER_A.orderId,
			]);

			const byDate = await client.callTool({
				name: "list_orders",
				arguments: { from: "2025-06-15", to: "2025-06-15", limit: 100 },
			});
			expect(byDate.isError).not.toBe(true);
			const dateSc = byDate.structuredContent as any;
			expect(dateSc.rowCount).toBeGreaterThanOrEqual(1);
			for (const order of dateSc.orders as OrderRow[]) expect(order.order_date).toBe("2025-06-15");

			const combined = await client.callTool({
				name: "list_orders",
				arguments: {
					status: "paid",
					customer_id: MARKER_A.customerId,
					product_id: MARKER_A.productId,
					from: "2025-06-01",
					to: "2025-06-30",
					limit: 100,
				},
			});
			expect((combined.structuredContent as any).rowCount).toBe(1);

			const expectedPaid = await withOwner((client) =>
				client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1 and status = 'paid'", [
					ORG_A,
				]),
			);
			let cursor: string | undefined;
			let paidSeen = 0;
			do {
				const page = await client.callTool({
					name: "list_orders",
					arguments: { status: "paid", limit: 2, ...(cursor ? { cursor } : {}) },
				});
				expect(page.isError).not.toBe(true);
				const sc = page.structuredContent as any;
				for (const order of sc.orders as OrderRow[]) expect(order.status).toBe("paid");
				paidSeen += sc.rowCount;
				cursor = sc.nextCursor ?? undefined;
			} while (cursor);
			expect(paidSeen).toBe(expectedPaid.rows[0].n);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("returns bounded summaries whose totals match the database", async () => {
		const expectedAll = await withOwner((client) =>
			client.query<{ order_count: number; revenue: string }>(
				`select count(distinct o.order_id)::int as order_count,
				        round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::numeric(12,2)::text as revenue
				 from orders o
				 join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
				 where o.org_id = $1 and o.status <> 'cancelled'`,
				[ORG_A],
			),
		);

		const expectedJune = await withOwner((client) =>
			client.query<{ order_count: number; revenue: string }>(
				`select count(distinct o.order_id)::int as order_count,
				        round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::numeric(12,2)::text as revenue
				 from orders o
				 join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
				 where o.org_id = $1 and o.status <> 'cancelled'
				   and o.order_date >= '2025-06-01' and o.order_date <= '2025-06-30'`,
				[ORG_A],
			),
		);

		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			for (const groupBy of ["month", "product", "customer"] as const) {
				const res = await client.callTool({ name: "get_sales_summary", arguments: { groupBy, limit: 50 } });
				expect(res.isError).not.toBe(true);
				const sc = res.structuredContent as any;
				expect(sc.totals.order_count).toBe(expectedAll.rows[0].order_count);
				expect(sc.totals.revenue).toBe(expectedAll.rows[0].revenue);
				expect(sc.rowCount).toBeLessThanOrEqual(50);
			}

			const june = await client.callTool({
				name: "get_sales_summary",
				arguments: { groupBy: "month", from: "2025-06-01", to: "2025-06-30", limit: 50 },
			});
			expect(june.isError).not.toBe(true);
			const juneSc = june.structuredContent as any;
			expect(juneSc.totals.order_count).toBe(expectedJune.rows[0].order_count);
			expect(juneSc.totals.revenue).toBe(expectedJune.rows[0].revenue);
			const juneRow = juneSc.rows.find((row: { month?: string }) => row.month === "2025-06");
			expect(juneRow).toBeTruthy();
			expect(Number(juneRow.revenue)).toBeGreaterThanOrEqual(37.02);

			const juneProducts = await client.callTool({
				name: "get_sales_summary",
				arguments: { groupBy: "product", from: "2025-06-01", to: "2025-06-30", limit: 50 },
			});
			const productRow = (juneProducts.structuredContent as any).rows.find(
				(row: { product_id?: string }) => row.product_id === MARKER_A.productId,
			);
			expect(productRow).toBeTruthy();
			expect(productRow.units_sold).toBeGreaterThanOrEqual(3);
			expect(Number(productRow.revenue)).toBeGreaterThanOrEqual(37.02);

			const juneCustomers = await client.callTool({
				name: "get_sales_summary",
				arguments: { groupBy: "customer", from: "2025-06-01", to: "2025-06-30", limit: 50 },
			});
			const customerRow = (juneCustomers.structuredContent as any).rows.find(
				(row: { customer_id?: string }) => row.customer_id === MARKER_A.customerId,
			);
			expect(customerRow).toBeTruthy();
			expect(customerRow.order_count).toBe(1);
			expect(customerRow.total_spend).toBe("37.02");

			const bounded = await client.callTool({
				name: "get_sales_summary",
				arguments: { groupBy: "month", limit: 1 },
			});
			expect((bounded.structuredContent as any).rows.length).toBeLessThanOrEqual(1);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("creates an order and its lines atomically, copying the current catalog price", async () => {
		const catalog = await withConnector(ORG_A, (tx) =>
			tx.query<{ catalog_price: string }>(
				"select catalog_price::numeric(12,2)::text as catalog_price from products where org_id = $1 and product_id = $2",
				[ORG_A, MARKER_A.productId],
			),
		);
		expect(catalog.rowCount).toBe(1);
		const catalogPrice = catalog.rows[0].catalog_price;

		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const created = await client.callTool({
				name: "create_order",
				arguments: {
					customer_id: MARKER_A.customerId,
					order_date: "2026-12-13",
					status: "pending",
					items: [{ product_id: MARKER_A.productId, quantity: 2 }],
				},
			});
			expect(created.isError).not.toBe(true);
			const order = (created.structuredContent as any).order;
			expect(order.order_id).toMatch(/^ORD-20261213-[A-Z0-9]{8}$/);
			expect(order.customer_id).toBe(MARKER_A.customerId);
			expect(order.status).toBe("pending");
			expect(order.items).toHaveLength(1);
			expect(order.items[0].unit_price).toBe(catalogPrice);
			expect(order.total).toBe("24.68");

			await withConnector(ORG_A, async (tx) => {
				await tx.query("update products set catalog_price = 99.99 where org_id = $1 and product_id = $2", [
					ORG_A,
					MARKER_A.productId,
				]);
			});

			const historical = await withConnector(ORG_A, (tx) =>
				tx.query<{ unit_price: string }>(
					"select unit_price::numeric(12,2)::text as unit_price from order_items where org_id = $1 and order_id = $2",
					[ORG_A, order.order_id],
				),
			);
			expect(historical.rows[0].unit_price).toBe(catalogPrice);
			expect(historical.rows[0].unit_price).not.toBe("99.99");

			const listed = await client.callTool({
				name: "list_orders",
				arguments: { customer_id: MARKER_A.customerId, limit: 100 },
			});
			const listedIds = (listed.structuredContent as any).orders.map((row: OrderRow) => row.order_id);
			expect(listedIds).toContain(order.order_id);
		} finally {
			await withConnector(ORG_A, async (tx) => {
				await tx.query("update products set catalog_price = 12.34 where org_id = $1 and product_id = $2", [
					ORG_A,
					MARKER_A.productId,
				]);
			});
			await client.close();
			await server.close();
		}
	});

	it("rolls back the order header when a line fails", async () => {
		await withOwner(async (client) => {
			await client.query("alter table order_items drop constraint if exists STEP08_rollback_probe");
			await client.query(
				"alter table order_items add constraint STEP08_rollback_probe check (quantity <> 999) not valid",
			);
		});

		const before = await withOwner((client) =>
			client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [ORG_A]),
		);

		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const failed = await client.callTool({
				name: "create_order",
				arguments: {
					customer_id: MARKER_A.customerId,
					order_date: "2026-12-12",
					items: [{ product_id: MARKER_A.productId, quantity: 999 }],
				},
			});
			expect(failed.isError).toBe(true);
			expect(["invalid_order", "db_error"]).toContain((failed.structuredContent as any).error);

			const after = await withOwner((client) =>
				client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [ORG_A]),
			);
			expect(after.rows[0].n).toBe(before.rows[0].n);

			const lines = await withOwner((client) =>
				client.query<{ n: number }>(
					"select count(*)::int as n from order_items where org_id = $1 and quantity = 999",
					[ORG_A],
				),
			);
			expect(lines.rows[0].n).toBe(0);
		} finally {
			await withOwner((client) => client.query("alter table order_items drop constraint if exists STEP08_rollback_probe"));
			await client.close();
			await server.close();
		}
	});

	it("returns recoverable errors and saves nothing for unknown customers or products", async () => {
		const before = await withOwner((client) =>
			client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [ORG_A]),
		);
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const unknownCustomer = await client.callTool({
				name: "create_order",
				arguments: {
					customer_id: "CUST-DOES-NOT-EXIST",
					items: [{ product_id: MARKER_A.productId, quantity: 1 }],
				},
			});
			expect(unknownCustomer.isError).toBe(true);
			expect((unknownCustomer.structuredContent as any).error).toBe("unknown_customer");

			const unknownProduct = await client.callTool({
				name: "create_order",
				arguments: {
					customer_id: MARKER_A.customerId,
					items: [{ product_id: "PROD-DOES-NOT-EXIST", quantity: 1 }],
				},
			});
			expect(unknownProduct.isError).toBe(true);
			expect((unknownProduct.structuredContent as any).error).toBe("unknown_product");

			const badStatus = await client.callTool({
				name: "create_order",
				arguments: {
					customer_id: MARKER_A.customerId,
					status: "cancelled",
					items: [{ product_id: MARKER_A.productId, quantity: 1 }],
				},
			});
			expect(badStatus.isError).toBe(true);

			const emptyItems = await client.callTool({
				name: "create_order",
				arguments: { customer_id: MARKER_A.customerId, items: [] },
			});
			expect(emptyItems.isError).toBe(true);

			const after = await withOwner((client) =>
				client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [ORG_A]),
			);
			expect(after.rows[0].n).toBe(before.rows[0].n);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("keeps all ten fixed questions and compare_designs working under forced RLS", async () => {
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			for (const question of BUSINESS_QUESTIONS) {
				const answer = await client.callTool({ name: "answer_business_question", arguments: { question } });
				expect(answer.isError, question).not.toBe(true);
				expect((answer.structuredContent as any).rowCount, question).toBeGreaterThan(0);
				expect(contentText(answer)).not.toBe("");
			}

			const compare = await client.callTool({ name: "compare_designs", arguments: { question: "city_sales" } });
			expect(compare.isError).not.toBe(true);
			const sc = compare.structuredContent as any;
			expect(sc.ok).toBe(true);
			expect(sc.flat.rowCount).toBeGreaterThan(0);
			expect(sc.normalized.rowCount).toBeGreaterThan(0);
			expect(sc.anomalies.multiProductRows).toBeGreaterThan(0);
		} finally {
			await client.close();
			await server.close();
		}
	});
});
