import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withPgClient } from "../src/db.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ORG_ID = "demo-org";

function loadDatabaseUrl(): string {
	if (process.env.MIGRATION_DATABASE_URL?.trim()) return process.env.MIGRATION_DATABASE_URL.trim();
	if (process.env.DATABASE_URL?.trim()) return process.env.DATABASE_URL.trim();
	const devVarsPath = path.resolve(__dirname, "..", ".dev.vars");
	if (fs.existsSync(devVarsPath)) {
		const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq === -1) continue;
			const key = trimmed.slice(0, eq).trim();
			const value = trimmed.slice(eq + 1).trim();
			if (key === "MIGRATION_DATABASE_URL" && value) return value;
		}
	}
	throw new Error(
		"MIGRATION_DATABASE_URL is not set. Set it in your environment or step-09-semantic-search-pgvector/.dev.vars.",
	);
}

function parseTargetOrgId(): string {
	const args = process.argv.slice(2);
	const flagIdx = args.indexOf("--org");
	const fromFlag = flagIdx >= 0 ? args[flagIdx + 1]?.trim() : "";
	const orgId = fromFlag || process.env.SEED_ORG_ID?.trim() || "";
	if (!orgId) {
		throw new Error("Provide a target organization ID with --org <orgId> or SEED_ORG_ID=<orgId>.");
	}
	if (orgId === DEMO_ORG_ID) {
		throw new Error("Target orgId cannot be 'demo-org'; pass your own organization ID.");
	}
	return orgId;
}

/**
 * Idempotently copy demo-org sample sales data into the specified organization.
 * Safe to run multiple times without creating duplicate rows.
 */
export async function seedOrgFromDemo(connectionString: string, targetOrgId: string): Promise<Record<string, number>> {
	if (!targetOrgId.trim()) throw new Error("targetOrgId must be non-empty");
	return withPgClient(connectionString, async (client) => {
		await client.query("begin");
		try {
			// Set the company for this transaction just like forTenant does, so the
			// seed script follows the same rule as the Worker. The owner role can
			// still read the demo-org source rows; the Worker's app_connector role
			// never gets this owner connection.
			await client.query("select set_config('app.tenant_id', $1, true)", [targetOrgId]);

			// Copy staging.flat_sales rows with deterministic new row_ids so compare_designs works per org.
			const flatRes = await client.query(
				`
				insert into staging.flat_sales (
					row_id, org_id, order_id, order_date, order_status,
					customer_id, customer_name, customer_email, customer_city,
					product_ids, product_names, category_ids, category_names,
					quantities, unit_prices, catalog_prices
				)
				select
					(select coalesce(max(row_id), 0) from staging.flat_sales) + row_number() over (order by f.row_id),
					$1, f.order_id, f.order_date, f.order_status,
					f.customer_id, f.customer_name, f.customer_email, f.customer_city,
					f.product_ids, f.product_names, f.category_ids, f.category_names,
					f.quantities, f.unit_prices, f.catalog_prices
				from staging.flat_sales f
				where f.org_id = $2
				  and not exists (
						select 1 from staging.flat_sales existing
						where existing.org_id = $1 and existing.order_id = f.order_id and existing.product_ids = f.product_ids
				  )
				`,
				[targetOrgId, DEMO_ORG_ID],
			);

			const customersRes = await client.query(
				`
				insert into customers (org_id, customer_id, full_name, email, city)
				select $1, customer_id, full_name, email, city
				from customers
				where org_id = $2
				on conflict (org_id, customer_id) do nothing
				`,
				[targetOrgId, DEMO_ORG_ID],
			);

			const categoriesRes = await client.query(
				`
				insert into categories (org_id, category_id, name)
				select $1, category_id, name
				from categories
				where org_id = $2
				on conflict (org_id, category_id) do nothing
				`,
				[targetOrgId, DEMO_ORG_ID],
			);

			const productsRes = await client.query(
				`
				insert into products (org_id, product_id, category_id, name, sku, catalog_price, description)
				select $1, product_id, category_id, name, sku, catalog_price, description
				from products
				where org_id = $2
				on conflict (org_id, product_id) do nothing
				`,
				[targetOrgId, DEMO_ORG_ID],
			);

			const ordersRes = await client.query(
				`
				insert into orders (org_id, order_id, customer_id, order_date, status)
				select $1, order_id, customer_id, order_date, status
				from orders
				where org_id = $2
				on conflict (org_id, order_id) do nothing
				`,
				[targetOrgId, DEMO_ORG_ID],
			);

			const itemsRes = await client.query(
				`
				insert into order_items (org_id, order_id, product_id, quantity, unit_price)
				select $1, order_id, product_id, quantity, unit_price
				from order_items
				where org_id = $2
				on conflict (org_id, order_id, product_id) do nothing
				`,
				[targetOrgId, DEMO_ORG_ID],
			);

			await client.query("commit");
			return {
				flat_sales: flatRes.rowCount ?? 0,
				customers: customersRes.rowCount ?? 0,
				categories: categoriesRes.rowCount ?? 0,
				products: productsRes.rowCount ?? 0,
				orders: ordersRes.rowCount ?? 0,
				order_items: itemsRes.rowCount ?? 0,
			};
		} catch (err) {
			await client.query("rollback").catch(() => undefined);
			throw err;
		}
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const orgId = parseTargetOrgId();
	seedOrgFromDemo(loadDatabaseUrl(), orgId)
		.then((counts) => {
			console.log(`Seeded org "${orgId}" from "${DEMO_ORG_ID}":`, JSON.stringify(counts));
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
