import path from "node:path";
import { fileURLToPath } from "node:url";
import { withPgClient } from "../src/db.ts";
import { embedText, formatVectorForPg, validatePolicyDocument, parseDistanceThreshold, type EmbeddingEnv } from "../src/embeddings.ts";
import { COMPANY_POLICY_SETS } from "../src/policy-data.ts";
import { makeEmbeddingEnv, readDevVar as readLocalVar } from "./embedding-env.ts";
import { seedOrgFromDemo } from "./seed.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STEP_DIR = path.resolve(__dirname, "..");
const readDevVar = (name: string): string => readLocalVar(STEP_DIR, name);

function loadDbUrl(name: string): string {
	const v = readDevVar(name);
	if (!v) throw new Error(`${name} is required (set in environment or .dev.vars).`);
	return v;
}

function getArg(flag: string): string | undefined {
	const idx = process.argv.indexOf(flag);
	if (idx === -1) return undefined;
	return process.argv[idx + 1];
}

async function embedDocumentForOrg(args: {
	client: import("pg").Client;
	orgId: string;
	documentId: string;
	title: string;
	content: string;
	embeddingEnv: EmbeddingEnv;
}) {
	const passages = validatePolicyDocument(args.content);
	const vectors: number[][] = [];
	for (const p of passages) {
		vectors.push(await embedText(p.content, args.embeddingEnv));
	}
	await args.client.query("BEGIN");
	try {
		await args.client.query("select set_config('app.tenant_id', $1, true)", [args.orgId]);
		await args.client.query(
			`insert into policy_documents (org_id, document_id, title, updated_at)
			 values ($1,$2,$3,now())
			 on conflict (org_id, document_id) do update set title=excluded.title, updated_at=now()`,
			[args.orgId, args.documentId, args.title],
		);
		await args.client.query(`delete from policy_passages where org_id=$1 and document_id=$2`, [args.orgId, args.documentId]);
		for (let i = 0; i < passages.length; i++) {
			await args.client.query(
				`insert into policy_passages (org_id, document_id, line, content, embedding)
				 values ($1,$2,$3,$4,$5::vector)`,
				[args.orgId, args.documentId, passages[i].line, passages[i].content, formatVectorForPg(vectors[i])],
			);
		}
		await args.client.query("COMMIT");
	} catch (err) {
		await args.client.query("ROLLBACK").catch(() => {});
		throw err;
	}
	return passages.length;
}

async function embedProductDescriptions(args: {
	client: import("pg").Client;
	orgId: string;
	embeddingEnv: EmbeddingEnv;
}) {
	await args.client.query("BEGIN");
	let rows: Array<{ product_id: string; description: string }>;
	try {
		await args.client.query("select set_config('app.tenant_id', $1, true)", [args.orgId]);
		const res = await args.client.query(
			`select product_id, description from products where org_id=$1 and description is not null and trim(description) <> '' order by product_id`,
			[args.orgId],
		);
		rows = res.rows as Array<{ product_id: string; description: string }>;
		await args.client.query("COMMIT");
	} catch (err) {
		await args.client.query("ROLLBACK").catch(() => {});
		throw err;
	}
	for (const row of rows) {
		const vector = await embedText(row.description, args.embeddingEnv);
		await args.client.query("BEGIN");
		try {
			await args.client.query("select set_config('app.tenant_id', $1, true)", [args.orgId]);
			await args.client.query(
				`update products set description_embedding=$3::vector where org_id=$1 and product_id=$2`,
				[args.orgId, row.product_id, formatVectorForPg(vector)],
			);
			await args.client.query("COMMIT");
		} catch (err) {
			await args.client.query("ROLLBACK").catch(() => {});
			throw err;
		}
	}
	return rows.length;
}

async function main() {
	const orgA = getArg("--org-a") || readDevVar("COMPANY_A_ORG_ID") || "company-a";
	const orgB = getArg("--org-b") || readDevVar("COMPANY_B_ORG_ID") || "company-b";
	const sharedUrl = loadDbUrl("MIGRATION_DATABASE_URL");
	const dedicatedUrl = readDevVar("DEDICATED_MIGRATION_DATABASE_URL") || sharedUrl;
	const embeddingEnv: EmbeddingEnv = makeEmbeddingEnv(STEP_DIR);
	// Opt-in for real Better Auth organizations: copy the demo sales rows into
	// the verified org before embedding its policy passages and product text.
	const shouldSeed = process.argv.includes("--seed");

	const targets = [
		{ orgId: orgA, url: sharedUrl, label: "shared", policies: COMPANY_POLICY_SETS["company-a"] },
		{ orgId: orgB, url: dedicatedUrl, label: "dedicated", policies: COMPANY_POLICY_SETS["company-b"] },
	];

	for (const target of targets) {
		if (shouldSeed) {
			const counts = await seedOrgFromDemo(target.url, target.orgId);
			console.log(`Seeded ${target.label} ${target.orgId}: ${JSON.stringify(counts)}`);
		}
		await withPgClient(target.url, async (client) => {
			// Ensure tenant row exists for FK.
			await client.query("BEGIN");
			try {
				await client.query("select set_config('app.tenant_id', $1, true)", [target.orgId]);
				await client.query(`insert into tenants (org_id, tier) values ($1, $2) on conflict (org_id) do nothing`, [target.orgId, target.label === "dedicated" ? "dedicated" : "shared"]);
				await client.query("COMMIT");
			} catch (e) { await client.query("ROLLBACK").catch(()=>{}); throw e; }

			let totalPassages = 0;
			for (const doc of target.policies) {
				totalPassages += await embedDocumentForOrg({ client, orgId: target.orgId, documentId: doc.documentId, title: doc.title, content: doc.content, embeddingEnv });
				console.log(`Embedded ${target.label} ${target.orgId} ${doc.documentId}`);
			}
			const products = await embedProductDescriptions({ client, orgId: target.orgId, embeddingEnv });
			console.log(`Done ${target.label} ${target.orgId}: ${totalPassages} passages, ${products} product descriptions embedded.`);
		});
	}

	console.log(`Threshold (reference): ${parseDistanceThreshold(readDevVar("SEARCH_DISTANCE_THRESHOLD"))}`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
