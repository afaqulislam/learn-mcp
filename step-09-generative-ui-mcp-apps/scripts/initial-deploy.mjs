import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vars = {};
for (const raw of fs.readFileSync(path.join(stepDir, ".dev.vars"), "utf8").split(/\r?\n/)) {
	const line = raw.trim();
	if (!line || line.startsWith("#")) continue;
	const eq = line.indexOf("=");
	if (eq > 0) vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
}
for (const key of ["BETTER_AUTH_SECRET", "BETTER_AUTH_URL"]) {
	if (!vars[key]) throw new Error(`${key} is missing from .dev.vars`);
}
const secretsFile = path.join(os.tmpdir(), "opencode", "step-09-initial-secrets.txt");
fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
fs.writeFileSync(secretsFile, `BETTER_AUTH_SECRET=${vars.BETTER_AUTH_SECRET}\nBETTER_AUTH_URL=${vars.BETTER_AUTH_URL}\n`, { mode: 0o600 });
try {
	const result = spawnSync(process.execPath, [path.join(stepDir, "scripts", "deploy-production.mjs"), "--secrets-file", secretsFile], {
		stdio: "inherit",
		cwd: stepDir,
	});
	process.exit(result.status ?? 1);
} finally {
	fs.rmSync(secretsFile, { force: true });
}
