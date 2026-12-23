// ‹ and › on a paper's page: the papers beside it in ePrint's numbering. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

const links = (page: string) => {
  const nav = /<div class="paper-nav">([\s\S]*?)<\/div>/.exec(page)![1];
  const href = (cls: string) => new RegExp(`<a class="grid-nav ${cls}" href="([^"]+)"`).exec(nav)?.[1] ?? null;
  return { newer: href("prev"), older: href("next"), nav };
};

test("a paper links to the newer and the older one, across years, past papers with no title", async () => {
  const t = await testWorker();
  for (const id of ["2025/999", "2025/1000", "2026/001", "2026/002", "2026/003"]) t.paper(id, ["Ada Lovelace"]);
  t.d1.run("UPDATE papers SET title = '', withdrawn = 1 WHERE id = '2026/002'");
  t.d1.run(`UPDATE papers SET title = 'A "quoted" <title>' WHERE id = '2026/003'`);

  const first = links(await t.text("/2026/001"));
  assert.equal(first.newer, "/2026/003");
  assert.equal(first.older, "/2025/1000");
  assert.match(first.nav, /title="2026\/003: A &quot;quoted&quot; &lt;title&gt;"/);
  assert.equal(links(await t.text("/2025/1000")).older, "/2025/999");

  // The ends: no link, but the arrow keeps its place.
  const newest = links(await t.text("/2026/003"));
  assert.equal(newest.newer, null);
  assert.match(newest.nav, /<span class="grid-nav prev off"/);
  assert.equal(links(await t.text("/2025/999")).older, null);
});
