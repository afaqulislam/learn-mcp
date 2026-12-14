import { Client, type QueryResult, type QueryResultRow } from "pg";

/** The verified company for one tool call. It comes from the token, never from tool input. */
export interface TenantScope {
	orgId: string;
}

/** The only database surface a tool may use: parameterized queries inside a tenant transaction. */
export interface TenantClient {
	query<T extends QueryResultRow = QueryResultRow>(
		text: string,
		params?: readonly unknown[],
	): Promise<QueryResult<T>>;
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
		application_name: "learn-mcp-step-06",
		connectionTimeoutMillis: 10_000,
		query_timeout: 15_000,
	});
	client.on("error", (err: Error) => {
		console.error("Postgres client error:", err.message);
	});
	return client;
}

/**
 * Run a callback with a connected pg.Client and guarantee cleanup even on error.
 * Scripts use this with the owner role; tools use forTenant instead.
 */
export async function withPgClient<T>(
	connectionString: string,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const client = createPgClient(connectionString);
	try {
		await client.connect();
		return await fn(client);
	} finally {
		await client.end().catch((err: unknown) => {
			console.error("Postgres client end error:", err instanceof Error ? err.message : String(err));
		});
	}
}

/**
 * Parameterized query helper. Never concatenate untrusted input into SQL text.
 */
export async function queryRows<T extends QueryResultRow = QueryResultRow>(
	client: Client,
	text: string,
	params: readonly unknown[] = [],
): Promise<QueryResult<T>> {
	return client.query<T>(text, [...params]);
}

/**
 * Run one tool call inside a transaction whose company is set with
 * set_config('app.tenant_id', $1, true). The `true` makes the setting
 * transaction-local, so a pooled connection never carries one company's
 * identity into the next request. Every business query must go through here.
 */
export async function forTenant<T>(
	connectionString: string,
	scope: TenantScope,
	fn: (tx: TenantClient) => Promise<T>,
): Promise<T> {
	if (!scope.orgId || !scope.orgId.trim() || scope.orgId === "unknown") {
		throw new Error("A verified company is required for a tenant transaction");
	}
	return withPgClient(connectionString, async (client) => {
		await client.query("begin");
		try {
			await client.query("select set_config('app.tenant_id', $1, true)", [scope.orgId]);
			await client.query("set local statement_timeout = '10s'");
			await client.query("set local idle_in_transaction_session_timeout = '10s'");
			const result = await fn({
				query: (text, params = []) => client.query(text, [...params]),
			});
			await client.query("commit");
			return result;
		} catch (err) {
			await client.query("rollback").catch(() => undefined);
			throw err;
		}
	});
}
