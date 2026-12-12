import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			AUTH_DB: bindings.d1({ id: "b7fdd9a4-02c8-491b-943e-a8d818075d23" }),
			// KV namespace "learn-mcp-step-04-notes" must be created in Cloudflare dashboard
			// before deployment, or the ID updated after creation.
			// Binding name is NOTES; the namespace ID must match what was created.
			NOTES: bindings.kv({ id: "22990382d5cb4bea820d2fa660338dba" }),
		},
	},
});
