declare global {
	namespace Cloudflare {
		interface Env {
			BETTER_AUTH_SECRET: string;
			BETTER_AUTH_URL: string;
			// Hyperdrive binding. In production it points at the step-06 branch with
			// query caching off; `cf dev` uses the local connection string from the
			// git-ignored .dev.vars file instead.
			HYPERDRIVE: Hyperdrive;
		}
	}
}
export {};
