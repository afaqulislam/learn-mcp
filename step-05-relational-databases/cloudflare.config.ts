import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			AUTH_DB: bindings.d1({ id: "3eba7676-9a08-45db-90dc-3cdee8956b92" }),
		},
	},
});
