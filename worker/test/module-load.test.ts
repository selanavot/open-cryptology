// Every source file loads on its own. A Worker's upload runs the top level of everything its entry
// imports, in the order that entry reaches it, so an import cycle that is harmless from index.ts
// can break another entry: #296 made textworker.ts reach severity.ts before comments.ts, whose top
// level then called a function that didn't exist yet, and the text Worker's deploy was refused.
// Tests and the dry-run build don't catch that. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // worker/.test-build
const src = join(here, "..", "src");
// textworker.ts needs the Workers runtime (@cloudflare/containers); what it imports of ours is textjob.ts.
const files = readdirSync(src).filter((f) => f.endsWith(".ts") && f !== "textworker.ts");

test("each module can be the first one loaded", async () => {
  assert.ok(files.includes("textjob.ts") && files.includes("index.ts"));
  const outdir = join(here, "load");
  await build({
    entryPoints: files.map((f) => join(src, f)),
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  });
  const failed: string[] = [];
  for (const f of files) {
    try {
      await import(pathToFileURL(join(outdir, f.replace(/\.ts$/, ".mjs"))).href);
    } catch (e) {
      failed.push(`${f}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  assert.deepEqual(failed, []);
});
