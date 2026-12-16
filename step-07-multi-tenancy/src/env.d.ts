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
			/** Org ID routed to DEDICATED_HYPERDRIVE (dev/test seam; platform config in real prod). */
			DEDICATED_DB_ORG_ID?: string;
			/**
			 * LOCAL/TEST ONLY dev seam: JSON map of orgId -> connection string.
			 * Not for production. Prefer named Hyperdrive bindings.
			 */
			DEDICATED_DATABASES_JSON?: string;
		}
	}
}
export {};
