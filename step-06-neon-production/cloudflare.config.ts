import fs from "node:fs";
import path from "node:path";
import { bindings, defineConfig } from "cf/config";

/**
 * Read a local development value without putting it in this file.
 * `.dev.vars` is git-ignored; production uses the Hyperdrive config instead.
 */
function readDevVar(name: string): string | undefined {
	const fromEnv = process.env[name];
	if (fromEnv && fromEnv.trim()) return fromEnv.trim();
	try {
		const file = fs.readFileSync(path.resolve(process.cwd(), ".dev.vars"), "utf8");
		for (const line of file.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq === -1) continue;
			if (trimmed.slice(0, eq).trim() === name) return trimmed.slice(eq + 1).trim();
		}
	} catch {
		// .dev.vars is optional; a production deploy does not need it.
	}
	return undefined;
}

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-13",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			AUTH_DB: bindings.d1({ id: "43efffc9-88bc-4e0e-9f1b-d10f9fae4617" }),
			// The real ID comes from `cf hyperdrive create` for the step-06 production
			// branch (see hyperdrive.json and docs/cloudflare-cli-with-your-agent.md).
			// Local `cf dev` connects with the dev branch connection string from the
			// git-ignored .dev.vars file, never from a committed value.
			HYPERDRIVE: bindings.hyperdrive({
				id: "79463ae359d3471ebe9fd71508bd4d3b",
				dev: { connectionString: readDevVar("DEV_DATABASE_URL") },
			}),
		},
	},
});
