import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPgClient } from "../../src/db.ts";
import { runMigrations } from "../../scripts/migrate.ts";
import { seedOrgFromDemo } from "../../scripts/seed.ts";
import { deterministicEmbed, formatVectorForPg } from "../../src/embeddings.ts";
import {
	CONNECTOR_DB_URL,
	DB_READY,
	DEDICATED_CONNECTOR_DB_URL,
	DEDICATED_DB_READY,
	DEDICATED_OWNER_DB_URL,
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
	makeTenantContext,
	withConnector,
	withOwner,
} from "../helpers.ts";

const DEDICATED_ORG = `org-dedicated-${RUN_ID}`;
const DEDICATED_MARKER = {
	customerId: `CUST-D-${RUN_ID}`,
	categoryId: `CAT-D-${RUN_ID}`,
	productId: `PROD-D-${RUN_ID}`,
	orderId: `ORD-D-${RUN_ID}`,
};

/** Insert a policy with one deterministic-embedded passage per line. */
async function seedPolicy(url: string, orgId: string, documentId: string, title: string, lines: string[]): Promise<void> {
	await withPgClient(url, async (client) => {
		await client.query("begin");
		try {
			await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
			await client.query(
				`insert into policy_documents (org_id, document_id, title, updated_at) values ($1,$2,$3,now())
				 on conflict (org_id, document_id) do update set title = excluded.title, updated_at = now()`,
				[orgId, documentId, title],
			);
			await client.query("delete from policy_passages where org_id = $1 and document_id = $2", [orgId, documentId]);
			for (const [idx, text] of lines.entries()) {
				await client.query(
					`insert into policy_passages (org_id, document_id, line, content, embedding) values ($1,$2,$3,$4,$5::vector)`,
					[orgId, documentId, idx + 1, text, formatVectorForPg(deterministicEmbed(text))],
				);
			}
			await client.query("commit");
		} catch (err) {
			await client.query("rollback").catch(() => undefined);
			throw err;
		}
	});
}

describe.skipIf(!DB_READY)("Step 08 cross-tenant isolation (shared DB)", () => {
	beforeAll(async () => {
		await runMigrations(OWNER_DB_URL);
		await seedOrgFromDemo(OWNER_DB_URL, ORG_A);
		await seedOrgFromDemo(OWNER_DB_URL, ORG_B);
		await insertMarkerRows(ORG_A, MARKER_A);
		await insertMarkerRows(ORG_B, MARKER_B);
	}, 120_000);

	afterAll(async () => {
		await cleanupOrgs([ORG_A, ORG_B, DEDICATED_ORG]);
	}, 120_000);

	it("company A cannot read company B records via tools or guessed IDs", async () => {
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const listed = await client.callTool({ name: "list_orders", arguments: { limit: 100 } });
			expect(listed.isError).not.toBe(true);
			const text = contentText(listed);
			expect(text).toContain(MARKER_A.orderId);
			expect(text).not.toContain(MARKER_B.orderId);
			expect(text).not.toContain(MARKER_B.customerId);

			const guessed = await client.callTool({ name: "list_orders", arguments: { customer_id: MARKER_B.customerId } });
			expect(guessed.isError).not.toBe(true);
			expect((guessed.structuredContent as any).rowCount).toBe(0);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("company A and company B read only their own seeded customers, products and orders", async () => {
		const a = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		const b = await connectTool({ orgId: ORG_B, userId: "user-b", role: "admin" });
		try {
			const aCustomers = await a.client.callTool({ name: "list_customers", arguments: { limit: 100 } });
			const aProducts = await a.client.callTool({ name: "list_products", arguments: { limit: 100 } });
			expect(aCustomers.isError).not.toBe(true);
			expect(aProducts.isError).not.toBe(true);
			expect((aCustomers.structuredContent as any).customers).toEqual(
				expect.arrayContaining([expect.objectContaining({ customer_id: MARKER_A.customerId })]),
			);
			expect((aProducts.structuredContent as any).products).toEqual(
				expect.arrayContaining([expect.objectContaining({ product_id: MARKER_A.productId })]),
			);
			expect(contentText(aCustomers)).not.toContain(MARKER_B.customerId);
			expect(contentText(aProducts)).not.toContain(MARKER_B.productId);

			const bCustomers = await b.client.callTool({ name: "list_customers", arguments: { limit: 100 } });
			const bProducts = await b.client.callTool({ name: "list_products", arguments: { limit: 100 } });
			expect(bCustomers.isError).not.toBe(true);
			expect(bProducts.isError).not.toBe(true);
			expect((bCustomers.structuredContent as any).customers).toEqual(
				expect.arrayContaining([expect.objectContaining({ customer_id: MARKER_B.customerId })]),
			);
			expect((bProducts.structuredContent as any).products).toEqual(
				expect.arrayContaining([expect.objectContaining({ product_id: MARKER_B.productId })]),
			);
			expect(contentText(bCustomers)).not.toContain(MARKER_A.customerId);
			expect(contentText(bProducts)).not.toContain(MARKER_A.productId);

			for (const [tool, args, key, id] of [
				["get_customer", { customer_id: MARKER_A.customerId }, "customer", MARKER_A.customerId],
				["get_product", { product_id: MARKER_A.productId }, "product", MARKER_A.productId],
				["get_order", { order_id: MARKER_A.orderId }, "order", MARKER_A.orderId],
			] as const) {
				const own = await a.client.callTool({ name: tool, arguments: args as Record<string, unknown> });
				expect(own.isError, `company A can read its own ${key}`).not.toBe(true);
				expect((own.structuredContent as any).ok).toBe(true);
				expect(JSON.stringify(own.structuredContent)).toContain(id);
			}
			for (const [tool, args, key, id] of [
				["get_customer", { customer_id: MARKER_B.customerId }, "customer", MARKER_B.customerId],
				["get_product", { product_id: MARKER_B.productId }, "product", MARKER_B.productId],
				["get_order", { order_id: MARKER_B.orderId }, "order", MARKER_B.orderId],
			] as const) {
				const own = await b.client.callTool({ name: tool, arguments: args as Record<string, unknown> });
				expect(own.isError, `company B can read its own ${key}`).not.toBe(true);
				expect((own.structuredContent as any).ok).toBe(true);
				expect(JSON.stringify(own.structuredContent)).toContain(id);
			}
		} finally {
			await a.client.close(); await a.server.close();
			await b.client.close(); await b.server.close();
		}
	});

	it("guessed cross-tenant IDs and tenant-selector inputs cannot expose or switch tenants", async () => {
		const a = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		const b = await connectTool({ orgId: ORG_B, userId: "user-b", role: "admin" });
		try {
			const aGuessesB: Array<{ name: string; arguments: Record<string, unknown> }> = [
				{ name: "get_customer", arguments: { customer_id: MARKER_B.customerId } },
				{ name: "get_product", arguments: { product_id: MARKER_B.productId } },
				{ name: "get_order", arguments: { order_id: MARKER_B.orderId } },
			];
			const bGuessesA: Array<{ name: string; arguments: Record<string, unknown> }> = [
				{ name: "get_customer", arguments: { customer_id: MARKER_A.customerId } },
				{ name: "get_product", arguments: { product_id: MARKER_A.productId } },
				{ name: "get_order", arguments: { order_id: MARKER_A.orderId } },
			];
			for (const attempt of aGuessesB) {
				const denied = await a.client.callTool(attempt);
				expect(denied.isError, `company A ${attempt.name} refuses company B's ID`).toBe(true);
				expect((denied.structuredContent as any).error).toBe("not_found");
			}
			for (const attempt of bGuessesA) {
				const denied = await b.client.callTool(attempt);
				expect(denied.isError, `company B ${attempt.name} refuses company A's ID`).toBe(true);
				expect((denied.structuredContent as any).error).toBe("not_found");
			}

			const selectorAttempts: Array<{ name: string; arguments: Record<string, unknown> }> = [
				{ name: "list_customers", arguments: { org_id: ORG_B } },
				{ name: "list_products", arguments: { company_id: ORG_B } },
				{ name: "get_customer", arguments: { customer_id: MARKER_A.customerId, org_id: ORG_B } },
				{ name: "get_product", arguments: { product_id: MARKER_A.productId, user_id: "user-b" } },
				{ name: "get_order", arguments: { order_id: MARKER_A.orderId, org_id: ORG_B, user_id: "user-b" } },
			];
			for (const attempt of selectorAttempts) {
				const rejected = await a.client.callTool(attempt);
				expect(rejected.isError, `${attempt.name} rejects tenant/user selectors`).toBe(true);
			}
		} finally {
			await a.client.close(); await a.server.close();
			await b.client.close(); await b.server.close();
		}
	});

	it("tool inputs cannot smuggle org_id/user_id", async () => {
		const { client, server } = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const bad = await client.callTool({ name: "list_orders", arguments: { org_id: ORG_B, limit: 10 } as any });
			expect(bad.isError).toBe(true);
			const badSettings = await client.callTool({ name: "get_company_settings", arguments: { org_id: ORG_B } as any });
			expect(badSettings.isError).toBe(true);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("company settings are isolated per tenant and cached by tenant key", async () => {
		const a = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		const b = await connectTool({ orgId: ORG_B, userId: "user-b", role: "admin" });
		try {
			const aSet = await a.client.callTool({ name: "update_company_settings", arguments: { company_name: "Alpha", currency: "USD", sales_threshold: 11 } });
			expect(aSet.isError).not.toBe(true);
			const bSet = await b.client.callTool({ name: "update_company_settings", arguments: { company_name: "Beta", currency: "PKR", sales_threshold: 22 } });
			expect(bSet.isError).not.toBe(true);

			const aGet = await a.client.callTool({ name: "get_company_settings", arguments: {} });
			const bGet = await b.client.callTool({ name: "get_company_settings", arguments: {} });
			expect((aGet.structuredContent as any).settings.companyName).toBe("Alpha");
			expect((bGet.structuredContent as any).settings.companyName).toBe("Beta");
			expect((aGet.structuredContent as any).settings.currency).toBe("USD");
			expect((bGet.structuredContent as any).settings.currency).toBe("PKR");
		} finally {
			await a.client.close(); await a.server.close();
			await b.client.close(); await b.server.close();
		}
	});

	it("member cannot use admin-only company tools; admin can", async () => {
		const member = await connectTool({ orgId: ORG_A, userId: "member-a", role: "member" });
		const admin = await connectTool({ orgId: ORG_A, userId: "admin-a", role: "admin" });
		try {
			const denied = await member.client.callTool({ name: "update_company_settings", arguments: { currency: "EUR" } });
			expect(denied.isError).toBe(true);
			expect((denied.structuredContent as any).error).toBe("forbidden");

			const ok = await admin.client.callTool({ name: "update_company_settings", arguments: { currency: "EUR" } });
			expect(ok.isError).not.toBe(true);
		} finally {
			await member.client.close(); await member.server.close();
			await admin.client.close(); await admin.server.close();
		}
	});

	it("no-company context fails closed", async () => {
		const { client, server } = await connectTool({ orgId: "unknown", userId: "user-a", role: "none" } as any);
		try {
			const attempts: Array<{ name: string; arguments: Record<string, unknown> }> = [
				{ name: "list_orders", arguments: {} },
				{ name: "list_customers", arguments: {} },
				{ name: "list_products", arguments: {} },
				{ name: "get_customer", arguments: { customer_id: MARKER_A.customerId } },
				{ name: "get_product", arguments: { product_id: MARKER_A.productId } },
				{ name: "get_order", arguments: { order_id: MARKER_A.orderId } },
			];
			for (const attempt of attempts) {
				const res = await client.callTool(attempt);
				expect(res.isError, `${attempt.name} fails without tenant context`).toBe(true);
				expect((res.structuredContent as any).error).toBe("forbidden");
			}
		} finally {
			await client.close(); await server.close();
		}
	});

	it("direct SQL cannot read another tenant and RLS blocks missing tenant", async () => {
		const aRows = await withConnector(ORG_A, (tx) => tx.query("select order_id from orders order by order_id"));
		expect(aRows.rows.some((r: any) => r.order_id === MARKER_B.orderId)).toBe(false);
		await expect(withConnector("" as any, (tx) => tx.query("select 1"))).rejects.toThrow();
	});

	it("policy search returns only the signed-in company's cited passages", async () => {
		await seedPolicy(OWNER_DB_URL, ORG_A, "discount-policy", "Discount Policy", [
			"Company Alpha allows at most 5 percent discount for new customers.",
		]);
		await seedPolicy(OWNER_DB_URL, ORG_B, "discount-policy", "Discount Policy", [
			"Company Beta allows at most 15 percent discount for new customers.",
		]);
		const a = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		const b = await connectTool({ orgId: ORG_B, userId: "user-b", role: "admin" });
		try {
			const aResult = await a.client.callTool({ name: "search_sales_policy", arguments: { query: "What discount can a new customer get?" } });
			const bResult = await b.client.callTool({ name: "search_sales_policy", arguments: { query: "What discount can a new customer get?" } });
			expect(aResult.isError).not.toBe(true);
			expect(bResult.isError).not.toBe(true);
			// Use the full phrase: "5 percent" is a substring of "15 percent".
			expect(contentText(aResult)).toContain("at most 5 percent");
			expect(contentText(aResult)).not.toContain("at most 15 percent");
			expect(contentText(bResult)).toContain("at most 15 percent");
			expect(contentText(bResult)).not.toContain("at most 5 percent");
			const passages = (aResult.structuredContent as any).passages as Array<{ orgId: string; documentId: string; line: number }>;
			expect(passages.every((p) => p.orgId === ORG_A && p.documentId === "discount-policy" && p.line === 1)).toBe(true);

			const abstained = await a.client.callTool({ name: "search_sales_policy", arguments: { query: "Do you charter private jets?" } });
			expect((abstained.structuredContent as any).abstained).toBe(true);
		} finally {
			await a.client.close(); await a.server.close();
			await b.client.close(); await b.server.close();
		}
	});

	it("forced RLS hides policy rows from the connector without a tenant and from a guessed org", async () => {
		const { rows } = await withPgClient(CONNECTOR_DB_URL, (client) => client.query("select content from policy_passages"));
		expect(rows).toHaveLength(0);
		const guessed = await withConnector(ORG_A, (tx) =>
			tx.query("select content from policy_passages where org_id = $1", [ORG_B]),
		);
		expect(guessed.rows).toHaveLength(0);
	});

	it("add_policy_document replaces a document atomically and refuses members", async () => {
		const admin = await connectTool({ orgId: ORG_A, userId: "admin-a", role: "admin" });
		const member = await connectTool({ orgId: ORG_A, userId: "member-a", role: "member" });
		try {
			const first = await admin.client.callTool({
				name: "add_policy_document",
				arguments: { document_id: "returns-policy", title: "Returns", content: "Unused items return within 14 days.\nOpened items need a defect." },
			});
			expect(first.isError).not.toBe(true);
			expect((first.structuredContent as any).passageCount).toBe(2);

			const replaced = await admin.client.callTool({
				name: "add_policy_document",
				arguments: { document_id: "returns-policy", title: "Returns", content: "Unused items return within 30 days only." },
			});
			expect((replaced.structuredContent as any).passageCount).toBe(1);
			const after = await withConnector(ORG_A, (tx) => tx.query("select content from policy_passages where document_id = 'returns-policy'"));
			expect(after.rows).toHaveLength(1);
			expect(after.rows[0]?.content).not.toContain("14 days");

			const denied = await member.client.callTool({
				name: "add_policy_document",
				arguments: { document_id: "returns-policy", title: "Returns", content: "Member attempt." },
			});
			expect(denied.isError).toBe(true);
			expect((denied.structuredContent as any).error).toBe("forbidden");
		} finally {
			await admin.client.close(); await admin.server.close();
			await member.client.close(); await member.server.close();
		}
	});

	it("find_products returns only the signed-in company's semantically matched products", async () => {
		await withConnector(ORG_A, async (tx) => {
			await tx.query("update products set description = $2, description_embedding = $3::vector where product_id = $1", [
				MARKER_A.productId,
				"An insulated cooler for keeping vaccines cold during delivery.",
				formatVectorForPg(deterministicEmbed("An insulated cooler for keeping vaccines cold during delivery.")),
			]);
		});
		await withConnector(ORG_B, async (tx) => {
			await tx.query("update products set description = $2, description_embedding = $3::vector where product_id = $1", [
				MARKER_B.productId,
				"A paper bag for packing retail orders.",
				formatVectorForPg(deterministicEmbed("A paper bag for packing retail orders.")),
			]);
		});
		const a = await connectTool({ orgId: ORG_A, userId: "user-a", role: "admin" });
		try {
			const result = await a.client.callTool({ name: "find_products", arguments: { query: "something for keeping vaccines cold" } });
			expect(result.isError).not.toBe(true);
			const products = (result.structuredContent as any).products as Array<{ productId: string }>;
			expect(products.map((p) => p.productId)).toContain(MARKER_A.productId);
			expect(products.map((p) => p.productId)).not.toContain(MARKER_B.productId);
		} finally {
			await a.client.close(); await a.server.close();
		}
	});
});

describe.skipIf(!DEDICATED_DB_READY)("Step 08 dedicated DB routing and isolation", () => {
	beforeAll(async () => {
		await runMigrations(OWNER_DB_URL);
		await runMigrations(DEDICATED_OWNER_DB_URL);
		await seedOrgFromDemo(OWNER_DB_URL, ORG_A);
		await seedOrgFromDemo(DEDICATED_OWNER_DB_URL, DEDICATED_ORG);
		await insertMarkerRows(ORG_A, MARKER_A);
		// seed marker into dedicated DB directly
		await withPgClient(DEDICATED_OWNER_DB_URL, async (client) => {
			await client.query("begin");
			await client.query("select set_config('app.tenant_id', $1, true)", [DEDICATED_ORG]);
			await client.query("insert into tenants (org_id, tier) values ($1, 'dedicated') on conflict (org_id) do nothing", [DEDICATED_ORG]);
			await client.query("insert into customers (org_id,customer_id,full_name,email,city) values ($1,$2,$3,$4,$5) on conflict do nothing", [DEDICATED_ORG, DEDICATED_MARKER.customerId, "Dedicated User", "d@example.com", "Lahore"]);
			await client.query("insert into categories (org_id,category_id,name) values ($1,$2,$3) on conflict do nothing", [DEDICATED_ORG, DEDICATED_MARKER.categoryId, "Dedicated Cat"]);
			await client.query("insert into products (org_id,product_id,category_id,name,sku,catalog_price) values ($1,$2,$3,$4,$5,$6) on conflict do nothing", [DEDICATED_ORG, DEDICATED_MARKER.productId, DEDICATED_MARKER.categoryId, "Dedicated Product", "DED-1", "99.00"]);
			await client.query("insert into orders (org_id,order_id,customer_id,order_date,status) values ($1,$2,$3,$4::date,$5) on conflict do nothing", [DEDICATED_ORG, DEDICATED_MARKER.orderId, DEDICATED_MARKER.customerId, "2026-12-01", "paid"]);
			await client.query("insert into order_items (org_id,order_id,product_id,quantity,unit_price) values ($1,$2,$3,$4,$5) on conflict do nothing", [DEDICATED_ORG, DEDICATED_MARKER.orderId, DEDICATED_MARKER.productId, 2, "99.00"]);
			await client.query("commit");
		});
	}, 120_000);

	afterAll(async () => {
		await cleanupOrgs([ORG_A, ORG_B]);
		await withPgClient(DEDICATED_OWNER_DB_URL, async (client) => {
			await client.query("delete from order_items where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from orders where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from products where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from categories where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from customers where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from policy_passages where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from policy_documents where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from company_settings where org_id=$1", [DEDICATED_ORG]);
			await client.query("delete from tenants where org_id=$1", [DEDICATED_ORG]);
		}).catch(() => undefined);
	}, 120_000);

	it("routes dedicated tenant to dedicated DB and keeps shared tenant on shared DB", async () => {
		const shared = await connectTool(makeTenantContext({ orgId: ORG_A, userId: "user-a", role: "admin", tier: "shared", requestId: "req-shared" }));
		const dedicated = await connectTool(makeTenantContext({ orgId: DEDICATED_ORG, userId: "user-d", role: "admin", tier: "dedicated", requestId: "req-ded" }), { dedicatedConnectionStrings: { [DEDICATED_ORG]: DEDICATED_CONNECTOR_DB_URL } });
		try {
			const sharedList = await shared.client.callTool({ name: "list_orders", arguments: { limit: 100 } });
			const dedicatedList = await dedicated.client.callTool({ name: "list_orders", arguments: { limit: 100 } });
			expect(contentText(sharedList)).toContain(MARKER_A.orderId);
			expect(contentText(sharedList)).not.toContain(DEDICATED_MARKER.orderId);
			expect(contentText(dedicatedList)).toContain(DEDICATED_MARKER.orderId);
			expect(contentText(dedicatedList)).not.toContain(MARKER_A.orderId);
		} finally {
			await shared.client.close(); await shared.server.close();
			await dedicated.client.close(); await dedicated.server.close();
		}
	});

	it("routes dedicated-tenant record reads to the dedicated DB with RLS", async () => {
		const shared = await connectTool(makeTenantContext({ orgId: ORG_A, userId: "user-a", role: "admin", tier: "shared", requestId: "req-shared-read" }));
		const dedicated = await connectTool(makeTenantContext({ orgId: DEDICATED_ORG, userId: "user-d", role: "admin", tier: "dedicated", requestId: "req-ded-read" }), { dedicatedConnectionStrings: { [DEDICATED_ORG]: DEDICATED_CONNECTOR_DB_URL } });
		try {
			const dedicatedCustomers = await dedicated.client.callTool({ name: "list_customers", arguments: { limit: 100 } });
			const dedicatedProducts = await dedicated.client.callTool({ name: "list_products", arguments: { limit: 100 } });
			expect(dedicatedCustomers.isError).not.toBe(true);
			expect(dedicatedProducts.isError).not.toBe(true);
			expect(contentText(dedicatedCustomers)).toContain(DEDICATED_MARKER.customerId);
			expect(contentText(dedicatedProducts)).toContain(DEDICATED_MARKER.productId);
			expect(contentText(dedicatedCustomers)).not.toContain(MARKER_A.customerId);
			expect(contentText(dedicatedProducts)).not.toContain(MARKER_A.productId);

			const sharedCustomers = await shared.client.callTool({ name: "list_customers", arguments: { limit: 100 } });
			expect(sharedCustomers.isError).not.toBe(true);
			expect(contentText(sharedCustomers)).toContain(MARKER_A.customerId);
			expect(contentText(sharedCustomers)).not.toContain(DEDICATED_MARKER.customerId);

			const guessed = await dedicated.client.callTool({ name: "get_customer", arguments: { customer_id: MARKER_A.customerId } });
			expect(guessed.isError).toBe(true);
			expect((guessed.structuredContent as any).error).toBe("not_found");
		} finally {
			await shared.client.close(); await shared.server.close();
			await dedicated.client.close(); await dedicated.server.close();
		}
	});

	it("dedicated routing fails closed when mapping is missing", async () => {
		const { client, server } = await connectTool(makeTenantContext({ orgId: DEDICATED_ORG, userId: "user-d", role: "admin", tier: "dedicated", requestId: "req-missing" }), { dedicatedConnectionStrings: {} });
		try {
			const res = await client.callTool({ name: "list_orders", arguments: { limit: 10 } });
			expect(res.isError).toBe(true);
		} finally {
			await client.close(); await server.close();
		}
	});

	it("dedicated-tier policy passages are isolated from shared-tier passages", async () => {
		await seedPolicy(OWNER_DB_URL, ORG_A, "credit-terms", "Credit Terms", [
			"Shared company Alpha allows Net 45 invoice terms.",
		]);
		await seedPolicy(DEDICATED_OWNER_DB_URL, DEDICATED_ORG, "credit-terms", "Credit Terms", [
			"Dedicated company Delta allows Net 10 invoice terms.",
		]);
		const shared = await connectTool(makeTenantContext({ orgId: ORG_A, userId: "user-a", role: "admin", tier: "shared", requestId: "req-shared-policy" }));
		const dedicated = await connectTool(makeTenantContext({ orgId: DEDICATED_ORG, userId: "user-d", role: "admin", tier: "dedicated", requestId: "req-ded-policy" }), { dedicatedConnectionStrings: { [DEDICATED_ORG]: DEDICATED_CONNECTOR_DB_URL } });
		try {
			const sharedResult = await shared.client.callTool({ name: "search_sales_policy", arguments: { query: "What are the invoice payment terms?" } });
			const dedicatedResult = await dedicated.client.callTool({ name: "search_sales_policy", arguments: { query: "What are the invoice payment terms?" } });
			expect(contentText(sharedResult)).toContain("Net 45");
			expect(contentText(sharedResult)).not.toContain("Net 10");
			expect(contentText(dedicatedResult)).toContain("Net 10");
			expect(contentText(dedicatedResult)).not.toContain("Net 45");
		} finally {
			await shared.client.close(); await shared.server.close();
			await dedicated.client.close(); await dedicated.server.close();
		}
	});
});
