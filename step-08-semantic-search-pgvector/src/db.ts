import { Client, type QueryResult, type QueryResultRow } from "pg";
import type { TenantContext, TenantTier } from "./tenant.ts";
import { assertTenantContext } from "./tenant.ts";

/** The verified tenant for one tool call. It comes from auth/DB, never from tool input. */
export interface TenantScope {
	orgId: string;
	userId: string;
	role: TenantContext["role"];
	tier: TenantTier;
	requestId: string;
}

/** The only database surface a tool may use: parameterized queries inside a tenant transaction. */
export interface TenantClient {
	query<T extends QueryResultRow = QueryResultRow>(
		text: string,
		params?: readonly unknown[],
	): Promise<QueryResult<T>>;
}

export interface TenantDbRouting {
	/** Connection string for the shared-tier Neon database (Hyperdrive in prod, local in dev/tests). */
	sharedConnectionString: string;
	/**
	 * Dedicated enterprise databases keyed by org ID. Values are connection strings
	 * supplied by named Hyperdrive bindings (preferred) or local/test seams.
	 * Do not store production raw connection strings in JSON/env values.
	 */
	dedicatedConnectionStrings?: Record<string, string>;
}

export class TenantDatabaseRoutingError extends Error {
	constructor(orgId: string) {
		super(`No dedicated database is configured for enterprise org '${orgId}'.`);
		this.name = "TenantDatabaseRoutingError";
	}
}

/**
 * Create a short-lived node-postgres Client for Cloudflare Workers or CLI scripts.
 * Always attaches an error listener so dropped connections are logged instead of
 * crashing the request as an unhandled EventEmitter error.
 */
export function createPgClient(connectionString: string): Client {
	if (!connectionString || !connectionString.trim()) {
		throw new Error("The database connection string is not configured");
	}
	const client = new Client({
		connectionString,
		application_name: "learn-mcp-step-08",
		connectionTimeoutMillis: 10_000,
		query_timeout: 30_000,
	});
	client.on("error", (error) => {
		console.error("[pg client error]", error.message);
	});
	return client;
}

export async function withPgClient<T>(
	connectionString: string,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const client = createPgClient(connectionString);
	await client.connect();
	try {
		return await fn(client);
	} finally {
		// Do not await end() on a broken pooled connection path; node-postgres can hang.
		void client.end().catch(() => {});
	}
}

function connectionStringForTenant(routing: TenantDbRouting, scope: TenantScope): string {
	if (scope.tier === "dedicated") {
		const conn = routing.dedicatedConnectionStrings?.[scope.orgId];
		if (!conn) throw new TenantDatabaseRoutingError(scope.orgId);
		return conn;
	}
	return routing.sharedConnectionString;
}

/**
 * Run work inside a transaction pinned to one verified company.
 *
 * The third statement sets the Postgres GUC that row-level security policies read.
 * `SET LOCAL` is transaction-scoped and the `true` argument means "local to the
 * current transaction", so the value cannot leak through a pooled connection.
 * Hyperdrive query caching must stay off, because a cached read could otherwise be
 * reused for a different tenant on the same connection.
 */
export async function withTenantTransaction<T>(
	routing: TenantDbRouting | string,
	scope: TenantScope,
	fn: (db: TenantClient) => Promise<T>,
): Promise<T> {
	const resolved = assertTenantContext(scope);
	const connectionString = typeof routing === "string" ? routing : connectionStringForTenant(routing, resolved);
	return withPgClient(connectionString, async (client) => {
		await client.query("BEGIN");
		try {
			// The connector has USAGE but not ownership of `public`, so its default
			// search_path may not include it. Pin both values inside the transaction.
			await client.query("select set_config('search_path', 'public', true)");
			await client.query("select set_config('app.tenant_id', $1, true)", [resolved.orgId]);
			const tenantClient: TenantClient = {
				query: (text, params) => client.query(text, params as unknown[] | undefined),
			};
			const result = await fn(tenantClient);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			try {
				await client.query("ROLLBACK");
			} catch {
				// The connection is broken; dropping it is safer than reusing it.
			}
			throw error;
		}
	});
}

const DEDICATED_ORG_ID_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;

/**
 * Parse the comma-separated allowlist of real Better Auth organization IDs
 * allowed to use the dedicated Hyperdrive binding (`DEDICATED_DB_ORG_IDS`).
 * Only IDs are stored here, never connection strings or other secrets.
 */
export function parseDedicatedOrgIds(value: string | undefined): string[] {
	if (!value?.trim()) return [];
	const ids = new Set<string>();
	for (const raw of value.split(",")) {
		const orgId = raw.trim();
		if (!orgId) continue;
		if (!DEDICATED_ORG_ID_PATTERN.test(orgId)) {
			throw new Error(`DEDICATED_DB_ORG_IDS contains an invalid organization ID: '${orgId}'`);
		}
		ids.add(orgId);
	}
	return [...ids];
}

export function parseDedicatedDatabasesJson(value: string | undefined): Record<string, string> {
	if (!value?.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error("DEDICATED_DATABASES_JSON must be valid JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("DEDICATED_DATABASES_JSON must be an object mapping org IDs to connection strings");
	}
	const out: Record<string, string> = {};
	for (const [orgId, conn] of Object.entries(parsed as Record<string, unknown>)) {
		if (typeof conn !== "string" || !conn.trim()) {
			throw new Error(`DEDICATED_DATABASES_JSON entry for '${orgId}' must be a non-empty string`);
		}
		out[orgId] = conn;
	}
	return out;
}
