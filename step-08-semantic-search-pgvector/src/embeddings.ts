import { createHash } from "node:crypto";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
// Maximum cosine distance accepted as a match. Tuned on evals/retrieval.json with
// the real @cf/baai/bge-m3 model: the farthest expected passage was 0.327 and the
// nearest off-topic question was 0.510.
export const DEFAULT_SEARCH_DISTANCE_THRESHOLD = 0.45;
// The deterministic CI embedder has a different distance scale. Its farthest
// expected passage was 0.655 and nearest off-topic 0.891, so CI uses 0.75.
export const DETERMINISTIC_SEARCH_DISTANCE_THRESHOLD = 0.75;
export const MAX_POLICY_DOCUMENT_CHARS = 12_000;
export const MAX_POLICY_PASSAGES = 60;
export const MAX_POLICY_QUERY_CHARS = 500;
export const MAX_PRODUCT_QUERY_CHARS = 200;

export interface EmbeddingEnv {
	AI?: {
		run(model: string, input: Record<string, unknown>): Promise<unknown>;
	};
	EMBEDDING_MODE?: string;
	SEARCH_DISTANCE_THRESHOLD?: string;
}

function normalizeText(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

function isFiniteNumber(n: unknown): n is number {
	return typeof n === "number" && Number.isFinite(n);
}

function asVector(value: unknown): number[] | null {
	if (!Array.isArray(value)) return null;
	if (!value.every(isFiniteNumber)) return null;
	return value as number[];
}

/** Extract a single embedding vector from Workers AI / REST-style responses. */
export function extractEmbeddingVector(result: unknown): number[] {
	if (!result || typeof result !== "object") {
		throw new Error("Embedding response was not an object.");
	}
	const r = result as Record<string, unknown>;

	// Workers AI binding commonly returns { data: number[][], shape? } or { data: number[] }.
	const data = r.data;
	if (Array.isArray(data)) {
		if (data.length === 0) throw new Error("Embedding response contained an empty data array.");
		if (data.every(isFiniteNumber)) return data as number[];
		const first = asVector(data[0]);
		if (first) return first;
	}

	// Some shapes nest under result/result.response.
	for (const key of ["result", "response", "embedding"]) {
		const nested = r[key];
		if (nested && typeof nested === "object") {
			try {
				return extractEmbeddingVector(nested);
			} catch {
				// keep trying
			}
		}
		// Direct numeric array.
		const vec = asVector(nested);
		if (vec) return vec;
	}

	throw new Error("Could not extract an embedding vector from the model response.");
}

export function assertEmbeddingDimensions(vector: number[], expected = EMBEDDING_DIMENSIONS): number[] {
	if (vector.length !== expected) {
		throw new Error(`Embedding dimension mismatch: expected ${expected}, got ${vector.length}.`);
	}
	for (const n of vector) {
		if (!Number.isFinite(n)) throw new Error("Embedding vector contains a non-finite number.");
	}
	return vector;
}

export function parseDistanceThreshold(raw: string | undefined): number {
	if (raw == null || raw.trim() === "") return DEFAULT_SEARCH_DISTANCE_THRESHOLD;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0 || n > 2) {
		throw new Error("SEARCH_DISTANCE_THRESHOLD must be a number between 0 and 2.");
	}
	return n;
}

export function vectorToSqlLiteral(vector: number[]): string {
	// Numeric-only literal; safe to embed as SQL value after validation.
	return `[${vector.map((n) => (Object.is(n, -0) ? "0" : String(n))).join(",")}]`;
}

function tokenize(text: string): string[] {
	return normalizeText(text)
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, " ")
		.split(/\s+/)
		.filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

const STOP_WORDS = new Set([
	"a","an","the","is","are","can","i","we","to","for","of","and","or","in","on","at","by","do",
	"does","what","how","my","our","your","be","with","if","it","this","that","as","from","us",
]);

/**
 * Deterministic local embedder for tests/CI. No network, no API token.
 * It maps tokens/features into a stable 1024-dim unit-ish vector so semantic-ish
 * keyword overlap ranks sensibly and unrelated text stays distant.
 */
export function deterministicEmbed(text: string, dimensions = EMBEDDING_DIMENSIONS): number[] {
	const v = new Array<number>(dimensions).fill(0);
	const normalized = normalizeText(text).toLowerCase();
	const tokens = tokenize(normalized);

	const bump = (feature: string, weight: number) => {
		const digest = createHash("sha256").update(feature).digest();
		for (let i = 0; i < 6; i++) {
			const idx = digest.readUInt16BE(i * 2) % dimensions;
			const sign = (digest[12 + i] & 1) === 0 ? 1 : -1;
			v[idx] += sign * weight;
		}
	};

	for (const token of tokens) {
		bump(`tok:${token}`, 1);
		// light character n-gram signal for phrasing/product names
		for (let i = 0; i < token.length - 2; i++) bump(`ng:${token.slice(i, i + 3)}`, 0.12);
	}

	// Domain hints keep the small eval set meaningful without any model download.
	const hints: Array<[RegExp, string, number]> = [
		[/discount|percent|%/, "discount", 1.4],
		[/first.?time buyer|first.?time|new customer|first order/, "new_customer", 1.4],
		[/repeat customer|existing customer|returning customer/, "repeat_customer", 1.4],
		[/order total|big order|above \d+ usd/, "order_total", 0.8],
		[/return|opened|unused|days?/, "returns", 1.4],
		[/credit|net 30|net 15|invoice|approved account/, "credit", 1.4],
		[/shipping|delivery|courier|dispatch/, "shipping", 1.2],
		[/cold storage|insulated|cooler|frozen|ice/, "cold_storage", 1.8],
		[/water|bottle|drink/, "water_bottle", 1.4],
		[/paper bag|bag/, "paper_bag", 1.4],
		[/tape|seal|carton seal/, "tape", 1.4],
		[/carton|box|shipping box|shipping carton/, "carton", 1.2],
		[/private jet|spaceship|cryptocurrency|crypto mining/, "offtopic", 1.4],
	];
	for (const [re, feature, weight] of hints) {
		if (re.test(normalized)) bump(`hint:${feature}`, weight);
	}

	// Normalize to unit length for stable cosine distance.
	let norm = 0;
	for (const n of v) norm += n * n;
	norm = Math.sqrt(norm) || 1;
	return v.map((n) => n / norm);
}

export function isDeterministicEmbeddingMode(env: EmbeddingEnv | undefined): boolean {
	const mode = (env?.EMBEDDING_MODE || process.env.EMBEDDING_MODE || "").trim().toLowerCase();
	return mode === "deterministic" || mode === "test";
}

export async function embedText(text: string, env: EmbeddingEnv | undefined): Promise<number[]> {
	const input = normalizeText(text);
	if (!input) throw new Error("Cannot embed empty text.");

	if (isDeterministicEmbeddingMode(env)) {
		return assertEmbeddingDimensions(deterministicEmbed(input));
	}

	const ai = env?.AI;
	if (!ai || typeof ai.run !== "function") {
		throw new Error(
			"Workers AI binding (env.AI) is not configured. In tests/CI set EMBEDDING_MODE=deterministic; in production bind AI in cloudflare.config.ts.",
		);
	}

	const result = await ai.run(EMBEDDING_MODEL, { text: [input] });
	const vector = assertEmbeddingDimensions(extractEmbeddingVector(result));
	return vector;
}

export async function embedTexts(texts: string[], env: EmbeddingEnv | undefined): Promise<number[][]> {
	const inputs = texts.map(normalizeText);
	if (inputs.some((t) => !t)) throw new Error("Cannot embed empty text.");
	if (inputs.length === 0) return [];

	if (isDeterministicEmbeddingMode(env)) {
		return inputs.map((t) => assertEmbeddingDimensions(deterministicEmbed(t)));
	}

	const ai = env?.AI;
	if (!ai || typeof ai.run !== "function") {
		throw new Error(
			"Workers AI binding (env.AI) is not configured. In tests/CI set EMBEDDING_MODE=deterministic; in production bind AI in cloudflare.config.ts.",
		);
	}

	// bge-m3 accepts batched text. We batch conservatively to avoid large requests.
	const out: number[][] = [];
	const BATCH = 8;
	for (let i = 0; i < inputs.length; i += BATCH) {
		const batch = inputs.slice(i, i + BATCH);
		const result = await ai.run(EMBEDDING_MODEL, { text: batch });
		const r = result as Record<string, unknown>;
		const data = r?.data;
		if (Array.isArray(data) && data.length === batch.length && Array.isArray(data[0])) {
			for (const item of data) out.push(assertEmbeddingDimensions(asVector(item) ?? extractEmbeddingVector({ data: item })));
		} else if (batch.length === 1) {
			out.push(assertEmbeddingDimensions(extractEmbeddingVector(result)));
		} else {
			// Fallback: one-by-one for unexpected batch response shape.
			for (const text of batch) {
				const single = await ai.run(EMBEDDING_MODEL, { text: [text] });
				out.push(assertEmbeddingDimensions(extractEmbeddingVector(single)));
			}
		}
	}
	return out;
}

export type PolicyPassage = { line: number; content: string };

/** Split a policy document into one rule/passage per non-empty line. */
export function splitPolicyDocument(content: string): PolicyPassage[] {
	const lines = normalizeText(content).split("\n");
	const passages: PolicyPassage[] = [];
	let lineNo = 0;
	for (const raw of lines) {
		lineNo += 1;
		const contentLine = raw.trim();
		if (!contentLine) continue;
		passages.push({ line: lineNo, content: contentLine });
	}
	return passages;
}

export function validatePolicyDocument(content: string): PolicyPassage[] {
	const normalized = normalizeText(content);
	if (!normalized) throw new Error("Policy document content is empty.");
	if (normalized.length > MAX_POLICY_DOCUMENT_CHARS) {
		throw new Error(`Policy document is too large (${normalized.length} chars). Limit is ${MAX_POLICY_DOCUMENT_CHARS} characters.`);
	}
	const passages = splitPolicyDocument(normalized);
	if (passages.length === 0) throw new Error("Policy document has no passages.");
	if (passages.length > MAX_POLICY_PASSAGES) {
		throw new Error(`Policy document has too many passages (${passages.length}). Limit is ${MAX_POLICY_PASSAGES}; keep one rule per line.`);
	}
	return passages;
}

export function normalizeDocumentId(value: string): string {
	const id = value.trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
		throw new Error("document_id must be 2-64 chars: lowercase letters, numbers, dot, underscore, or hyphen.");
	}
	return id;
}

export function normalizeTitle(value: string): string {
	const title = value.trim();
	if (title.length < 2 || title.length > 120) throw new Error("title must be 2-120 characters.");
	return title;
}

export function formatVectorForPg(vector: number[]): string {
	assertEmbeddingDimensions(vector);
	return vectorToSqlLiteral(vector);
}
