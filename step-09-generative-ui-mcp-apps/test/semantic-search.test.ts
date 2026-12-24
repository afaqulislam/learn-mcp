import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	assertEmbeddingDimensions,
	DETERMINISTIC_SEARCH_DISTANCE_THRESHOLD,
	deterministicEmbed,
	EMBEDDING_DIMENSIONS,
	extractEmbeddingVector,
	formatVectorForPg,
	normalizeDocumentId,
	parseDistanceThreshold,
	validatePolicyDocument,
} from "../src/embeddings.ts";
import { shapeProductHits, shapeSearchPolicyResult } from "../src/retrieval.ts";
import { createServer } from "../src/server.ts";
import { COMPANY_POLICY_SETS } from "../src/policy-data.ts";
import type { TenantContext } from "../src/tenant.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STEP_DIR = path.resolve(__dirname, "..");

type EvalCase = {
	id: string;
	orgId: string;
	query: string;
	expected: { type: "passage"; documentId: string; line: number } | { type: "abstain" };
};

function cosineDistance(a: number[], b: number[]): number {
	let dot = 0;
	for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
	// Deterministic embeddings are unit length, so this is cosine distance.
	return 1 - dot;
}

async function connect(ctx: TenantContext) {
	const server = createServer(
		{
			routing: { sharedConnectionString: "postgres://unused.local/test" },
			embeddingEnv: { EMBEDDING_MODE: "deterministic" },
		},
		async () => ctx,
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "STEP08-semantic-test", version: "0.0.1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

const MEMBER_CTX: TenantContext = {
	orgId: "org-test",
	userId: "user-member",
	role: "member",
	tier: "shared",
	requestId: "req-member",
};

describe("Step 09 embeddings", () => {
	it("produces validated 1024-dimension vectors without any network call", async () => {
		const vector = assertEmbeddingDimensions(deterministicEmbed("cold storage for vaccines"));
		expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
		expect(vector.every((n) => Number.isFinite(n))).toBe(true);
		expect(() => formatVectorForPg([0.1, 0.2])).toThrow(/dimension mismatch/i);
	});

	it("extracts vectors from the Workers AI response shapes", () => {
		const vector = deterministicEmbed("returns policy");
		expect(extractEmbeddingVector({ data: [vector] })).toEqual(vector);
		expect(extractEmbeddingVector({ result: { data: [vector] } })).toEqual(vector);
		expect(() => extractEmbeddingVector({ data: [] })).toThrow();
	});

	it("splits documents into one numbered passage per rule and enforces limits", () => {
		const passages = validatePolicyDocument("First rule.\n\nSecond rule.\nThird rule.");
		expect(passages.map((p) => p.line)).toEqual([1, 3, 4]);
		expect(passages.every((p) => p.content.split(".").length === 2)).toBe(true);
		expect(() => validatePolicyDocument("a".repeat(12_001))).toThrow(/too large/i);
		expect(() => validatePolicyDocument(Array.from({ length: 61 }, (_, i) => `rule ${i}`).join("\n"))).toThrow(/too many passages/i);
	});

	it("rejects tenant selectors and malformed document ids", () => {
		expect(normalizeDocumentId("discount-policy")).toBe("discount-policy");
		// A colon-shaped tenant key is not a valid document id; strict tool schemas
		// separately reject org_id/company_id/user_id as input fields.
		expect(() => normalizeDocumentId("org:other:discount-policy")).toThrow();
		expect(normalizeDocumentId("company_id")).toBe("company_id");
		expect(() => normalizeDocumentId("a")).toThrow();
	});

	it("validates the distance threshold", () => {
		expect(parseDistanceThreshold(undefined)).toBeGreaterThan(0);
		expect(parseDistanceThreshold("0.35")).toBe(0.35);
		expect(() => parseDistanceThreshold("1.5x")).toThrow();
		expect(() => parseDistanceThreshold("-1")).toThrow();
	});
});

describe("Step 09 retrieval shaping", () => {
	it("returns cited passages and similarity, capped at three", () => {
		const shaped = shapeSearchPolicyResult({
			query: "discount question",
			threshold: 0.5,
			rows: [0, 1, 2, 3].map((i) => ({
				orgId: "org-test",
				documentId: `doc-${i}`,
				line: i + 1,
				content: `rule ${i}`,
				distance: 0.1 + i * 0.1,
				similarity: 0,
			})),
		});
		expect(shaped.abstained).toBe(false);
		expect(shaped.passages).toHaveLength(3);
		expect(shaped.passages[0]).toMatchObject({ documentId: "doc-0", line: 1 });
		// pgvector cosine distance 0.1 means cosine similarity 0.9 (1 - distance).
		expect(shaped.passages[0]?.similarity).toBeCloseTo(0.9, 6);
	});

	it("abstains when no passage is within the threshold", () => {
		const shaped = shapeSearchPolicyResult({
			query: "off topic",
			threshold: 0.45,
			rows: [{ orgId: "org-test", documentId: "doc", line: 1, content: "rule", distance: 0.9, similarity: 0 }],
		});
		expect(shaped.abstained).toBe(true);
		expect(shaped.passages).toEqual([]);
		expect(shaped.message).toMatch(/do not cover/i);
	});

	it("shapes product hits with similarity", () => {
		const shaped = shapeProductHits([
			{ productId: "P1", name: "Cooler", sku: "SKU-1", description: "insulated", catalogPrice: "10.00", distance: 0.2, similarity: 0 },
		]);
		expect(shaped[0]?.similarity).toBeCloseTo(0.8, 6);
	});
});

describe("Step 09 tool contracts", () => {
	it("strict schemas reject tenant selectors on new tools", async () => {
		const { client } = await connect(MEMBER_CTX);
		for (const [name, args] of [
			["search_sales_policy", { query: "discount rule", org_id: "org-other" }],
			["find_products", { query: "cooler", company_id: "org-other" }],
			["add_policy_document", { document_id: "discount-policy", title: "Discount", content: "rule", user_id: "user-other" }],
		] as const) {
			const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
			expect(result.isError, `${name} rejects tenant selectors`).toBe(true);
			expect(JSON.stringify(result.content)).toMatch(/unrecognized|unexpected|additional/i);
		}
	});

	it("refuses add_policy_document for members and for invalid tenant context", async () => {
		const asMember = await connect(MEMBER_CTX);
		const denied = await asMember.client.callTool({
			name: "add_policy_document",
			arguments: { document_id: "discount-policy", title: "Discount", content: "Only 5 percent." },
		});
		expect(denied.isError).toBe(true);
		expect(JSON.stringify(denied.content)).toMatch(/admin/i);

		const noTenant = await connect({ ...MEMBER_CTX, role: "none" });
		const noTenantArgs: Record<string, Record<string, unknown>> = {
			search_sales_policy: { query: "discount rule" },
			find_products: { query: "cooler" },
			add_policy_document: { document_id: "doc", title: "Doc", content: "rule" },
		};
		for (const [name, args] of Object.entries(noTenantArgs)) {
			const result = await noTenant.client.callTool({ name, arguments: args });
			expect(result.isError, `${name} fails closed`).toBe(true);
			expect(JSON.stringify(result.content)).toMatch(/forbidden/i);
		}
	});
});

describe("Step 09 retrieval question set (deterministic embedder, no network)", () => {
	it("measures found-in-top-three and correct abstentions at the configured threshold", () => {
		const evalFile = JSON.parse(
			fs.readFileSync(path.join(STEP_DIR, "evals", "retrieval.json"), "utf8"),
		) as { defaults: { threshold: number; topK: number }; cases: EvalCase[] };
		// This suite uses the deterministic embedder; its distance scale needs 0.75.
		const threshold = DETERMINISTIC_SEARCH_DISTANCE_THRESHOLD;
		const cases = evalFile.cases;
		expect(cases).toHaveLength(12);
		expect(cases.filter((c) => c.orgId === "company-a")).toHaveLength(6);
		expect(cases.filter((c) => c.orgId === "company-b")).toHaveLength(6);

		const passageIndex = new Map<string, Array<{ documentId: string; line: number; content: string; distance: number }>>();
		for (const orgId of ["company-a", "company-b"]) {
			const rows: Array<{ documentId: string; line: number; content: string; distance: number }> = [];
			for (const doc of COMPANY_POLICY_SETS[orgId] ?? []) {
				for (const passage of validatePolicyDocument(doc.content)) {
					rows.push({ documentId: doc.documentId, line: passage.line, content: passage.content, distance: 0 });
				}
			}
			passageIndex.set(orgId, rows);
		}

		let found = 0;
		let foundTotal = 0;
		let abstainCorrect = 0;
		let abstainTotal = 0;
		const details: string[] = [];
		for (const c of cases) {
			const queryVector = deterministicEmbed(c.query);
			const rows = (passageIndex.get(c.orgId) ?? []).map((r) => ({
				...r,
				distance: cosineDistance(queryVector, deterministicEmbed(r.content)),
			}));
			rows.sort((a, b) => a.distance - b.distance);
			const shaped = shapeSearchPolicyResult({
				query: c.query,
				threshold,
				rows: rows.slice(0, evalFile.defaults.topK).map((r) => ({
					orgId: c.orgId,
					documentId: r.documentId,
					line: r.line,
					content: r.content,
					distance: r.distance,
					similarity: 0,
				})),
			});
			if (c.expected.type === "abstain") {
				abstainTotal += 1;
				if (shaped.abstained) abstainCorrect += 1;
				else details.push(`${c.id}: expected abstain, got ${shaped.passages.map((p) => `${p.documentId}:${p.line}@${p.distance}`).join(",")}`);
			} else {
				foundTotal += 1;
				const expected = c.expected;
				const hit = shaped.passages.some((p) => p.documentId === expected.documentId && p.line === expected.line);
				if (hit) found += 1;
				else details.push(`${c.id}: expected ${expected.documentId}:${expected.line}, got ${shaped.passages.map((p) => `${p.documentId}:${p.line}@${p.distance}`).join(",") || "abstain"}`);
			}
		}

		// Evidence used to tune the threshold; this is the deterministic CI baseline.
		console.log(JSON.stringify({ threshold, found, foundTotal, abstainCorrect, abstainTotal, details }, null, 2));
		expect(found / foundTotal).toBeGreaterThanOrEqual(0.8);
		expect(abstainCorrect / abstainTotal).toBe(1);
	});
});
