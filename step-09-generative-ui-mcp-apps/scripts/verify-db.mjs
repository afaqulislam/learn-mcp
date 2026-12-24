import { Client } from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function devVar(name) {
	const fromEnv = process.env[name]?.trim();
	if (fromEnv) return fromEnv;
	const file = path.join(stepDir, ".dev.vars");
	if (!fs.existsSync(file)) return "";
	for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq > 0 && line.slice(0, eq).trim() === name) return line.slice(eq + 1).trim();
	}
	return "";
}

const client = new Client({ connectionString: devVar("MIGRATION_DATABASE_URL") });
await client.connect();
const r = await client.query("select current_database() as db, current_user as role, current_setting('server_version') as version");
console.log(JSON.stringify(r.rows[0]));
await client.end();
