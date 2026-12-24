import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vars = {};
for (const raw of fs.readFileSync(path.join(stepDir, ".dev.vars"), "utf8").split(/\r?\n/)) {
	const line = raw.trim();
	if (!line || line.startsWith("#")) continue;
	const eq = line.indexOf("=");
	if (eq > 0) vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
}
const cfBin = path.join(stepDir, "node_modules", "cf", "bin", "cf");
for (const name of ["BETTER_AUTH_SECRET", "BETTER_AUTH_URL"]) {
	if (!vars[name]) throw new Error(`${name} is missing from .dev.vars`);
	const result = spawnSync(
		process.execPath,
		[cfBin, "workers", "secrets", "update", name, "--type", "secret_text", "--text", vars[name], "--worker", "learn-mcp-step-09"],
		{ encoding: "utf8", cwd: stepDir },
	);
	if (result.status !== 0) {
		process.stderr.write((result.stderr || result.stdout || `could not set ${name}`).slice(0, 1000));
		process.exit(result.status ?? 1);
	}
	console.log(`Set ${name} on learn-mcp-step-09 (value hidden).`);
}
