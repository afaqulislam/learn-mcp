import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Step 07 production resources. These are resource identifiers, not secrets.
// Deploy secrets stay bound to the Worker and are never passed through this script.
const productionEnv = {
	STEP07_DEPLOY_ENV: "production",
	STEP07_PROD_D1_ID: "02f7f2ec-dd7b-431c-b6ad-aadd4a62b997",
	STEP07_PROD_KV_ID: "1b0db20accb947c794426fbedca2db9f",
	STEP07_PROD_SHARED_HYPERDRIVE_ID: "990047c605134acab97da52233b87336",
	STEP07_PROD_DEDICATED_HYPERDRIVE_ID: "b09a9a848a2b4506a05d1562bce1fcf3",
	STEP07_PROD_DEDICATED_DB_ORG_ID: "jy8I2YqTMiulcF0Ky8lbJbuBFNPXwM9C",
};

const expectedBindings = {
	DB: { field: "database_id", value: productionEnv.STEP07_PROD_D1_ID },
	SETTINGS_CACHE: { field: "namespace_id", value: productionEnv.STEP07_PROD_KV_ID },
	HYPERDRIVE: { field: "id", value: productionEnv.STEP07_PROD_SHARED_HYPERDRIVE_ID },
	DEDICATED_HYPERDRIVE: { field: "id", value: productionEnv.STEP07_PROD_DEDICATED_HYPERDRIVE_ID },
};

// Run the locally installed cf CLI through Node so the wrapper works on Windows
// (spawning `.cmd` shims directly fails with EINVAL) and macOS/Linux alike.
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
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
	["workers", "versions", "get", "latest", "--worker", "learn-mcp-step-07"],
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
