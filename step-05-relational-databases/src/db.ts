import { Client, type QueryResult, type QueryResultRow } from "pg";

/**
 * Create a short-lived node-postgres Client for Cloudflare Workers or CLI scripts.
 * Always attaches an error listener so dropped connections are logged instead of
 * crashing the request as an unhandled EventEmitter error.
 */
export function createPgClient(connectionString: string): Client {
	if (!connectionString || !connectionString.trim()) {
		throw new Error("DATABASE_URL is not configured");
	}
	const client = new Client({
		connectionString,
		// Keep connections short-lived in Workers before Hyperdrive is introduced in Step 06.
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
