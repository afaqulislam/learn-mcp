declare global {
	namespace Cloudflare {
		interface Env {
			BETTER_AUTH_SECRET: string;
			BETTER_AUTH_URL: string;
			DB: D1Database;
			HYPERDRIVE: Hyperdrive;
			SETTINGS_CACHE?: KVNamespace;
			/** Named Hyperdrive binding for the dedicated enterprise dev/test database. */
			DEDICATED_HYPERDRIVE?: Hyperdrive;
			/** Comma-separated allowlist of real Better Auth org IDs routed to DEDICATED_HYPERDRIVE (secret). */
			DEDICATED_DB_ORG_IDS?: string;
			/** Deprecated dev/test seam; DEDICATED_DB_ORG_IDS is authoritative. */
			DEDICATED_DB_ORG_ID?: string;
			/**
			 * LOCAL/TEST ONLY dev seam: JSON map of orgId -> connection string.
			 * Not for production. Prefer named Hyperdrive bindings.
			 */
			DEDICATED_DATABASES_JSON?: string;
			/** Workers AI binding for embeddings (bge-m3). */
			AI?: Ai;
			/** Test/CI only: "deterministic" selects local embedder; no remote AI calls. */
			EMBEDDING_MODE?: string;
			/** Retrieval abstention threshold (cosine distance). Lower = stricter. */
			SEARCH_DISTANCE_THRESHOLD?: string;
		}
	}
}

interface Ai {
	run(model: string, input: Record<string, unknown>): Promise<unknown>;
}
export {};

