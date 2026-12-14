import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { forTenant, withPgClient } from "../src/db.ts";
import { createServer, type Identity } from "../src/server.ts";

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
export const DB_READY = Boolean(OWNER_DB_URL && CONNECTOR_DB_URL);

export const RUN_ID = crypto.randomUUID().slice(0, 8);
export const ORG_A = `step06-a-${RUN_ID}`;
export const ORG_B = `step06-b-${RUN_ID}`;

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

/** Run a query as the connector role with the company set for one transaction. */
export async function withConnector<T>(
	orgId: string,
	fn: (tx: import("../src/db.ts").TenantClient) => Promise<T>,
): Promise<T> {
	return forTenant(CONNECTOR_DB_URL, { orgId }, fn);
}

export async function connectTool(identity: Identity) {
	const server = createServer({ connectionString: CONNECTOR_DB_URL }, async () => identity);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "step06-integration-client", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

export function contentText(result: unknown): string {
	const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
	return content.map((item) => item.text ?? "").join("\n");
}

export async function insertMarkerRows(orgId: string, marker: MarkerRows): Promise<void> {
	await withConnector(orgId, async (tx) => {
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

export async function cleanupOrgs(): Promise<void> {
	if (!DB_READY) return;
	await withOwner(async (client) => {
		await client.query("begin");
		try {
			for (const orgId of [ORG_A, ORG_B]) {
				// Set the tenant for each company, so cleanup also follows the rule the
				// Worker follows. The owner role is the only role allowed to do this.
				await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
				await client.query("delete from order_items where org_id = $1", [orgId]);
				await client.query("delete from orders where org_id = $1", [orgId]);
				await client.query("delete from products where org_id = $1", [orgId]);
				await client.query("delete from categories where org_id = $1", [orgId]);
				await client.query("delete from customers where org_id = $1", [orgId]);
				await client.query("delete from staging.flat_sales where org_id = $1", [orgId]);
			}
			await client.query("commit");
		} catch (err) {
			await client.query("rollback").catch(() => undefined);
			throw err;
		}
	});
}
