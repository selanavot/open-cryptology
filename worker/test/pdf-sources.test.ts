// Credit for where the mirror's PDFs came from: /eprint and llms.txt link the sources, and a paper's
// Versions row links each copy's source. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { sourceHref } from "../src/versions";

const ID = "2024/123";
const GH = "https://github.com/arturo-kong/IACR-eprint-mirror";
const GH_FIRST = "https://github.com/tuxxy/IACR-eprint-mirror"; // the original mirror, which GH updates

test("/eprint and llms.txt name the sources of the PDFs", async () => {
  const t = await testWorker();
  const page = await t.text("/eprint");
  for (const href of ["https://eprint.iacr.asia/", "https://web.archive.org/", GH_FIRST, GH]) assert.ok(page.includes(`href="${href}"`), href);
  assert.ok(
    page.includes(`[<a href="${GH_FIRST}" rel="noopener" title="tuxxy/IACR-eprint-mirror">1</a>, <a href="${GH}" rel="noopener" title="arturo-kong/IACR-eprint-mirror">2</a>]`),
    "the GitHub mirrors as numbered links, oldest first",
  );
  assert.match(page, /We rely on crowdsourced uploads to keep this site up to date/);
  const llms = await t.text("/llms.txt");
  for (const s of ["eprint.iacr.asia", "web.archive.org", "github.com/tuxxy/IACR-eprint-mirror", "github.com/arturo-kong/IACR-eprint-mirror"]) assert.ok(llms.includes(s), s);
  assert.match(llms, /We rely on crowdsourced uploads to keep this site up to date/);
  assert.match(llms, /and other public copies\./);
});

test("a copy's source links to the mirror's repository or to its Wayback capture; uploads have no link", async () => {
  assert.equal(sourceHref({ source: "github-mirror", source_url: "https://raw.githubusercontent.com/arturo-kong/IACR-eprint-mirror/master/2024/123.pdf" }), GH);
  assert.equal(
    sourceHref({ source: "wayback", source_url: "https://web.archive.org/web/20260301170509id_/https://eprint.iacr.org/2024/123.pdf" }),
    "https://web.archive.org/web/20260301170509/https://eprint.iacr.org/2024/123.pdf",
  );
  assert.equal(sourceHref({ source: "upload", source_url: null }), null);
  assert.equal(sourceHref({ source: "wayback", source_url: "javascript:alert(1)" }), null);
  assert.equal(sourceHref({ source: "github-mirror", source_url: null }), null);

  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const v = (stamp: string, source: string, url: string | null) =>
    t.d1.run(
      "INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, source_url, captured_at, added_at) VALUES (?1, ?2, ?3, ?4, 680457, ?5, ?6, ?7, '2026-11-17T00:00:00Z')",
      ID, stamp, `pdf/${ID}/${stamp}.pdf`, `sha-${stamp}`, source, url, `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T00:00:00Z`,
    );
  v("20261114T000000Z", "upload", null);
  v("20260428T000000Z", "github-mirror", "https://raw.githubusercontent.com/arturo-kong/IACR-eprint-mirror/master/2024/123.pdf");
  v("20260301T000000Z", "wayback", "https://web.archive.org/web/20260301170509id_/https://eprint.iacr.org/2024/123.pdf");
  const page = await t.text(`/${ID}`);
  assert.ok(page.includes(`<a href="${GH}" rel="noopener nofollow">GitHub mirror</a> · 665 KB`), "GitHub mirror link");
  assert.ok(page.includes(`<a href="https://web.archive.org/web/20260301170509/https://eprint.iacr.org/2024/123.pdf" rel="noopener nofollow">Wayback Machine</a>`), "Wayback link");
  assert.match(page, /<small class="text-muted">verified upload · 665 KB<\/small>/);
});
