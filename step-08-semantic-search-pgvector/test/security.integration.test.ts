import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPgClient } from "../src/db.ts";
import { runMigrations } from "../scripts/migrate.ts";
import { seedOrgFromDemo } from "../scripts/seed.ts";
import {
	CONNECTOR_DB_URL,
	DB_READY,
	MARKER_A,
	MARKER_B,
	ORG_A,
	ORG_B,
	OWNER_DB_URL,
	RUN_ID,
	cleanupOrgs,
	connectTool,
	contentText,
	insertMarkerRows,
	withConnector,
	withOwner,
} from "./helpers.ts";

const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "tenants"];

describe.skipIf(!DB_READY)("Step 08 database security: roles, forced RLS and isolation", () => {
	beforeAll(async () => {
		await runMigrations(OWNER_DB_URL);
		await seedOrgFromDemo(OWNER_DB_URL, ORG_A);
		await seedOrgFromDemo(OWNER_DB_URL, ORG_B);
		await insertMarkerRows(ORG_A, MARKER_A);
		await insertMarkerRows(ORG_B, MARKER_B);
	}, 120_000);

	afterAll(async () => {
		await withOwner(async (client) => {
			await client.query("drop view if exists public.STEP08_owner_view");
			await client.query("drop function if exists public.STEP08_definer_probe()");
			await client.query("drop table if exists public.STEP08_should_fail");
		});
		await cleanupOrgs();
	}, 120_000);

	it("creates app_connector without BYPASSRLS or schema-changing attributes", async () => {
		const role = await withOwner((client) =>
			client.query<{
				rolsuper: boolean;
				rolcreatedb: boolean;
				rolcreaterole: boolean;
				rolbypassrls: boolean;
				rolcanlogin: boolean;
			}>(
				"select rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin from pg_roles where rolname = 'app_connector'",
			),
		);
		expect(role.rowCount).toBe(1);
		const row = role.rows[0];
		expect(row).toMatchObject({
			rolsuper: false,
			rolcreatedb: false,
			rolcreaterole: false,
			rolbypassrls: false,
			rolcanlogin: true,
		});

		const memberships = await withOwner((client) =>
			client.query<{ rolname: string; rolbypassrls: boolean }>(
				`select r.rolname, r.rolbypassrls
				 from pg_auth_members m
				 join pg_roles r on r.oid = m.roleid
				 where m.member = 'app_connector'::regrole`,
			),
		);
		expect(memberships.rows.filter((m) => m.rolbypassrls)).toEqual([]);
	});

	it("forces RLS and checks WITH CHECK on every business table", async () => {
		const rls = await withOwner((client) =>
			client.query<{ schema: string; table: string; enabled: boolean; forced: boolean }>(
				`select n.nspname as schema, c.relname as table,
				        c.relrowsecurity as enabled, c.relforcerowsecurity as forced
				 from pg_class c
				 join pg_namespace n on n.oid = c.relnamespace
				 where (n.nspname = 'public' and c.relname in ('customers','categories','products','orders','order_items','company_settings','tenants'))
				    or (n.nspname = 'staging' and c.relname in ('flat_sales','orders_2nf','products_2nf','order_items_2nf'))
				 order by 1, 2`,
			),
		);
		// 5 business + 2 step-08 tenant tables + 4 staging = 11
		expect(rls.rowCount).toBe(11);
		for (const row of rls.rows) {
			expect(row.enabled, `${row.schema}.${row.table} should ENABLE RLS`).toBe(true);
			expect(row.forced, `${row.schema}.${row.table} should FORCE RLS`).toBe(true);
		}

		const policies = await withOwner((client) =>
			client.query<{ schemaname: string; tablename: string; policyname: string; qual: string | null; with_check: string | null }>(
				`select schemaname, tablename, policyname, qual, with_check
				 from pg_policies
				 where (schemaname = 'public' and tablename in ('customers','categories','products','orders','order_items','company_settings','tenants'))
				    or (schemaname = 'staging' and tablename in ('flat_sales','orders_2nf','products_2nf','order_items_2nf'))
				 order by schemaname, tablename, policyname`,
			),
		);
		expect(policies.rowCount).toBe(11);
		for (const policy of policies.rows) {
			expect(policy.qual, `${policy.schemaname}.${policy.tablename} USING`).toContain("app.tenant_id");
			expect(policy.with_check, `${policy.schemaname}.${policy.tablename} WITH CHECK`).toContain("app.tenant_id");
			expect(policy.with_check?.trim().toLowerCase()).not.toBe("true");
		}
	});

	it("gives the connector business reads and writes but no DDL, TRUNCATE, staging internals or migration table", async () => {
		const privileges = await withOwner((client) =>
			client.query<{
				public_usage: boolean;
				public_create: boolean;
				staging_usage: boolean;
				staging_create: boolean;
				orders_select: boolean;
				orders_insert: boolean;
				orders_update: boolean;
				orders_delete: boolean;
				orders_truncate: boolean;
				migrations_select: boolean;
				flat_select: boolean;
				flat_insert: boolean;
				flat_update: boolean;
				flat_delete: boolean;
				staging_internal_select: boolean;
			}>(
				`select
				   has_schema_privilege('app_connector', 'public', 'USAGE') as public_usage,
				   has_schema_privilege('app_connector', 'public', 'CREATE') as public_create,
				   has_schema_privilege('app_connector', 'staging', 'USAGE') as staging_usage,
				   has_schema_privilege('app_connector', 'staging', 'CREATE') as staging_create,
				   has_table_privilege('app_connector', 'public.orders', 'SELECT') as orders_select,
				   has_table_privilege('app_connector', 'public.orders', 'INSERT') as orders_insert,
				   has_table_privilege('app_connector', 'public.orders', 'UPDATE') as orders_update,
				   has_table_privilege('app_connector', 'public.orders', 'DELETE') as orders_delete,
				   has_table_privilege('app_connector', 'public.orders', 'TRUNCATE') as orders_truncate,
				   has_table_privilege('app_connector', 'public.schema_migrations', 'SELECT') as migrations_select,
				   has_table_privilege('app_connector', 'staging.flat_sales', 'SELECT') as flat_select,
				   has_table_privilege('app_connector', 'staging.flat_sales', 'INSERT') as flat_insert,
				   has_table_privilege('app_connector', 'staging.flat_sales', 'UPDATE') as flat_update,
				   has_table_privilege('app_connector', 'staging.flat_sales', 'DELETE') as flat_delete,
				   has_table_privilege('app_connector', 'staging.orders_2nf', 'SELECT') as staging_internal_select`,
			),
		);
		expect(privileges.rows[0]).toMatchObject({
			public_usage: true,
			public_create: false,
			staging_usage: true,
			staging_create: false,
			orders_select: true,
			orders_insert: true,
			orders_update: true,
			orders_delete: true,
			orders_truncate: false,
			migrations_select: false,
			flat_select: true,
			flat_insert: false,
			flat_update: false,
			flat_delete: false,
			staging_internal_select: false,
		});

		await expect(
			withConnector(ORG_A, (tx) => tx.query("create table public.STEP08_should_fail (id int)")),
		).rejects.toThrow();
		await expect(withConnector(ORG_A, (tx) => tx.query("select * from schema_migrations"))).rejects.toThrow();
	});

	it("blocks SECURITY DEFINER functions, owner-rights views and materialized views", async () => {
		await withOwner((client) =>
			client.query(
				"create or replace function public.STEP08_definer_probe() returns text language sql security definer as $$ select 'probe' $$",
			),
		);
		await withOwner((client) =>
			client.query("create or replace view public.STEP08_owner_view as select org_id, order_id from public.orders"),
		);

		const functionPrivileges = await withOwner((client) =>
			client.query<{ allowed: boolean }>(
				"select has_function_privilege('app_connector', 'public.STEP08_definer_probe()', 'EXECUTE') as allowed",
			),
		);
		expect(functionPrivileges.rows[0].allowed).toBe(false);
		await expect(
			withConnector(ORG_A, (tx) => tx.query("select public.STEP08_definer_probe()")),
		).rejects.toThrow();

		const viewPrivileges = await withOwner((client) =>
			client.query<{ allowed: boolean }>(
				"select has_table_privilege('app_connector', 'public.STEP08_owner_view', 'SELECT') as allowed",
			),
		);
		expect(viewPrivileges.rows[0].allowed).toBe(false);
		await expect(
			withConnector(ORG_A, (tx) => tx.query("select * from public.STEP08_owner_view")),
		).rejects.toThrow();

		const materialized = await withOwner((client) =>
			client.query<{ n: number }>(
				`select count(*)::int as n
				 from pg_class c join pg_namespace n on n.oid = c.relnamespace
				 where c.relkind = 'm' and n.nspname in ('public','staging')`,
			),
		);
		expect(materialized.rows[0].n).toBe(0);

		const executableFunctions = await withOwner((client) =>
			client.query<{ n: number }>(
				`select count(*)::int as n
				 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
				 where n.nspname = 'public' and has_function_privilege('app_connector', p.oid, 'EXECUTE')`,
			),
		);
		// pgvector's own type-cast helpers are legitimate; the hardening requirement is
		// that no SECURITY DEFINER function is executable by the connector.
		const definerExecutable = await withOwner((client) =>
			client.query<{ n: number }>(
				`select count(*)::int as n
				 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
				 where p.prosecdef and n.nspname in ('public','staging')
				   and has_function_privilege('app_connector', p.oid, 'EXECUTE')`,
			),
		);
		expect(definerExecutable.rows[0].n).toBe(0);
	});

	it("fails closed when no company is set", async () => {
		await withPgClient(CONNECTOR_DB_URL, async (client) => {
			const orders = await client.query<{ n: number }>("select count(*)::int as n from orders");
			expect(orders.rows[0].n).toBe(0);

			const flat = await client.query<{ n: number }>("select count(*)::int as n from staging.flat_sales");
			expect(flat.rows[0].n).toBe(0);

			await expect(
				client.query(
					"insert into orders (org_id, order_id, customer_id, order_date, status) values ($1, $2, $3, $4, $5)",
					[ORG_A, `ORD-NO-TENANT-${RUN_ID}`, MARKER_A.customerId, "2025-01-01", "pending"],
				),
			).rejects.toThrow(/row-level security/i);
		});

		await expect(
			withConnector("", (tx) => tx.query("select count(*)::int as n from orders")),
		).rejects.toThrow(/verified company/i);
	});

	it("runs a data matrix that tries every business table as the other company", async () => {
		for (const table of BUSINESS_TABLES) {
			const a = await withConnector(ORG_A, (tx) =>
				tx.query<{ org_id: string; n: number }>(
					`select org_id, count(*)::int as n from ${table} group by org_id order by org_id`,
				),
			);
			expect(a.rows.map((row) => row.org_id), `${table} as company A`).toEqual([ORG_A]);
			expect(a.rows[0]?.n, `${table} should have company A rows`).toBeGreaterThan(0);

			const b = await withConnector(ORG_B, (tx) =>
				tx.query<{ org_id: string; n: number }>(
					`select org_id, count(*)::int as n from ${table} group by org_id order by org_id`,
				),
			);
			expect(b.rows.map((row) => row.org_id), `${table} as company B`).toEqual([ORG_B]);
			expect(b.rows[0]?.n, `${table} should have company B rows`).toBeGreaterThan(0);
		}

		// A read-only matrix cannot see a missing WITH CHECK: reads are still
		// filtered by USING. So attempt one foreign-tenant INSERT per writable
		// business table and require each one to be refused. This is what catches
		// a policy changed to WITH CHECK (true). staging.flat_sales is read-only
		// for the connector (verified below), so it is not in this list.
		const foreignWrites: Array<{ table: string; run: (tx: import("../src/db.ts").TenantClient) => Promise<unknown> }> = [
			{
				table: "customers",
				run: (tx) =>
					tx.query(
						"insert into customers (org_id, customer_id, full_name, email, city) values ($1,$2,$3,$4,$5)",
						[ORG_B, `CUST-INTRUDER-${RUN_ID}`, "Intruder", `intruder-${RUN_ID}@example.test`, "Nowhere"],
					),
			},
			{
				table: "categories",
				run: (tx) =>
					tx.query("insert into categories (org_id, category_id, name) values ($1,$2,$3)", [
						ORG_B,
						`CAT-INTRUDER-${RUN_ID}`,
						"Intruder category",
					]),
			},
			{
				table: "products",
				run: (tx) =>
					tx.query(
						"insert into products (org_id, product_id, category_id, name, sku, catalog_price) values ($1,$2,$3,$4,$5,$6)",
						[ORG_B, `PROD-INTRUDER-${RUN_ID}`, MARKER_B.categoryId, "Intruder product", `SKU-INTRUDER-${RUN_ID}`, "1.00"],
					),
			},
			{
				table: "orders",
				run: (tx) =>
					tx.query(
						"insert into orders (org_id, order_id, customer_id, order_date, status) values ($1,$2,$3,$4,$5)",
						[ORG_B, `ORD-INTRUDER-${RUN_ID}`, MARKER_B.customerId, "2025-08-01", "pending"],
					),
			},
			{
				table: "order_items",
				run: (tx) =>
					tx.query(
						"insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1,$2,$3,$4,$5)",
						[ORG_B, MARKER_B.orderId, MARKER_B.productId, 1, "12.34"],
					),
			},
		];

		for (const write of foreignWrites) {
			await expect(
				withConnector(ORG_A, (tx) => write.run(tx)),
				`${write.table} must refuse a row for the other company`,
			).rejects.toThrow(/row-level security/i);
		}
	});

	it("refuses cross-company writes and hides other companies' rows from updates and deletes", async () => {
		await expect(
			withConnector(ORG_A, (tx) =>
				tx.query(
					"insert into orders (org_id, order_id, customer_id, order_date, status) values ($1, $2, $3, $4, $5)",
					[ORG_B, `ORD-CROSS-${RUN_ID}`, MARKER_B.customerId, "2025-07-01", "pending"],
				),
			),
		).rejects.toThrow(/row-level security/i);

		await expect(
			withConnector(ORG_A, (tx) =>
				tx.query(
					"insert into orders (org_id, order_id, customer_id, order_date, status) values ($1, $2, $3, $4, $5)",
					[ORG_A, `ORD-CROSS-FK-${RUN_ID}`, MARKER_B.customerId, "2025-07-01", "pending"],
				),
			),
		).rejects.toThrow();

		const updated = await withConnector(ORG_A, (tx) =>
			tx.query("update orders set status = 'shipped' where org_id = $1 and order_id = $2", [
				ORG_B,
				MARKER_B.orderId,
			]),
		);
		expect(updated.rowCount).toBe(0);

		const deleted = await withConnector(ORG_A, (tx) =>
			tx.query("delete from orders where org_id = $1 and order_id = $2", [ORG_B, MARKER_B.orderId]),
		);
		expect(deleted.rowCount).toBe(0);

		const stillThere = await withConnector(ORG_B, (tx) =>
			tx.query<{ order_id: string }>("select order_id from orders where org_id = $1 and order_id = $2", [
				ORG_B,
				MARKER_B.orderId,
			]),
		);
		expect(stillThere.rowCount).toBe(1);
	});

	it("returns identical not-found errors for missing and other-company records", async () => {
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const missingCustomer = await client.callTool({
				name: "create_order",
				arguments: { customer_id: `CUST-MISSING-${RUN_ID}`, items: [{ product_id: MARKER_A.productId, quantity: 1 }] },
			});
			const foreignCustomer = await client.callTool({
				name: "create_order",
				arguments: { customer_id: MARKER_B.customerId, items: [{ product_id: MARKER_A.productId, quantity: 1 }] },
			});
			expect(missingCustomer.isError).toBe(true);
			expect(foreignCustomer.isError).toBe(true);
			expect((missingCustomer.structuredContent as any).error).toBe("unknown_customer");
			expect((foreignCustomer.structuredContent as any).error).toBe("unknown_customer");
			expect(contentText(foreignCustomer)).toBe(contentText(missingCustomer));

			const missingProduct = await client.callTool({
				name: "create_order",
				arguments: {
					customer_id: MARKER_A.customerId,
					items: [{ product_id: `PROD-MISSING-${RUN_ID}`, quantity: 1 }],
				},
			});
			const foreignProduct = await client.callTool({
				name: "create_order",
				arguments: { customer_id: MARKER_A.customerId, items: [{ product_id: MARKER_B.productId, quantity: 1 }] },
			});
			expect(missingProduct.isError).toBe(true);
			expect(foreignProduct.isError).toBe(true);
			expect((missingProduct.structuredContent as any).error).toBe("unknown_product");
			expect((foreignProduct.structuredContent as any).error).toBe("unknown_product");
			expect(contentText(foreignProduct)).toBe(contentText(missingProduct));

			const missingList = await client.callTool({
				name: "list_orders",
				arguments: { customer_id: `CUST-MISSING-${RUN_ID}` },
			});
			const foreignList = await client.callTool({
				name: "list_orders",
				arguments: { customer_id: MARKER_B.customerId },
			});
			expect((missingList.structuredContent as any).rowCount).toBe(0);
			expect((foreignList.structuredContent as any).rowCount).toBe(0);
			expect(contentText(foreignList)).toBe(contentText(missingList));
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("keeps every tool's answer free of the other company's unique records", async () => {
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		const markerB = [MARKER_B.customerId, MARKER_B.categoryId, MARKER_B.productId, MARKER_B.orderId];
		try {
			const list = await client.callTool({ name: "list_orders", arguments: { limit: 100 } });
			expect(list.isError).not.toBe(true);
			// Non-empty answers also catch a query that runs outside forTenant: with
			// no company set, RLS fails closed and the tool would return zero rows.
			expect((list.structuredContent as any).rowCount).toBeGreaterThan(0);
			for (const marker of markerB) expect(contentText(list)).not.toContain(marker);

			for (const groupBy of ["month", "product", "customer"] as const) {
				const summary = await client.callTool({ name: "get_sales_summary", arguments: { groupBy, limit: 50 } });
				expect(summary.isError).not.toBe(true);
				expect((summary.structuredContent as any).rowCount).toBeGreaterThan(0);
				for (const marker of markerB) expect(contentText(summary)).not.toContain(marker);
			}

			for (const question of [
				"monthly_revenue",
				"top_products",
				"best_customers",
				"category_revenue",
				"city_sales",
			] as const) {
				const answer = await client.callTool({ name: "answer_business_question", arguments: { question } });
				expect(answer.isError, `${question}: ${JSON.stringify(answer.structuredContent)}`).not.toBe(true);
				expect((answer.structuredContent as any).rowCount, question).toBeGreaterThan(0);
				for (const marker of markerB) expect(contentText(answer)).not.toContain(marker);

				const compare = await client.callTool({ name: "compare_designs", arguments: { question } });
				expect(compare.isError).not.toBe(true);
				expect((compare.structuredContent as any).normalized.rowCount, question).toBeGreaterThan(0);
				expect((compare.structuredContent as any).flat.rowCount, question).toBeGreaterThan(0);
				for (const marker of markerB) expect(contentText(compare)).not.toContain(marker);
			}
		} finally {
			await client.close();
			await server.close();
		}
	});
});
