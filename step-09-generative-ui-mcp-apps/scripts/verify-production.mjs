import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let ownerUrl = "";
let connectorPassword = "";
for (const line of fs.readFileSync(path.join(stepDir, ".dev.vars"), "utf8").split(/\r?\n/)) {
	const clean = line.replace(/^\uFEFF/, "");
	if (clean.startsWith("MIGRATION_DATABASE_URL=")) ownerUrl = clean.slice(clean.indexOf("=") + 1).trim();
	if (clean.startsWith("CONNECTOR_PASSWORD=")) connectorPassword = clean.slice(clean.indexOf("=") + 1).trim();
}
if (!ownerUrl || !connectorPassword) throw new Error("owner URL and connector password are required");
const connectorUrl = new URL(ownerUrl);
connectorUrl.username = "app_connector";
connectorUrl.password = connectorPassword;
for (const u of [new URL(ownerUrl), connectorUrl]) u.searchParams.set("sslmode", "verify-full");

const owner = new Client({ connectionString: new URL(ownerUrl).toString() });
const connector = new Client({ connectionString: connectorUrl.toString() });
await owner.connect();
await connector.connect();

const out = {};
out.rls = (await owner.query(`
 select relname, relrowsecurity, relforcerowsecurity from pg_class
 where relname in ('policy_documents','policy_passages') order by relname`)).rows;
out.connectorRole = (await owner.query(`
 select rolname, rolbypassrls from pg_roles where rolname = 'app_connector'`)).rows;
await connector.query("select set_config('search_path', 'public', false)");
await connector.query("select set_config('app.tenant_id', $1, false)", ["company-a"]);
out.ownPassages = (await connector.query("select count(*)::int as n from policy_passages")).rows[0].n;
await connector.query("select set_config('app.tenant_id', $1, false)", ["company-b"]);
out.foreignPassages = (await connector.query("select count(*)::int as n from policy_passages where org_id = $1", ["company-a"])).rows[0].n;
await connector.query("select set_config('app.tenant_id', $1, false)", ["company-a"]);
out.explain = (await connector.query(`
 explain (format text) select document_id, line, content, embedding <=> $2::vector as distance
 from policy_passages where org_id = $1 order by distance limit 3`, ["company-a", `[${Array(1024).fill(0).join(",")}]`])).rows.map((r) => r["QUERY PLAN"]);
out.embeddingCounts = (await owner.query(`
 select 'policy_passages' as table_name, count(*) filter (where embedding is not null)::int as embedded, count(*)::int as total from policy_passages where org_id in ('company-a','company-b')
 union all select 'products', count(*) filter (where description_embedding is not null)::int, count(*)::int from products where org_id in ('company-a','company-b')`)).rows;

console.log(JSON.stringify(out, null, 2));
await owner.end();
await connector.end();
