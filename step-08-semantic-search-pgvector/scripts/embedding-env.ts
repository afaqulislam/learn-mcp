import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EmbeddingEnv } from "../src/embeddings.ts";
import { DETERMINISTIC_ENV } from "../src/policy-data.ts";

/** Read a local value from the environment or the git-ignored .dev.vars file. */
export function readDevVar(stepDir: string, name: string): string {
	const fromEnv = process.env[name]?.trim();
	if (fromEnv) return fromEnv;
	const devVarsPath = path.join(stepDir, ".dev.vars");
	if (!fs.existsSync(devVarsPath)) return "";
	for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).trim() === name) return trimmed.slice(eq + 1).trim();
	}
	return "";
}

/**
 * Last-resort token source for a machine already signed in with the Cloudflare CLI.
 * This keeps a locally stored OAuth token out of .dev.vars and out of chat; it is
 * never written to a tracked file and is only used for Workers AI REST calls.
 */
function localCfOAuthToken(): string {
	const candidates = [
		process.env.CLOUDFLARE_CONFIG_PATH,
		path.join(os.homedir(), ".config", "cloudflare", "config", "default.json"),
		path.join(os.homedir(), "AppData", "Roaming", "xdg.config", "cloudflare", "config", "default.json"),
	];
	for (const candidate of candidates) {
		if (!candidate || !fs.existsSync(candidate)) continue;
		try {
			const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { oauth_token?: unknown };
			if (typeof parsed.oauth_token === "string" && parsed.oauth_token.trim()) return parsed.oauth_token.trim();
		} catch {
			// Try the next known location.
		}
	}
	return "";
}

/**
 * Real model for the measured run; deterministic embedder only when explicitly
 * requested (tests/CI). Both passages and questions use the same @cf/baai/bge-m3.
 */
export function makeEmbeddingEnv(stepDir: string): EmbeddingEnv {
	const mode = (process.env.EMBEDDING_MODE || readDevVar(stepDir, "EMBEDDING_MODE") || "").trim().toLowerCase();
	if (mode === "deterministic" || mode === "test") return DETERMINISTIC_ENV;

	const accountId = readDevVar(stepDir, "CLOUDFLARE_ACCOUNT_ID");
	if (!accountId) throw new Error("CLOUDFLARE_ACCOUNT_ID is required for real Workers AI embeddings (set it in .dev.vars).");
	const token = readDevVar(stepDir, "WORKERS_AI_API_TOKEN") || localCfOAuthToken();
	if (!token) {
		throw new Error(
			"WORKERS_AI_API_TOKEN is required for real Workers AI embeddings. Sign in with `cf login` or set WORKERS_AI_API_TOKEN in .dev.vars.",
		);
	}
	return {
		AI: {
			run: async (model: string, input: Record<string, unknown>) => {
				const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify(input),
				});
				const body = await response.text();
				if (!response.ok) throw new Error(`Workers AI error (${response.status}): ${body.slice(0, 200)}`);
				return JSON.parse(body);
			},
		},
	};
}
