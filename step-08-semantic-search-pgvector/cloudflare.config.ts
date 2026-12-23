import fs from "node:fs";
import path from "node:path";
import { bindings, defineConfig } from "cf/config";

/**
 * Read a local development value without putting it in this file.
 * .dev.vars is git-ignored; production uses Hyperdrive/bindings instead.
 */
function readDevVar(name: string): string | undefined {
	const fromEnv = process.env[name];
	if (fromEnv && fromEnv.trim()) return fromEnv.trim();
	try {
		const file = fs.readFileSync(path.resolve(process.cwd(), ".dev.vars"), "utf8");
		for (const rawLine of file.split("\n")) {
			const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq === -1) continue;
			if (trimmed.slice(0, eq).trim() === name) return trimmed.slice(eq + 1).trim();
		}
	} catch {
		// .dev.vars is optional.
	}
	return undefined;
}

const deployEnv = (process.env.STEP08_DEPLOY_ENV || "").trim();
const isProduction = deployEnv === "production";

// `cf deploy` runs a build with argv ["build"]; `cf dev` delegates to Vite with
// implArgs (no "build"). A bare build/deploy used to bind dev resources and
// break MCP OAuth, so require an explicit production target for any build.
if (!isProduction && process.argv.slice(2).includes("build")) {
	throw new Error(
		"Refusing to build/deploy with dev bindings. Use `npm run deploy` (sets STEP08_DEPLOY_ENV=production and verifies live bindings) or set STEP08_DEPLOY_ENV=production with all STEP08_PROD_* IDs.",
	);
}

// Step 08 must use its own resources (never Step 07 resources).
// Dev IDs may come from STEP08_DEV_* env/.dev.vars; production requires STEP08_PROD_*.
const d1Id = isProduction
	? (process.env.STEP08_PROD_D1_ID || "").trim()
	: (process.env.STEP08_DEV_D1_ID || readDevVar("STEP08_DEV_D1_ID") || "").trim();
const kvId = isProduction
	? (process.env.STEP08_PROD_KV_ID || "").trim()
	: (process.env.STEP08_DEV_KV_ID || readDevVar("STEP08_DEV_KV_ID") || "").trim();
const sharedHyperdriveId = isProduction
	? (process.env.STEP08_PROD_SHARED_HYPERDRIVE_ID || "").trim()
	: (process.env.STEP08_DEV_SHARED_HYPERDRIVE_ID || readDevVar("STEP08_DEV_SHARED_HYPERDRIVE_ID") || "").trim();
const dedicatedHyperdriveId = isProduction
	? (process.env.STEP08_PROD_DEDICATED_HYPERDRIVE_ID || "").trim()
	: (process.env.STEP08_DEV_DEDICATED_HYPERDRIVE_ID || readDevVar("STEP08_DEV_DEDICATED_HYPERDRIVE_ID") || "").trim();
// Dedicated-org allowlist is a secret binding (real org ID value must not be committed/logged).
// Local dev/eval reads DEDICATED_DB_ORG_IDS from .dev.vars; production uses `cf workers secrets update`.


const requiredIds = isProduction
	? {
		STEP08_PROD_D1_ID: d1Id,
		STEP08_PROD_KV_ID: kvId,
		STEP08_PROD_SHARED_HYPERDRIVE_ID: sharedHyperdriveId,
		STEP08_PROD_DEDICATED_HYPERDRIVE_ID: dedicatedHyperdriveId,
	}
	: {
		STEP08_DEV_D1_ID: d1Id,
		STEP08_DEV_KV_ID: kvId,
		STEP08_DEV_SHARED_HYPERDRIVE_ID: sharedHyperdriveId,
		STEP08_DEV_DEDICATED_HYPERDRIVE_ID: dedicatedHyperdriveId,
	};
const missingIds = Object.entries(requiredIds).filter(([, value]) => !value).map(([name]) => name);
const command = process.argv.slice(2);
const needsRealResources = command.includes("build") || command.includes("deploy") || command.includes("dev");
if (missingIds.length > 0 && needsRealResources) {
	throw new Error(
		`Missing Step 08 resource IDs (${missingIds.join(", ")}). Step 08 must use its own D1/KV/Hyperdrive resources, never Step 07 resources.`,
	);
}
// `cf workers types` only generates ambient types. It must work before resources are
// provisioned, so use a syntactically valid placeholder that cannot address Step 07.
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const resolvedD1Id = d1Id || PLACEHOLDER_ID;
const resolvedKvId = kvId || PLACEHOLDER_ID;
const resolvedSharedHyperdriveId = sharedHyperdriveId || PLACEHOLDER_ID;
const resolvedDedicatedHyperdriveId = dedicatedHyperdriveId || PLACEHOLDER_ID;

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// Declare auth secrets so the Vite plugin injects them from .dev.vars in local
			// development and cf deploy keeps their deployed values out of this file.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// Dev by default; production only through `npm run deploy`.
			DB: bindings.d1({ id: resolvedD1Id }),
			// Dev by default; production only through `npm run deploy`.
			SETTINGS_CACHE: bindings.kv({ id: resolvedKvId }),
			// Step 08 resource: shared Neon branch via Hyperdrive (query caching off in Hyperdrive config).
			// Local `cf dev` connects with the dev branch connection string from .dev.vars.
			HYPERDRIVE: bindings.hyperdrive({
				id: resolvedSharedHyperdriveId,
				dev: { connectionString: readDevVar("DEV_DATABASE_URL") },
			}),
			// Step 08 resource: dedicated Neon branch via Hyperdrive (query caching off in Hyperdrive config).
			// Keep query caching off. Bind as a named Hyperdrive binding (no raw prod connection strings).
			DEDICATED_HYPERDRIVE: bindings.hyperdrive({
				id: resolvedDedicatedHyperdriveId,
				dev: { connectionString: readDevVar("DEDICATED_DEV_DATABASE_URL") },
			}),
			// Secret allowlist of real Better Auth org IDs routed to DEDICATED_HYPERDRIVE.
			// Set via `cf workers secrets update DEDICATED_DB_ORG_IDS --worker learn-mcp-step-08`.
			DEDICATED_DB_ORG_IDS: bindings.secret(),
			// Workers AI for embeddings (bge-m3, 1024 dims). Used by search/add_policy_document.
			AI: bindings.ai(),
		},
	},
});

