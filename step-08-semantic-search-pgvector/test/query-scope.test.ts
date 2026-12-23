import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TENANT_SCOPED_READ_SQL } from "../src/sales-queries.ts";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function normalize(sql: string): string {
	return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

describe("tenant-scoped query checks", () => {
	it("gives every registered business query an explicit org_id = $1 filter", () => {
		expect(TENANT_SCOPED_READ_SQL.length).toBeGreaterThan(0);
		for (const entry of TENANT_SCOPED_READ_SQL) {
			expect(entry.name).toBeTruthy();
			expect(entry.sql, entry.name).toMatch(/\borg_id\s*=\s*\$1\b/i);
		}
	});

	it("registers every read query exported from sales-queries.ts", () => {
		const source = fs.readFileSync(path.join(SRC_DIR, "sales-queries.ts"), "utf8");
		const exported = new Map<string, string>();
		const regex = /export const ([A-Z0-9_]+_SQL)\s*=\s*`([\s\S]*?)`;/g;
		for (let match = regex.exec(source); match; match = regex.exec(source)) {
			exported.set(match[1], match[2]);
		}

		// These two write statements set org_id from the verified tenant rather than
		// filtering an existing row; their safety comes from the INSERT itself.
		const writeStatements = new Set(["CREATE_ORDER_INSERT_SQL", "CREATE_ORDER_ITEMS_SQL", "UPSERT_COMPANY_SETTINGS_SQL"]);
		const registered = new Set(TENANT_SCOPED_READ_SQL.map((entry) => normalize(entry.sql)));

		for (const [name, sql] of exported) {
			if (writeStatements.has(name)) continue;
			expect(registered.has(normalize(sql)), `${name} is not registered in TENANT_SCOPED_READ_SQL`).toBe(true);
		}
	});

	it("runs every business query through the tenant-scoped transaction in server.ts", () => {
		const source = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");

		expect(source).toContain('withTenantTransaction(');
		expect(source).not.toMatch(/withPgClient|createPgClient|queryRows|new\s+Client\s*\(/);
		expect(source).not.toMatch(/from\s+["']pg["']/);
		expect((source.match(/withTenantTransaction\(/g) ?? []).length).toBeGreaterThanOrEqual(5);

		// Every database call must be on the transaction object named `tx`.
		const receivers = [...source.matchAll(/\b([A-Za-z_$][\w$]*)\.query(?:<[^>]*>)?\s*\(/g)].map(
			(match) => match[1],
		);
		expect(new Set(receivers)).toEqual(new Set(["tx"]));
	});
});
