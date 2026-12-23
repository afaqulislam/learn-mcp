import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function readDevVar(name) {
	const fromEnv = process.env[name];
	if (fromEnv && fromEnv.trim()) return fromEnv.trim();
	try {
		const devVars = fs.readFileSync(path.resolve(scriptDir, "..", ".dev.vars"), "utf8");
		for (const rawLine of devVars.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			const eq = line.indexOf("=");
			if (eq === -1) continue;
			if (line.slice(0, eq).trim() === name) return line.slice(eq + 1).trim();
		}
	} catch {
		// optional
	}
	return "";
}

// Step 08 production resource identifiers (not secrets). Supply via env or local .dev.vars.
// Never reuse Step 07 resources. The dedicated Hyperdrive binding points at a separate
// Neon project's primary branch. The real Company B org allowlist is a Worker secret
// (DEDICATED_DB_ORG_IDS), not a plain-text config value.
const productionEnv = {
	STEP08_DEPLOY_ENV: "production",
	STEP08_PROD_D1_ID: readDevVar("STEP08_PROD_D1_ID"),
	STEP08_PROD_KV_ID: readDevVar("STEP08_PROD_KV_ID"),
	STEP08_PROD_SHARED_HYPERDRIVE_ID: readDevVar("STEP08_PROD_SHARED_HYPERDRIVE_ID"),
	STEP08_PROD_DEDICATED_HYPERDRIVE_ID: readDevVar("STEP08_PROD_DEDICATED_HYPERDRIVE_ID"),
};

for (const [name, value] of Object.entries(productionEnv)) {
	if (!value) {
		console.error(`Missing ${name}. Set Step 08 production resource IDs before deploying.`);
		process.exit(1);
	}
}

const expectedBindings = {
	DB: { field: "database_id", value: productionEnv.STEP08_PROD_D1_ID },
	SETTINGS_CACHE: { field: "namespace_id", value: productionEnv.STEP08_PROD_KV_ID },
	HYPERDRIVE: { field: "id", value: productionEnv.STEP08_PROD_SHARED_HYPERDRIVE_ID },
	DEDICATED_HYPERDRIVE: { field: "id", value: productionEnv.STEP08_PROD_DEDICATED_HYPERDRIVE_ID },
};

// Run the locally installed cf CLI through Node so the wrapper works on Windows
// (spawning `.cmd` shims directly fails with EINVAL) and macOS/Linux alike.
const cfBin = path.resolve(scriptDir, "..", "node_modules", "cf", "bin", "cf");
const runCf = (args, options) => spawnSync(process.execPath, [cfBin, ...args], options);
const env = { ...process.env, ...productionEnv };
const extraArgs = process.argv.slice(2);

const deploy = runCf(["deploy", ...extraArgs], { stdio: "inherit", env });
if (deploy.error) throw deploy.error;
if (deploy.status !== 0) process.exit(deploy.status ?? 1);

// A deploy that succeeds but binds dev resources breaks MCP OAuth: sign-in works,
// then tenant resolution finds no membership. Verify the live bindings every time.
const inspect = runCf(
	["workers", "versions", "get", "latest", "--worker", "learn-mcp-step-08"],
	{ encoding: "utf8", env },
);
if (inspect.error) throw inspect.error;
if (inspect.status !== 0) {
	process.stderr.write(inspect.stderr || inspect.stdout || "Could not inspect deployed Worker bindings.\n");
	process.exit(inspect.status ?? 1);
}

const output = inspect.stdout ?? "";
const start = output.indexOf("{");
const end = output.lastIndexOf("}");
if (start < 0 || end <= start) {
	console.error("Could not read deployed Worker bindings from the CLI response.");
	process.exit(1);
}

let version;
try {
	version = JSON.parse(output.slice(start, end + 1));
} catch (error) {
	console.error("Could not parse deployed Worker bindings.", error);
	process.exit(1);
}

const bindings = Array.isArray(version.bindings) ? version.bindings : [];
const problems = [];
for (const [name, expected] of Object.entries(expectedBindings)) {
	const binding = bindings.find((candidate) => candidate?.name === name);
	const actual = binding?.[expected.field];
	if (actual !== expected.value) {
		problems.push(`${name}: expected ${expected.value}, got ${actual ?? "missing"}`);
	}
}

if (problems.length > 0) {
	console.error("Production binding check FAILED:\n" + problems.join("\n"));
	process.exit(1);
}

console.log(`Production binding check passed (version ${version.id ?? "unknown"}).`);
