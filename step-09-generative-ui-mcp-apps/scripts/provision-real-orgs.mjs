import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(scriptDir, "..");
const cfBin = path.resolve(stepDir, "node_modules", "cf", "bin", "cf");

function readDevVar(name) {
	const fromEnv = process.env[name];
	if (fromEnv && fromEnv.trim()) return fromEnv.trim();
	try {
		const devVars = fs.readFileSync(path.join(stepDir, ".dev.vars"), "utf8");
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

function runNode(script, args) {
	const result = spawnSync(process.execPath, [path.resolve(stepDir, script), ...args], { stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

const d1Id = readDevVar("STEP09_PROD_D1_ID") || readDevVar("STEP09_DEV_D1_ID");
if (!d1Id) {
	console.error("Missing Step 09 D1 ID in .dev.vars (STEP09_PROD_D1_ID).");
	process.exit(1);
}

// Read only real Better Auth organizations from the Step 09 auth database.
// This script never creates users, organizations or memberships.
const query = `SELECT o.id, o.name, o.slug, o.metadata FROM organization o
               JOIN member m ON m.organizationId = o.id
               GROUP BY o.id ORDER BY o.name ASC`;
const inspect = spawnSync(process.execPath, [cfBin, "d1", "query", d1Id, "--sql", query], { encoding: "utf8" });
if (inspect.error) throw inspect.error;
if (inspect.status !== 0) {
	console.error(inspect.stderr || inspect.stdout || "Could not read Step 09 organizations.");
	process.exit(inspect.status ?? 1);
}

const start = inspect.stdout.indexOf("{");
const end = inspect.stdout.lastIndexOf("}");
if (start < 0 || end <= start) {
	console.error("Unexpected output from cf d1 query.");
	process.exit(1);
}
const payload = JSON.parse(inspect.stdout.slice(start, end + 1));
const rows = Array.isArray(payload) ? payload : (payload.results ?? []);

function tierOf(row) {
	try {
		const meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
		return meta && typeof meta === "object" ? String(meta.tier ?? "") : "";
	} catch {
		return "";
	}
}

const sharedOrgs = rows.filter((r) => tierOf(r) === "shared");
const dedicatedOrgs = rows.filter((r) => tierOf(r) === "dedicated");
if (sharedOrgs.length !== 1 || dedicatedOrgs.length !== 1) {
	console.error(
		`Expected exactly 1 shared and 1 dedicated real Better Auth organization in Step 09 D1; found ${sharedOrgs.length} shared and ${dedicatedOrgs.length} dedicated. Create/select Company A (shared) and Company B (dedicated) in /login first.`,
	);
	process.exit(1);
}
const orgA = sharedOrgs[0].id;
const orgB = dedicatedOrgs[0].id;
const valid = /^[A-Za-z0-9_-]{3,128}$/;
if (!valid.test(orgA) || !valid.test(orgB)) {
	console.error("Real organization IDs failed validation.");
	process.exit(1);
}

console.log(`Company A (shared) real org ID: ${orgA} (${sharedOrgs[0].name})`);
console.log(`Company B (dedicated) real org ID: ${orgB} (${dedicatedOrgs[0].name})`);
console.log("\nStep 1: run this command in your own terminal and paste the Company B org ID at its prompt:");
console.log(`  node ${cfBin} workers secrets update DEDICATED_DB_ORG_IDS --worker learn-mcp-step-09`);
console.log(`  Value to paste: ${orgB}`);
console.log("\nStep 2: copy demo sales rows and embed real policies/products for both real orgs:");
runNode("scripts/embed.ts", ["--seed", "--org-a", orgA, "--org-b", orgB]);
console.log("\nDone. Reconnect Claude/ChatGPT after allowing the Company B org in the secret.");
