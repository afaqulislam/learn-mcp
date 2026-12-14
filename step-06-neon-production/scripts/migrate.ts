import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withPgClient } from "../src/db.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "..", "db", "migrations");

/**
 * Load the owner connection string from process.env or a local git-ignored
 * .dev.vars file. Migrations run as the owner role; the Worker never sees this
 * value and connects through Hyperdrive as app_connector instead.
 */
function loadDatabaseUrl(): string {
	if (process.env.MIGRATION_DATABASE_URL?.trim()) {
		return process.env.MIGRATION_DATABASE_URL.trim();
	}
	if (process.env.DATABASE_URL?.trim()) {
		return process.env.DATABASE_URL.trim();
	}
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
			if (key === "MIGRATION_DATABASE_URL" && value) return value;
		}
	}
	throw new Error(
		"MIGRATION_DATABASE_URL is not set. Set it in your environment or step-06-neon-production/.dev.vars.",
	);
}

export async function runMigrations(connectionString: string, migrationsDir = MIGRATIONS_DIR): Promise<string[]> {
	const files = fs
		.readdirSync(migrationsDir)
		.filter((f) => /^\d+_.*\.sql$/.test(f))
		.sort((a, b) => a.localeCompare(b));

	const appliedNow: string[] = [];
	await withPgClient(connectionString, async (client) => {
		await client.query(`
			create table if not exists schema_migrations (
				filename text primary key,
				applied_at timestamptz not null default now()
			);
		`);

		const existing = await client.query<{ filename: string }>("select filename from schema_migrations");
		const alreadyApplied = new Set(existing.rows.map((r) => r.filename));

		for (const file of files) {
			if (alreadyApplied.has(file)) continue;
			const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
			await client.query("begin");
			try {
				await client.query(sql);
				await client.query("insert into schema_migrations (filename) values ($1)", [file]);
				await client.query("commit");
				appliedNow.push(file);
				console.log(`Applied migration: ${file}`);
			} catch (err) {
				await client.query("rollback").catch(() => undefined);
				throw new Error(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	});
	return appliedNow;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runMigrations(loadDatabaseUrl())
		.then((applied) => {
			if (applied.length === 0) {
				console.log("No pending migrations.");
			} else {
				console.log(`Done. Applied ${applied.length} migration(s).`);
			}
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
