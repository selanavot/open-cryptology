// /docs/bots: public, linked from where a key is created and from llms.txt; its commands name this site.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker } from "./harness";

test("/docs/bots is public and linked from llms.txt", async () => {
  const t = await testWorker();
  const r = await t.get("/docs/bots");
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.match(page, new RegExp(`${ORIGIN}/api/papers/2024/123/scans`));
  for (const id of ["setup", "key", "find", "post", "scans", "requests", "errors"]) assert.match(page, new RegExp(`<h2 id="${id}">`));
  assert.match(await t.text("/llms.txt"), /\/docs\/bots/);
});
