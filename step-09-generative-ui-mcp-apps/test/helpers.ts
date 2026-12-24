import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { withTenantTransaction, withPgClient } from "../src/db.ts";
import { createServer } from "../src/server.ts";
import { DETERMINISTIC_ENV } from "../src/policy-data.ts";
import type { TenantContext } from "../src/tenant.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STEP_DIR = path.resolve(__dirname, "..");

function readDevVar(name: string): string {
	const fromEnv = process.env[name]?.trim();
	if (fromEnv) return fromEnv;

	const devVarsPath = path.join(STEP_DIR, ".dev.vars");
	if (!fs.existsSync(devVarsPath)) return "";
	for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).trim() === name) return trimmed.slice(eq + 1).trim();
	}
	return "";
}

/** Owner role: migrations, seed, test setup and cleanup. Never bound in the Worker. */
export const OWNER_DB_URL =
	process.env.TEST_OWNER_DATABASE_URL?.trim() || readDevVar("MIGRATION_DATABASE_URL");
/** Connector role: the same role the Worker uses through Hyperdrive. */
export const CONNECTOR_DB_URL =
	process.env.TEST_DATABASE_URL?.trim() || readDevVar("DEV_DATABASE_URL");
export const DEDICATED_OWNER_DB_URL =
	process.env.TEST_DEDICATED_OWNER_DATABASE_URL?.trim() || readDevVar("DEDICATED_MIGRATION_DATABASE_URL");
export const DEDICATED_CONNECTOR_DB_URL =
	process.env.TEST_DEDICATED_CONNECTOR_DATABASE_URL?.trim() || readDevVar("DEDICATED_DEV_DATABASE_URL");
export const DEDICATED_DB_READY = Boolean(OWNER_DB_URL && CONNECTOR_DB_URL && DEDICATED_OWNER_DB_URL && DEDICATED_CONNECTOR_DB_URL);
export const DB_READY = Boolean(OWNER_DB_URL && CONNECTOR_DB_URL);

export const RUN_ID = crypto.randomUUID().slice(0, 8);
export const ORG_A = `STEP08-a-${RUN_ID}`;
export const ORG_B = `STEP08-b-${RUN_ID}`;

export interface MarkerRows {
	customerId: string;
	categoryId: string;
	productId: string;
	orderId: string;
}

export const MARKER_A: MarkerRows = {
	customerId: `CUST-A-${RUN_ID}`,
	categoryId: `CAT-A-${RUN_ID}`,
	productId: `PROD-A-${RUN_ID}`,
	orderId: `ORD-A-${RUN_ID}`,
};

export const MARKER_B: MarkerRows = {
	customerId: `CUST-B-${RUN_ID}`,
	categoryId: `CAT-B-${RUN_ID}`,
	productId: `PROD-B-${RUN_ID}`,
	orderId: `ORD-B-${RUN_ID}`,
};

export async function withOwner<T>(fn: (client: import("pg").Client) => Promise<T>): Promise<T> {
	return withPgClient(OWNER_DB_URL, fn);
}

export function makeTenantContext(overrides: Partial<TenantContext> & Pick<TenantContext, "orgId">): TenantContext {
	return {
		orgId: overrides.orgId,
		userId: overrides.userId ?? "user-test",
		role: overrides.role ?? "member",
		tier: overrides.tier ?? "shared",
		requestId: overrides.requestId ?? "req-test",
	};
}

/** Run a query as the connector role with the company set for one transaction. */
export async function withConnector<T>(
	orgId: string,
	fn: (tx: import("../src/db.ts").TenantClient) => Promise<T>,
	options?: { tier?: "shared" | "dedicated"; dedicatedConnectionStrings?: Record<string, string> },
): Promise<T> {
	const tier = options?.tier ?? "shared";
	const ctx = makeTenantContext({ orgId, tier, role: "admin" });
	return withTenantTransaction(
		{
			sharedConnectionString: CONNECTOR_DB_URL,
			dedicatedConnectionStrings: options?.dedicatedConnectionStrings,
		},
		ctx,
		fn,
	);
}

export async function connectTool(
	identity: TenantContext | { orgId: string; userId: string; role: "admin" | "member" | "owner" | "none" },
	options?: { dedicatedConnectionStrings?: Record<string, string> },
) {
	const ctx: TenantContext =
		"tier" in identity && "requestId" in identity
			? (identity as TenantContext)
			: makeTenantContext({ orgId: identity.orgId, userId: identity.userId, role: identity.role as TenantContext["role"] });
	const server = createServer(
		{
			routing: { sharedConnectionString: CONNECTOR_DB_URL, dedicatedConnectionStrings: options?.dedicatedConnectionStrings },
			// Integration passages are embedded with the deterministic helper, so use
			// the same embedder and its 0.75 distance threshold here.
			embeddingEnv: { ...DETERMINISTIC_ENV, SEARCH_DISTANCE_THRESHOLD: "0.75" },
		},
		async () => ctx,
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "STEP08-integration-client", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server, ctx };
}

export function contentText(result: unknown): string {
	const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
	return content.map((item) => item.text ?? "").join("\n");
}

export async function insertMarkerRows(orgId: string, marker: MarkerRows): Promise<void> {
	// Tenant registry is platform metadata (connector has SELECT only) — insert as owner.
	await withOwner(async (client) => {
		await client.query("begin");
		try {
			await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
			await client.query(
				"insert into tenants (org_id, tier) values ($1, 'shared') on conflict (org_id) do nothing",
				[orgId],
			);
			await client.query("commit");
		} catch (err) {
			await client.query("rollback").catch(() => undefined);
			throw err;
		}
	});

	await withConnector(orgId, async (tx) => {
		await tx.query(
			"insert into company_settings (org_id, company_name, currency, fiscal_year_start_month, sales_threshold, updated_at) values ($1,$2,$3,$4,$5,now()) on conflict (org_id) do nothing",
			[orgId, `Company ${orgId}`, "USD", 1, 10],
		);
		await tx.query(
			"insert into categories (org_id, category_id, name) values ($1, $2, $3)",
			[orgId, marker.categoryId, `Marker category ${marker.categoryId}`],
		);
		await tx.query(
			"insert into products (org_id, product_id, category_id, name, sku, catalog_price) values ($1, $2, $3, $4, $5, $6)",
			[orgId, marker.productId, marker.categoryId, `Marker product ${marker.productId}`, marker.productId, "12.34"],
		);
		await tx.query(
			"insert into customers (org_id, customer_id, full_name, email, city) values ($1, $2, $3, $4, $5)",
			[orgId, marker.customerId, `Marker customer ${marker.customerId}`, `${marker.customerId}@example.test`, "Karachi"],
		);
		await tx.query(
			"insert into orders (org_id, order_id, customer_id, order_date, status) values ($1, $2, $3, $4, $5)",
			[orgId, marker.orderId, marker.customerId, "2025-06-15", "paid"],
		);
		await tx.query(
			"insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, $4, $5)",
			[orgId, marker.orderId, marker.productId, 3, "12.34"],
		);
	});
}

export async function cleanupOrgs(orgIds: string[] = [ORG_A, ORG_B]): Promise<void> {
	if (!DB_READY) return;
	await withOwner(async (client) => {
		await client.query("begin");
		try {
			for (const orgId of orgIds) {
				// Set the tenant for each company, so cleanup also follows the rule the
				// Worker follows. The owner role is the only role allowed to do this.
				await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
				await client.query("delete from order_items where org_id = $1", [orgId]);
				await client.query("delete from orders where org_id = $1", [orgId]);
				await client.query("delete from products where org_id = $1", [orgId]);
				await client.query("delete from categories where org_id = $1", [orgId]);
				await client.query("delete from customers where org_id = $1", [orgId]);
				await client.query("delete from policy_passages where org_id = $1", [orgId]);
				await client.query("delete from policy_documents where org_id = $1", [orgId]);
				await client.query("delete from company_settings where org_id = $1", [orgId]);
				await client.query("delete from tenants where org_id = $1", [orgId]);
				await client.query("delete from staging.flat_sales where org_id = $1", [orgId]);
			}
			await client.query("commit");
		} catch (err) {
			await client.query("rollback").catch(() => undefined);
			throw err;
		}
	});
}
