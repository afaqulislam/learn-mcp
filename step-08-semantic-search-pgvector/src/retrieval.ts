import { createHash } from "node:crypto";

export interface RetrievalPassage {
	orgId: string;
	documentId: string;
	line: number;
	content: string;
}

export interface RetrievalHit extends RetrievalPassage {
	distance: number;
	similarity: number;
}

export interface SearchPolicyResult {
	ok: true;
	query: string;
	abstained: boolean;
	threshold: number;
	message: string;
	passages: RetrievalHit[];
}

export interface FindProductResultRow {
	productId: string;
	name: string;
	sku: string;
	description: string;
	catalogPrice: string;
	distance: number;
	similarity: number;
}

function distanceToSimilarity(distance: number): number {
	// pgvector's cosine distance operator (<=>) returns 1 - cosine_similarity,
	// so the cosine similarity shown to the model is 1 - distance. Distance
	// itself stays the single source of truth for the threshold comparison.
	const d = Math.max(0, Math.min(2, distance));
	return Number((1 - d).toFixed(6));
}

export function shapeSearchPolicyResult(args: {
	query: string;
	threshold: number;
	rows: RetrievalHit[];
}): SearchPolicyResult {
	const passages = args.rows
		.filter((r) => r.distance <= args.threshold)
		.slice(0, 3);
	const abstained = passages.length === 0;
	return {
		ok: true,
		query: args.query,
		abstained,
		threshold: args.threshold,
		message: abstained
			? "The company policies do not cover this question. Say that clearly and do not guess a policy answer."
			: "Use only these cited passages. Cite the document and line for every policy claim.",
		passages: passages.map((p) => ({
			...p,
			similarity: Number(distanceToSimilarity(p.distance).toFixed(6)),
			distance: Number(p.distance.toFixed(6)),
		})),
	};
}

export function shapeProductHits(rows: FindProductResultRow[]): FindProductResultRow[] {
	return rows.map((r) => ({
		...r,
		similarity: Number(distanceToSimilarity(r.distance).toFixed(6)),
		distance: Number(r.distance.toFixed(6)),
	}));
}

export function stableId(prefix: string, value: string): string {
	return `${prefix}-${createHash("sha1").update(value).digest("hex").slice(0, 10)}`;
}
