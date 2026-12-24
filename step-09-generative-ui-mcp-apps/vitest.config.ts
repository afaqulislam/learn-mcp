import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		// Tests must never call Workers AI or any remote binding; use the local embedder.
		env: { EMBEDDING_MODE: "deterministic", SEARCH_DISTANCE_THRESHOLD: "0.75" },
		// The integration files share one Neon branch, so run them one at a time.
		fileParallelism: false,
		// Integration tests talk to a Neon branch that may wake from scale-to-zero;
		// a cold connection can take longer than two minutes.
		testTimeout: 300_000,
		hookTimeout: 300_000,
	},
});
