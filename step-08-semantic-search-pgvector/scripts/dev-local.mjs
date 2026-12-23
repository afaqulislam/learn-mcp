import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Local development must use the dev D1/KV/Hyperdrive. Production is selected
// only by `npm run deploy`, so the two targets can never be confused.
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cfBin = path.resolve(scriptDir, "..", "node_modules", "cf", "bin", "cf");
const env = { ...process.env, STEP08_DEPLOY_ENV: "development" };

const result = spawnSync(process.execPath, [cfBin, "dev", ...process.argv.slice(2)], {
	stdio: "inherit",
	env,
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
