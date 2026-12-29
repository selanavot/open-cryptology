// Full text (worker/src/fulltext.ts): /api/fulltext, fulltext: in /api/search, /YYYY/NNN.md, and the
// "text" field and link of a paper. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, TEXT_SCHEMA, testWorker } from "./harness";
import { resetShedding } from "../src/burst";
import { decodeRowid, pageRowid, parseTextQuery } from "../src/fulltext";

const SHA = "a".repeat(64);

/** A paper with a PDF and the text of its pages. */
async function setup(license = "CC BY") {
  const text = new FakeD1(TEXT_SCHEMA);
  const t = await testWorker({ TEXT: text as unknown as D1Database });
  const add = (id: string, pages: string[], lic = "CC BY") => {
    const [y, n] = id.split("/").map(Number);
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, license_code, pdf_key, pdf_sha256) VALUES (?1, ?2, ?3, ?4, '[\"Ada Lovelace\"]', ?5, ?6, ?7)",
      id, y, n, `Paper ${id}`, lic, `pdf/${id}.pdf`, SHA,
    );
    pages.forEach((body, i) => body && text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, ?2)", pageRowid(y, n, i + 1), body));
    text.run("INSERT INTO docs VALUES (?1, ?2, 'pdftotext 24.02.0/1', ?3, 100, '2026-12-07T00:00:00Z')", id, SHA, pages.length);
  };
  add("2019/114", ["Threshold ECDSA.", "", "So the oracle is a very weak oracle, which stops working."], license);
  add("2016/505", ["MASCOT.", "Selective failures in SPDZ.", "A selective-failure attack."]);
  add("2024/1534", ["Enhanced CPA security, footnote 14."], "CC BY-NC-ND");
  add("2015/001", ["If a < b then <script>alert(1)</script> & more."]);
  return t;
}

test("rowids: newest paper first, pages in order, and back", () => {
  assert.ok(pageRowid(2024, 1534, 1) < pageRowid(2016, 505, 1));
  assert.ok(pageRowid(2016, 505, 1) < pageRowid(2016, 505, 2));
  assert.ok(pageRowid(2016, 999, 9999) < pageRowid(2016, 505, 1));
  assert.deepEqual(decodeRowid(pageRowid(2024, 7, 41)), { id: "2024/007", page: 41 });
});

test("query: phrases, id: and year:, and fulltext: mixed with other terms", () => {
  assert.equal(parseTextQuery('"selective failure" oracle*', true).fts, '"selective failure" "oracle"*');
  assert.equal(parseTextQuery("zero-test", true).fts, '"zero test"');
  const one = parseTextQuery('id:2016/505 "attack"', true);
  assert.deepEqual([one.lo, one.hi], [pageRowid(2016, 505, 1), pageRowid(2016, 505, 9999)]);
  const yrs = parseTextQuery("year:2010..2017 x", true);
  assert.ok(yrs.lo <= pageRowid(2017, 1, 1) && yrs.hi >= pageRowid(2010, 9999, 1) && yrs.lo > pageRowid(2018, 1, 1));
  assert.equal(parseTextQuery('fulltext:"a b" year:2016', false).fts, '"a b"');
  assert.match(parseTextQuery('fulltext:"a b" SPDZ', false).error!, /only with id: and year:/);
  assert.match(parseTextQuery('"a b" title:SPDZ', true).error!, /not with title:SPDZ/);
  const t0 = Date.now();
  parseTextQuery("_".repeat(100000) + "!", true);
  assert.ok(Date.now() - t0 < 200);
});

test("/api/fulltext finds pages, newest paper first, with snippet and page links", async () => {
  const t = await setup();
  const r = JSON.parse(await t.text("/api/fulltext?q=" + encodeURIComponent('"selective failure"')));
  assert.equal(r.total, 2);
  assert.deepEqual(r.results.map((h: { id: string; page: number }) => [h.id, h.page]), [["2016/505", 2], ["2016/505", 3]]);
  const h = r.results[0];
  assert.equal(h.pdf_url, "https://opencryptology.test/2016/505.pdf#page=2");
  assert.equal(h.text_url, "https://opencryptology.test/2016/505.md?page=2");
  assert.match(h.snippet, /Selective failures/);
  assert.equal(h.title, "Paper 2016/505");
  assert.match(r.note, /source of truth/);
  // BY-NC-ND papers are found and link their text like any other.
  const nd = JSON.parse(await t.text("/api/fulltext?q=" + encodeURIComponent('"enhanced CPA"'))).results[0];
  assert.equal(nd.id, "2024/1534");
  assert.equal(nd.text_url, "https://opencryptology.test/2024/1534.md?page=1");
  // year: and id: narrow it.
  assert.equal(JSON.parse(await t.text("/api/fulltext?q=" + encodeURIComponent("oracle year:2020..2026"))).total, 0);
  assert.equal(JSON.parse(await t.text("/api/fulltext?q=" + encodeURIComponent("oracle id:2019/114"))).results[0].page, 3);
});

test("paging follows a cursor", async () => {
  const t = await setup();
  const text = t.env.TEXT as unknown as FakeD1;
  for (let i = 1; i <= 25; i++) {
    t.d1.run("INSERT INTO papers (id, year, num, title, authors) VALUES (?1, 2020, ?2, 'x', '[]')", `2020/${String(i).padStart(3, "0")}`, i);
    text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, 'lattice')", pageRowid(2020, i, 1));
  }
  const p1 = JSON.parse(await t.text("/api/fulltext?q=lattice"));
  assert.equal(p1.results.length, 20);
  assert.equal(p1.results[0].id, "2020/025");
  const p2 = JSON.parse(await t.text(p1.next.replace("https://opencryptology.test", "")));
  assert.equal(p2.results.length, 5);
  assert.equal(p2.results.at(-1).id, "2020/001");
  assert.equal(p2.next, null);
});

test("fulltext: in /api/search goes to full text; mixed with other terms it says why not", async () => {
  const t = await setup();
  const r = JSON.parse(await t.text("/api/search?q=" + encodeURIComponent('fulltext:"very weak oracle"')));
  assert.deepEqual([r.results[0].id, r.results[0].page], ["2019/114", 3]);
  const bad = await t.get("/api/search?q=" + encodeURIComponent('fulltext:"weak" ECDSA'));
  assert.equal(bad.status, 400);
});

test("a busy text database: search answers 503 with retry-after; another failure stays a 500", async () => {
  const t = await setup();
  const text = t.env.TEXT!;
  const failWith = (m: string) =>
    (t.env.TEXT = { prepare: (sql: string) => text.prepare(sql), batch: async () => { throw new Error(m); } } as unknown as D1Database);
  try {
    failWith("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    for (const p of ["/api/fulltext?q=attack", "/api/search?q=fulltext:attack"]) {
      const r = await t.get(p);
      assert.equal(r.status, 503, p);
      assert.equal(r.headers.get("retry-after"), "30", p);
      assert.equal(((await r.json()) as { error: string }).error, "busy", p);
    }
    failWith("D1_ERROR: no such table: pages_fts");
    const r = await t.get("/api/fulltext?q=attack");
    assert.equal(r.status, 500);
    assert.match(((await r.json()) as { error: string }).error, /no such table/);
  } finally {
    resetShedding();
  }
});

test("a busy text database: a paper's text answers 503, never \"no text\"; the paper itself still loads", async () => {
  const t = await setup();
  t.env.TEXT = { prepare: () => { throw new Error("D1_ERROR: D1 DB is overloaded."); } } as unknown as D1Database;
  try {
    assert.equal((await t.get("/api/papers/2019/114")).status, 200);
    for (const p of ["/2019/114.md", "/2019/114/text", "/sitemap-text.xml"]) {
      const r = await t.get(p);
      assert.equal(r.status, 503, p);
      assert.equal(r.headers.get("retry-after"), "30", p);
      resetShedding();
    }
  } finally {
    resetShedding();
  }
});

test("/YYYY/NNN.md: front matter, a page or all, empty pages kept", async () => {
  const t = await setup();
  const res = await t.get("/2019/114.md");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/markdown/);
  assert.equal(res.headers.get("x-license"), "CC BY");
  const md = await res.text();
  assert.match(md, /^---\nid: "2019\/114"\n/);
  assert.match(md, /note: "Machine-generated from the PDF for searchability;.*source of truth/);
  assert.match(md, /## Page 1\n\nThreshold ECDSA\.\n\n## Page 2\n\n+## Page 3\n\nSo the oracle/);
  const one = await t.text("/2019/114.md?page=3");
  assert.match(one, /page: 3\n/);
  assert.doesNotMatch(one, /## Page 1/);
  assert.equal((await t.get("/2019/114.md?page=4")).status, 400);
  assert.match(await t.text("/2024/1534.md"), /footnote 14/); // BY-NC-ND papers have text too
  assert.equal((await t.get("/1999/001.md")).status, 404);
});

test("the paper's JSON and page point to its text", async () => {
  const t = await setup();
  const j = JSON.parse(await t.text("/api/papers/2019/114"));
  assert.equal(j.text.url, "https://opencryptology.test/2019/114.md");
  assert.equal(j.text.pages, 3);
  assert.equal(j.text.from_current_pdf, true);
  assert.equal(JSON.parse(await t.text("/api/papers/2024/1534")).text.url, "https://opencryptology.test/2024/1534.md");
  assert.match(await t.text("/2019/114"), /<a href="\/2019\/114\/text"[^>]*>Text<\/a>/);
  assert.match(await t.text("/2024/1534"), /<a href="\/2024\/1534\/text"[^>]*>Text<\/a>/);
});

test("without the TEXT database: no text, and full-text search says so", async () => {
  const t = await testWorker();
  t.paper("2019/114", ["Ada"]);
  assert.equal((await t.get("/api/fulltext?q=oracle")).status, 503);
  assert.equal(JSON.parse(await t.text("/api/papers/2019/114")).text, null);
  assert.equal((await t.get("/2019/114.md")).status, 404);
});

test("/YYYY/NNN/text: the text as an indexable web page, listed in its own sitemap", async () => {
  const t = await setup();
  const res = await t.get("/2019/114/text");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/html/);
  assert.equal(res.headers.get("x-robots-tag"), null);
  const page = await res.text();
  assert.match(page, /<title>2019\/114: Paper 2019\/114 \(full text\) · /);
  assert.match(page, /<link rel="canonical" href="https:\/\/opencryptology\.test\/2019\/114\/text">/);
  assert.doesNotMatch(page, /name="robots" content="noindex"/);
  assert.match(page, /<link rel="alternate" type="text\/markdown" href="\/2019\/114\.md">/);
  assert.match(page, /<h2 id="page-3"><a href="\/2019\/114\.pdf#page=3">Page 3<\/a><\/h2>\s*<pre class="ft-text">So the oracle is a very weak oracle/);
  assert.match(page, /<h2 id="page-2">/); // an empty page keeps its heading
  assert.match(page, /<div class="alert alert-warning ft-note" role="note"><strong>For search only\.<\/strong>[^<]*<a href="\/2019\/114\.pdf">The PDF<\/a> is the source of truth/);
  // one address; the .md stays out of search engines
  assert.equal((await t.get("/2019/114/text/")).headers.get("location"), "/2019/114/text");
  assert.equal((await t.get("/2019/114.md")).headers.get("x-robots-tag"), "noindex");
  // BY-NC-ND papers have a text page too; papers without text answer 404, noindex
  assert.equal((await t.get("/2024/1534/text")).status, 200);
  const none = await t.get("/1999/001/text");
  assert.equal(none.status, 404);
  assert.match(await none.text(), /name="robots" content="noindex"/);
  // the sitemap of text pages, newest first, named in robots.txt
  const map = await t.text("/sitemap-text.xml");
  assert.deepEqual([...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]), [
    "https://opencryptology.test/2024/1534/text",
    "https://opencryptology.test/2019/114/text",
    "https://opencryptology.test/2016/505/text",
    "https://opencryptology.test/2015/001/text",
  ]);
  assert.match(map, /<lastmod>2026-12-07<\/lastmod>/);
  assert.match(await t.text("/robots.txt"), /^Sitemap: https:\/\/opencryptology\.test\/sitemap-text\.xml$/m);
});

test("/YYYY/NNN/text: page text is escaped, and withdrawn papers are noindex", async () => {
  const t = await setup();
  t.d1.run("UPDATE papers SET withdrawn = 1 WHERE id = '2016/505'");
  const page = await t.text("/2016/505/text");
  assert.match(page, /name="robots" content="noindex"/);
  assert.doesNotMatch(await t.text("/sitemap-text.xml"), /2016\/505/);
  const risky = await t.text("/2015/001/text");
  assert.match(risky, /If a &lt; b then &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more\./);
  assert.doesNotMatch(risky, /<script>alert/);
});
