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

const deployEnv = (process.env.STEP07_DEPLOY_ENV || "").trim();
const isProduction = deployEnv === "production";

// `cf deploy` runs a build with argv ["build"]; `cf dev` delegates to Vite with
// implArgs (no "build"). A bare build/deploy used to bind dev resources and
// break MCP OAuth, so require an explicit production target for any build.
if (!isProduction && process.argv.slice(2).includes("build")) {
	throw new Error(
		"Refusing to build/deploy with dev bindings. Use `npm run deploy` (sets STEP07_DEPLOY_ENV=production and verifies live bindings) or set STEP07_DEPLOY_ENV=production with all STEP07_PROD_* IDs.",
	);
}

// Dev resources are the default so local development stays isolated.
// Production deploy uses STEP07_DEPLOY_ENV=production with Step 07 prod resource IDs.
const d1Id = isProduction
	? (process.env.STEP07_PROD_D1_ID || "").trim()
	: "ea11b93c-0b5c-4e66-af39-29f506ce1df0";
const kvId = isProduction
	? (process.env.STEP07_PROD_KV_ID || "").trim()
	: "01906472678e4fe89a0b793fb2d758b1";
const sharedHyperdriveId = isProduction
	? (process.env.STEP07_PROD_SHARED_HYPERDRIVE_ID || "").trim()
	: "f2fd07303f1c4b52911c5ee18ced838d";
const dedicatedHyperdriveId = isProduction
	? (process.env.STEP07_PROD_DEDICATED_HYPERDRIVE_ID || "").trim()
	: "9d4913d3f99d47f588c5f144e78194cd";
const dedicatedDbOrgId = isProduction
	? (process.env.STEP07_PROD_DEDICATED_DB_ORG_ID || "").trim()
	: (readDevVar("DEDICATED_DB_ORG_ID") || "");

if (isProduction) {
	for (const [name, value] of Object.entries({
		STEP07_PROD_D1_ID: d1Id,
		STEP07_PROD_KV_ID: kvId,
		STEP07_PROD_SHARED_HYPERDRIVE_ID: sharedHyperdriveId,
		STEP07_PROD_DEDICATED_HYPERDRIVE_ID: dedicatedHyperdriveId,
	})) {
		if (!value) throw new Error(`${name} is required when STEP07_DEPLOY_ENV=production`);
	}
}

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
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
			DB: bindings.d1({ id: d1Id }),
			// Dev by default; production only through `npm run deploy`.
			SETTINGS_CACHE: bindings.kv({ id: kvId }),
			// Step 07 resource: shared Neon branch via Hyperdrive (query caching off in Hyperdrive config).
			// Local `cf dev` connects with the dev branch connection string from .dev.vars.
			HYPERDRIVE: bindings.hyperdrive({
				id: sharedHyperdriveId,
				dev: { connectionString: readDevVar("DEV_DATABASE_URL") },
			}),
			// Step 07 resource: dedicated Neon branch via Hyperdrive (query caching off in Hyperdrive config).
			// Keep query caching off. Bind as a named Hyperdrive binding (no raw prod connection strings).
			DEDICATED_HYPERDRIVE: bindings.hyperdrive({
				id: dedicatedHyperdriveId,
				dev: { connectionString: readDevVar("DEDICATED_DEV_DATABASE_URL") },
			}),
			// Org ID mapped to the dedicated Hyperdrive binding (dev from .dev.vars, prod from deploy env).
			DEDICATED_DB_ORG_ID: bindings.text(dedicatedDbOrgId),
		},
	},
});
