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

// Step 08 owns its D1 auth database. Never point these scripts at Step 07 resources.
const databaseId = readDevVar("STEP08_D1_ID");
if (!databaseId) {
	console.error("Missing STEP08_D1_ID. Set it in .dev.vars or the environment to the Step 08 D1 database ID.");
	process.exit(1);
}

const isLocal = process.argv.includes("--local");
const args = [
	"d1",
	"migrations",
	"apply",
	databaseId,
	"--dir",
	"better-auth_migrations",
	...(isLocal ? ["--local"] : []),
];
// Use the locally installed cf CLI through Node so the Windows `.cmd` shim is not needed.
const cfBin = path.resolve(scriptDir, "..", "node_modules", "cf", "bin", "cf");
console.log(`Running: cf ${args.join(" ")}`);
const result = spawnSync(process.execPath, [cfBin, ...args], { stdio: "inherit", cwd: path.resolve(scriptDir, "..") });
process.exit(result.status ?? 1);
