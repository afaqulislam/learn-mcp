import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withPgClient } from "../src/db.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Read a value from the environment or a local git-ignored .dev.vars file.
 * The value is never printed, so a connector password stays out of logs.
 */
function loadValue(name: string): string {
	const fromEnv = process.env[name]?.trim();
	if (fromEnv) return fromEnv;

	const devVarsPath = path.resolve(__dirname, "..", ".dev.vars");
	if (fs.existsSync(devVarsPath)) {
		const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq === -1) continue;
			const key = trimmed.slice(0, eq).trim();
			const value = trimmed.slice(eq + 1).trim();
			if (key === name && value) return value;
		}
	}
	throw new Error(`${name} is not set. Add it to step-08-semantic-search-pgvector/.dev.vars (git-ignored) or your environment.`);
}

export async function setConnectorPassword(ownerConnectionString: string, password: string): Promise<void> {
	if (password.length < 16) {
		throw new Error("CONNECTOR_PASSWORD must be at least 16 characters.");
	}
	await withPgClient(ownerConnectionString, async (client) => {
		// format(%L) quotes the value safely; ALTER ROLE does not accept $1.
		const quoted = await client.query<{ statement: string }>(
			"select format('alter role app_connector password %L', $1::text) as statement",
			[password],
		);
		await client.query(quoted.rows[0].statement);
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	setConnectorPassword(loadValue("MIGRATION_DATABASE_URL"), loadValue("CONNECTOR_PASSWORD"))
		.then(() => {
			console.log("Connector role password updated for this Neon branch.");
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
