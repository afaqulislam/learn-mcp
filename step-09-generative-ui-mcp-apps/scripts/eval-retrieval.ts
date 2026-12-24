import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withPgClient } from "../src/db.ts";
import {
	DETERMINISTIC_SEARCH_DISTANCE_THRESHOLD,
	deterministicEmbed,
	embedText,
	formatVectorForPg,
	parseDistanceThreshold,
	validatePolicyDocument,
} from "../src/embeddings.ts";
import { COMPANY_POLICY_SETS, DETERMINISTIC_ENV } from "../src/policy-data.ts";
import { shapeSearchPolicyResult } from "../src/retrieval.ts";
import { makeEmbeddingEnv, readDevVar as readLocalVar } from "./embedding-env.ts";
import type { EmbeddingEnv } from "../src/embeddings.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STEP_DIR = path.resolve(__dirname, "..");
const EVAL_PATH = path.join(STEP_DIR, "evals", "retrieval.json");
const OUT_PATH = path.join(STEP_DIR, "evals", "last-run.json");
const readDevVar = (name: string): string => readLocalVar(STEP_DIR, name);

/** Owner URLs are for migrations only. RLS evidence must use the least-privilege role. */
function connectorUrlFor(ownerUrl: string): string {
	const u = new URL(ownerUrl);
	u.username = "app_connector";
	u.password = readDevVar("CONNECTOR_PASSWORD");
	if (!u.password) throw new Error("CONNECTOR_PASSWORD is required for the cross-tenant RLS probe.");
	return u.toString();
}

type EvalCase = {
	id: string;
	orgId: string;
	query: string;
	expected: { type: "passage"; documentId: string; line: number } | { type: "abstain" };
};
type EvalFile = { defaults: { threshold: number; topK: number }; cases: EvalCase[] };
type PassageRow = { documentId: string; line: number; content: string; distance: number };
type CaseResult = { ok: boolean; detail: string };
type PolicyDoc = { documentId: string; title: string; content: string };
type DbTarget = { label: string; url: string; orgs: string[] };
type IsolationProbe = { database: string; queriedAs: string; visiblePolicyRows: number; ok: boolean };

function cosineDistance(a: number[], b: number[]): number {
	let dot = 0;
	for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
	return Math.max(0, Math.min(2, 1 - dot));
}

function evaluate(c: EvalCase, topRows: PassageRow[], threshold: number): CaseResult {
	const shaped = shapeSearchPolicyResult({
		query: c.query,
		threshold,
		rows: topRows.map((r) => ({ orgId: c.orgId, ...r, similarity: 0 })),
	});
	if (c.expected.type === "abstain") {
		return {
			ok: shaped.abstained,
			detail: shaped.abstained ? "abstained" : `expected abstain, got ${shaped.passages.map((p) => `${p.documentId}:${p.line}@${p.distance}`).join(",")}`,
		};
	}
	const expected = c.expected;
	const found = shaped.passages.some((p) => p.documentId === expected.documentId && p.line === expected.line);
	return {
		ok: found,
		detail: found
			? `found at distance ${shaped.passages.find((p) => p.documentId === expected.documentId && p.line === expected.line)?.distance}`
			: `expected ${expected.documentId}:${expected.line}, got ${shaped.passages.map((p) => `${p.documentId}:${p.line}@${p.distance}`).join(", ") || "abstain"}`,
	};
}

/** Seed one company's policies, with the tenant set inside one transaction. */
async function seedEvalData(
	client: import("pg").Client,
	orgId: string,
	policies: PolicyDoc[],
	embeddingEnv: EmbeddingEnv,
): Promise<void> {
	await client.query("BEGIN");
	try {
		await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
		await client.query(`insert into tenants (org_id, tier) values ($1,'shared') on conflict (org_id) do nothing`, [orgId]);
		for (const doc of policies) {
			const passages = validatePolicyDocument(doc.content);
			await client.query(`insert into policy_documents (org_id, document_id, title, updated_at) values ($1,$2,$3,now())
				on conflict (org_id, document_id) do update set title=excluded.title, updated_at=now()`, [orgId, doc.documentId, doc.title]);
			await client.query(`delete from policy_passages where org_id=$1 and document_id=$2`, [orgId, doc.documentId]);
			for (const p of passages) {
				const vector = formatVectorForPg(await embedText(p.content, embeddingEnv));
				await client.query(`insert into policy_passages (org_id, document_id, line, content, embedding) values ($1,$2,$3,$4,$5::vector)`,
					[orgId, doc.documentId, p.line, p.content, vector]);
			}
		}
		await client.query("COMMIT");
	} catch (err) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw err;
	}
}

/** Real pgvector retrieval, with the tenant set inside one transaction per question. */
async function retrieveFromNeon(
	client: import("pg").Client,
	c: EvalCase,
	topK: number,
	embeddingEnv: EmbeddingEnv,
): Promise<PassageRow[]> {
	const queryVector = formatVectorForPg(await embedText(c.query, embeddingEnv));
	await client.query("BEGIN");
	try {
		await client.query("select set_config('app.tenant_id', $1, true)", [c.orgId]);
		const res = await client.query(
			`select document_id, line, content, (embedding <=> $2::vector) as distance
			 from policy_passages where org_id=$1 order by embedding <=> $2::vector limit $3`,
			[c.orgId, queryVector, topK],
		);
		await client.query("COMMIT");
		return res.rows.map((r) => ({
			documentId: String(r.document_id),
			line: Number(r.line),
			content: String(r.content),
			distance: Number(r.distance),
		}));
	} catch (err) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw err;
	}
}

/** CI mode: same question set and threshold, no database and no network. */
function retrieveInMemory(c: EvalCase, topK: number): PassageRow[] {
	const queryVector = deterministicEmbed(c.query);
	const rows: PassageRow[] = [];
	for (const doc of COMPANY_POLICY_SETS[c.orgId] ?? []) {
		for (const passage of validatePolicyDocument(doc.content)) {
			rows.push({
				documentId: doc.documentId,
				line: passage.line,
				content: passage.content,
				distance: cosineDistance(queryVector, deterministicEmbed(passage.content)),
			});
		}
	}
	return rows.sort((a, b) => a.distance - b.distance).slice(0, topK);
}

/** Ask a database for rows belonging to a different company; forced RLS must hide them. */
async function probeIsolation(client: import("pg").Client, database: string, localOrg: string, foreignOrg: string): Promise<IsolationProbe> {
	await client.query("BEGIN");
	try {
		// Pretend to be the other company, then try to read this company's rows.
		// Forced RLS must hide them because org_id <> app.tenant_id.
		await client.query("select set_config('app.tenant_id', $1, true)", [foreignOrg]);
		const foreign = await client.query("select count(*)::int as n from policy_passages where org_id = $1", [localOrg]);
		await client.query("select set_config('app.tenant_id', $1, true)", [localOrg]);
		const local = await client.query("select count(*)::int as n from policy_passages where org_id = $1", [localOrg]);
		await client.query("COMMIT");
		const visible = Number(foreign.rows[0]?.n ?? 0);
		return {
			database,
			queriedAs: foreignOrg,
			visiblePolicyRows: visible,
			ok: visible === 0 && Number(local.rows[0]?.n ?? 0) > 0,
		};
	} catch (err) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw err;
	}
}

function checkQuestionSet(cases: EvalCase[]): void {
	const a = cases.filter((c) => c.orgId === "company-a");
	const b = cases.filter((c) => c.orgId === "company-b");
	if (cases.length !== 12 || a.length !== 6 || b.length !== 6) {
		throw new Error(`Eval set must contain exactly 12 cases: 6 company-a and 6 company-b. Got ${cases.length} total.`);
	}
	for (const group of [a, b]) {
		const abstains = group.filter((c) => c.expected.type === "abstain").length;
		const answerable = group.filter((c) => c.expected.type === "passage").length;
		if (answerable !== 5 || abstains !== 1) throw new Error("Each company must have 5 answerable + 1 abstention case.");
	}
}

async function main(): Promise<void> {
	const evalFile = JSON.parse(fs.readFileSync(EVAL_PATH, "utf8")) as EvalFile;
	const inMemory = process.argv.includes("--in-memory");
	const threshold = parseDistanceThreshold(
		process.env.SEARCH_DISTANCE_THRESHOLD ||
			readDevVar("SEARCH_DISTANCE_THRESHOLD") ||
			String(inMemory ? DETERMINISTIC_SEARCH_DISTANCE_THRESHOLD : evalFile.defaults.threshold),
	);
	const topK = Number(process.env.SEARCH_TOP_K || evalFile.defaults.topK || 3);
	const ownerUrl = process.env.MIGRATION_DATABASE_URL || readDevVar("MIGRATION_DATABASE_URL");
	const dedicatedUrl = process.env.DEDICATED_MIGRATION_DATABASE_URL || readDevVar("DEDICATED_MIGRATION_DATABASE_URL");
	if (!inMemory && !ownerUrl) {
		throw new Error("MIGRATION_DATABASE_URL is required for the Neon run. Use --in-memory for the CI run (no database, no Workers AI).");
	}
	checkQuestionSet(evalFile.cases);

	const embeddingEnv: EmbeddingEnv = inMemory ? DETERMINISTIC_ENV : makeEmbeddingEnv(STEP_DIR);
	const model = inMemory ? "deterministic local embedder (CI only)" : "@cf/baai/bge-m3";
	const report: Array<CaseResult & { id: string; orgId: string; expected: EvalCase["expected"] }> = [];
	const isolation: IsolationProbe[] = [];
	let found = 0;
	let foundTotal = 0;
	let abstainCorrect = 0;
	let abstainTotal = 0;

	const record = (c: EvalCase, result: CaseResult) => {
		report.push({ id: c.id, orgId: c.orgId, expected: c.expected, ...result });
		if (c.expected.type === "passage") {
			foundTotal += 1;
			if (result.ok) found += 1;
		} else {
			abstainTotal += 1;
			if (result.ok) abstainCorrect += 1;
		}
	};

	if (inMemory) {
		for (const c of evalFile.cases) record(c, evaluate(c, retrieveInMemory(c, topK), threshold));
	} else {
		const targets: DbTarget[] = dedicatedUrl && dedicatedUrl !== ownerUrl
			? [
				{ label: "shared", url: ownerUrl, orgs: ["company-a"] },
				{ label: "dedicated", url: dedicatedUrl, orgs: ["company-b"] },
			]
			: [{ label: "shared", url: ownerUrl, orgs: ["company-a", "company-b"] }];
		for (const target of targets) {
			await withPgClient(target.url, async (client) => {
				for (const orgId of target.orgs) {
					await seedEvalData(client, orgId, COMPANY_POLICY_SETS[orgId] ?? [], embeddingEnv);
				}
				for (const c of evalFile.cases.filter((item) => target.orgs.includes(item.orgId))) {
					record(c, evaluate(c, await retrieveFromNeon(client, c, topK, embeddingEnv), threshold));
				}
				// Shared-only run keeps both companies in one database, so probe there too.
				// On a dedicated database the foreign org has no rows at all; the probe still
				// proves the current tenant cannot see the other company's passages.
				{
					const localOrg = target.orgs[0];
					const foreign = localOrg === "company-a" ? "company-b" : "company-a";
					// The owner role can bypass RLS; use the Worker's app_connector role.
				isolation.push(await withPgClient(connectorUrlFor(target.url), (probeClient) => probeIsolation(probeClient, target.label, localOrg, foreign)));
				}
			});
		}
	}

	const foundRate = foundTotal ? found / foundTotal : 0;
	const abstainRate = abstainTotal ? abstainCorrect / abstainTotal : 0;
	const isolationOk = isolation.every((p) => p.ok);
	const summary = {
		mode: inMemory ? "in-memory deterministic (CI, no database)" : "Neon pgvector with real Workers AI embeddings",
		model,
		dimensions: 1024,
		threshold,
		topK,
		foundInTopK: found,
		foundTotal,
		foundRate: Number(foundRate.toFixed(4)),
		correctAbstentions: abstainCorrect,
		abstentionsTotal: abstainTotal,
		abstentionRate: Number(abstainRate.toFixed(4)),
		wrongTenantLeaks: isolation.filter((p) => !p.ok).length,
		isolationOk,
		pass: foundRate >= 0.8 && abstainRate >= 1 && isolationOk,
	};
	const output = { summary, isolation, report };
	console.log(JSON.stringify(output, null, 2));
	fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2));
	console.log(`Wrote ${OUT_PATH}`);
	if (!summary.pass) {
		console.error("Retrieval eval FAILED baseline (need found-in-top-3 >= 0.80, abstentions == 100%, and no wrong-tenant leak).");
		process.exit(1);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
