import { build } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const widgets = ["orders-table", "sales-chart", "order-form"];
const outRoot = path.join(root, ".tmp-widgets");
const generatedDir = path.join(root, "src", "widgets", "generated");

function inlineAssets(html, assets) {
  let out = html;
  out = out.replace(/<script\s+type="module"[^>]*src="([^"]+)"[^>]*><\/script>/g, (_m, src) => {
    const key = src.replace(/^\//, "");
    const content = assets.get(key);
    if (!content) return _m;
    return `<script type="module">\n${content}\n</script>`;
  });
  out = out.replace(/<link\s+rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_m, href) => {
    const key = href.replace(/^\//, "");
    const content = assets.get(key);
    if (!content) return _m;
    return `<style>\n${content}\n</style>`;
  });
  return out;
}

async function readAssets(dir) {
  const assets = new Map();
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const rel = path.relative(dir, full).replace(/\\/g, "/");
        assets.set(rel, await fs.readFile(full, "utf8"));
      }
    }
  }
  await walk(dir);
  return assets;
}

await fs.mkdir(generatedDir, { recursive: true });

for (const name of widgets) {
  const entryDir = path.join(root, "widgets", name);
  const outDir = path.join(outRoot, name);
  await fs.rm(outDir, { recursive: true, force: true });

  await build({
    configFile: false,
    root: entryDir,
    plugins: [react()],
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    build: {
      outDir,
      emptyOutDir: true,
      cssCodeSplit: false,
      assetsInlineLimit: 100_000_000,
      modulePreload: false,
      chunkSizeWarningLimit: 2000,
      rollupOptions: {
        input: path.join(entryDir, "index.html"),
        output: {
          codeSplitting: false,
        },
      },
    },
    logLevel: "warn",
  });

  const assets = await readAssets(outDir);
  const html = assets.get("index.html");
  if (!html) throw new Error(`Missing built index.html for ${name}`);
  const inlined = inlineAssets(html, assets);
  const ts = `export const ${name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())}Html = ${JSON.stringify(inlined)} as string;\n`;
  await fs.writeFile(path.join(generatedDir, `${name}.html.ts`), ts, "utf8");
  console.log(`built widget ${name} (${Buffer.byteLength(inlined, "utf8")} bytes)`);
}

await fs.rm(outRoot, { recursive: true, force: true });
console.log("widgets built");
