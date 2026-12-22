// ASSET_VER is a hash of the files pages link by it, so changing one without a new version fails here
// instead of leaving browsers on the old copy for a day.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ASSET_VER } from "../src/layout";

const PUBLIC = new URL("../public/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, PUBLIC));

test("ASSET_VER matches the files it is the version of", () => {
  const layout = readFileSync(new URL("../src/layout.ts", import.meta.url), "utf8");
  const files = [...new Set([...layout.matchAll(/"\/([^"?]+)\?v=\$\{ASSET_VER\}"/g)].map((m) => m[1]!))].sort();
  for (const f of ["static/app.js", "static/style.css"]) assert.ok(files.includes(f), `layout.ts links ${f} by ASSET_VER`);
  const h = createHash("sha256");
  for (const f of files) h.update(`${f}\0`).update(createHash("sha256").update(read(f)).digest());
  const want = h.digest("hex").slice(0, 10);
  assert.equal(ASSET_VER, want, `${files.join(", ")}: one changed. Set ASSET_VER in worker/src/layout.ts to "${want}".`);
});

test("app.js avoids :is(), whose absence in older browsers aborts the script's start-up", () => {
  assert.ok(!/:is\(/.test(readFileSync(new URL("static/app.js", PUBLIC), "utf8")));
});
