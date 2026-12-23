import type { EmbeddingEnv } from "../src/embeddings.ts";

export interface PolicyDoc {
	documentId: string;
	title: string;
	content: string;
}

export const COMPANY_A_POLICIES: PolicyDoc[] = [
	{
		documentId: "discount-policy",
		title: "Discount Policy",
		content: [
			"New customers may receive at most 5 percent discount on their first order.",
			"Repeat customers may receive at most 10 percent discount when the order total is above 500 USD.",
			"Discounts above these limits require written approval from a sales admin.",
		].join("\n"),
	},
	{
		documentId: "returns-policy",
		title: "Returns Policy",
		content: [
			"Unused items may be returned within 14 days of delivery with a receipt.",
			"Opened items may be returned only if they are defective or damaged on arrival.",
			"Custom printed items are not returnable unless defective.",
		].join("\n"),
	},
	{
		documentId: "credit-terms",
		title: "Credit Terms",
		content: [
			"Approved business accounts may pay on Net 30 invoice terms.",
			"Late invoices older than 30 days pause new credit orders until the balance is cleared.",
			"New accounts without approval must pay before dispatch.",
		].join("\n"),
	},
];

export const COMPANY_B_POLICIES: PolicyDoc[] = [
	{
		documentId: "discount-policy",
		title: "Discount Policy",
		content: [
			"New customers may receive at most 8 percent discount on their first order.",
			"Repeat customers may receive at most 15 percent discount when the order total is above 500 USD.",
			"Discounts above these limits require written approval from a sales admin.",
		].join("\n"),
	},
	{
		documentId: "returns-policy",
		title: "Returns Policy",
		content: [
			"Unused items may be returned within 30 days of delivery with a receipt.",
			"Opened items may be returned only if they are defective or damaged on arrival.",
			"Custom printed items are not returnable unless defective.",
		].join("\n"),
	},
	{
		documentId: "credit-terms",
		title: "Credit Terms",
		content: [
			"Approved business accounts may pay on Net 15 invoice terms.",
			"Late invoices older than 15 days pause new credit orders until the balance is cleared.",
			"New accounts without approval must pay before dispatch.",
		].join("\n"),
	},
];

export const COMPANY_POLICY_SETS: Record<string, PolicyDoc[]> = {
	"company-a": COMPANY_A_POLICIES,
	"company-b": COMPANY_B_POLICIES,
};

// One source of truth: the threshold documented in evals/retrieval.json and used by tools.
export { DEFAULT_SEARCH_DISTANCE_THRESHOLD as DEFAULT_EVAL_THRESHOLD } from "./embeddings.ts";

export const DETERMINISTIC_ENV: EmbeddingEnv = { EMBEDDING_MODE: "deterministic" };
