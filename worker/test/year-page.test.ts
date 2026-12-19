// Year pages: the grid links every paper; a big year lists a month at a time, a small one all its
// papers, and ?q= searches the year. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";

/** `n` papers of `year`, about `perMonth` a month, numbered in order; a few have no date. */
function papers(t: TestWorker, year: number, n: number, perMonth: number) {
  for (let i = 1; i <= n; i++) {
    const m = Math.min(12, Math.ceil(i / perMonth));
    const date = i % 50 === 0 ? null : `${year}-${String(m).padStart(2, "0")}-10T00:00:00Z`;
    const authors = i === 7 ? ["A One", "B Two", "C Three", "D Four", "E Five"] : ["Ada Lovelace"];
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, abstract, submitted, updated, pdf_key) VALUES (?1, ?2, ?3, ?4, ?5, 'x', ?6, ?6, ?7)",
      `${year}/${String(i).padStart(3, "0")}`, year, i, i === 205 ? "Lattice signatures, tighter" : `Paper ${i}`, JSON.stringify(authors), date, i === 3 ? null : `pdf/${year}/${i}.pdf`,
    );
  }
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
}
const listed = (page: string) => [...page.matchAll(/<li><div class="row-main"><a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]);

test("a big year lists its latest month; the grid still links every paper", async () => {
  const t = await testWorker();
  papers(t, 2024, 1000, 100); // 100 a month, January to October
  const p = await t.text("/2024");
  assert.equal(p.match(/<div class="paper-grid talk">([\s\S]*?)<\/div>/)![1].match(/<a /g)?.length, 1000);
  assert.match(p, /<h5 class="mt-3">October 2024<\/h5>/);
  assert.deepEqual(listed(p).slice(0, 2), ["2024/1000", "2024/999"]);
  assert.equal(listed(p).length, 100);
  assert.match(p, /<a href="\/2024\?month=10#papers" aria-current="page">Oct <span>100<\/span><\/a>/);
  assert.doesNotMatch(p, /month=11/); // no papers in November
  assert.match(p, /<link rel="canonical" href="https:\/\/opencryptology.test\/2024">/);
});

test("?month= lists that month, newest first; an undated paper goes with the papers before it", async () => {
  const t = await testWorker();
  papers(t, 2024, 1000, 100);
  const p = await t.text("/2024?month=1");
  const ids = listed(p);
  assert.equal(ids.length, 100);
  assert.equal(ids[0], "2024/100"); // undated, after 99 January papers
  assert.equal(ids.at(-1), "2024/001");
  assert.match(p, /<link rel="canonical" href="https:\/\/opencryptology.test\/2024\?month=1">/);
  // A paper without a PDF asks for one; long author lists are cut.
  assert.match(p, /<a class="paperlink" href="\/2024\/003">2024\/003<\/a> · <a href="\/2024\/003#upload">upload a PDF<\/a>/);
  assert.match(p, /A One, B Two, C Three and 2 more/);
  // A month with no papers falls back to the latest one.
  assert.match(await t.text("/2024?month=12"), /<h5 class="mt-3">October 2024<\/h5>/);
});

test("a small year lists all its papers", async () => {
  const t = await testWorker();
  papers(t, 2001, 120, 10);
  const p = await t.text("/2001");
  assert.equal(listed(p).length, 120);
  assert.doesNotMatch(p, /class="pills"/);
  assert.match(p, /All 120 papers, newest first/);
});

test("?q= searches the year", async () => {
  const t = await testWorker();
  papers(t, 2024, 1000, 100);
  papers(t, 2023, 300, 30);
  const p = await t.text("/2024?q=lattice");
  assert.deepEqual(listed(p), ["2024/205"]);
  assert.match(p, /1 matching “lattice”/);
  assert.match(p, /<meta name="robots" content="noindex">/);
  assert.doesNotMatch(p, /aria-current="page">[A-Z][a-z]{2} </);
  assert.match(await t.text("/2024?q=nothinglikethis"), /No papers from 2024 match that\./);
});

test("?part=papers is just the list part, for swapping months in place", async () => {
  const t = await testWorker();
  papers(t, 2024, 1000, 100);
  const r = await t.get("/2024?month=2&part=papers");
  const f = await r.text();
  assert.match(f, /^<div id="papers" class="year-papers mt-4" data-title="Papers from February 2024">/);
  assert.doesNotMatch(f, /paper-grid|<html/);
  assert.equal(listed(f).length, 100);
  assert.equal(r.headers.get("x-robots-tag"), "noindex");
});

test("every paper shows how many comments it has under it (0 too), counted as its Discussion counts them", async () => {
  const t = await testWorker();
  papers(t, 2001, 20, 10);
  const add = (body: string, state = "visible", event: string | null = null) =>
    t.d1.run("INSERT INTO comments (target, user_id, body, state, event, created_at) VALUES ('2001/005', 'u', ?1, ?2, ?3, '2026-12-01T00:00:00Z')", body, state, event);
  add("a");
  add("b");
  add("gone", "hidden");
  add("", "visible", "state:closed"); // a bare close: not a comment
  const p = await t.text("/2001");
  assert.match(p, /<a class="cm-n" href="\/2001\/005#comments" title="2 comments">/);
  assert.match(p, /<a class="cm-n" href="\/2001\/004#comments" title="0 comments">/);
  assert.equal(p.match(/class="cm-n"/g)?.length, 20);
});

test("the grid's squares are deeper the more comments a paper has", async () => {
  const t = await testWorker();
  papers(t, 2001, 20, 10);
  const add = (id: string, state = "visible") =>
    t.d1.run("INSERT INTO comments (target, user_id, body, state, created_at) VALUES (?1, 'u', 'x', ?2, '2026-12-01T00:00:00Z')", id, state);
  add("2001/001");
  for (let i = 0; i < 5; i++) add("2001/005");
  add("2001/007", "hidden");
  const grid = (await t.text("/2001")).match(/<div class="paper-grid talk">([\s\S]*?)<\/div>/)![1];
  assert.match(grid, /<a class="c1" href="\/2001\/001" title="2001\/001 · 1 comment"/);
  assert.match(grid, /<a class="c3" href="\/2001\/005" title="2001\/005 · 5 comments"/);
  assert.match(grid, /<a href="\/2001\/007" title="2001\/007"/);
  assert.match(grid, /<a class="m" href="\/2001\/003#upload"/);
});
