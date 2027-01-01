import assert from "node:assert/strict";
import { test } from "node:test";
import { testWorker, type TestWorker } from "./harness";

function paper(t: TestWorker, id: string) {
  t.paper(id, ["Ada", "Bob"]);
  t.d1.run("UPDATE papers SET pdf_key = 'pdf', pdf_sha256 = 'ABC' WHERE id = ?1", id);
  t.d1.run("INSERT INTO reference_sources VALUES (?1, 'abc', 'v1', '2026-12-01')", id);
}

function cites(t: TestWorker, from: string, to: string) {
  t.d1.run("INSERT INTO paper_references VALUES (?1, ?2)", from, to);
}

test("the two lists replace only the abstract and work independently of Semantic Scholar", async () => {
  const t = await testWorker();
  for (const id of ["2023/003", "2024/120", "2025/001"]) paper(t, id);
  cites(t, "2025/001", "2024/120");
  cites(t, "2024/120", "2023/003");
  t.d1.run("UPDATE papers SET title = 'One < Two & More' WHERE id = '2023/003'");
  const overview = await t.text("/2024/120");
  assert.match(overview, /aria-current="page">Overview/);
  assert.match(overview, /Cited by <span>1<\/span>/);
  assert.match(overview, /References <span>1<\/span>/);
  assert.match(overview, /An abstract\./);
  assert.doesNotMatch(overview, /class="result-title tex"|paper-metrics/);
  const incoming = await t.text("/2024/120?links=cited-by");
  assert.match(incoming, /aria-current="page">Cited by/);
  assert.match(incoming, /class="result-title tex" href="\/2025\/001"/);
  assert.doesNotMatch(incoming, /class="result-title tex" href="\/2023\/003"|class="paper-abstract/);
  const outgoing = await t.text("/2024/120?links=references");
  assert.match(outgoing, /href="\/2023\/003">One &lt; Two &amp; More/);
  assert.match(outgoing, /Ada, Bob/);
  assert.match(outgoing, /id="comments"/);
  assert.match(outgoing, /name="robots" content="noindex"/);
  assert.doesNotMatch(outgoing, /class="result-title tex" href="\/2025\/001"/);
  assert.match(await t.text("/2024/120?links=unknown"), /class="paper-abstract/);
  assert.match(await t.text("/2025/001?links=cited-by"), /No matches found yet/);
  t.d1.run("INSERT INTO citation_snapshots VALUES ('2024/120', '2026-12-21', 'sid', 42, 'doi', '2026-12-21T10:00:00Z')");
  const both = await t.text("/2024/120?links=cited-by");
  assert.match(both, /Cited by <span>1<\/span>/);
  assert.match(both, /<strong>42<\/strong><span class="rs-label">Citations/);
  assert.match(both, /semanticscholar.org\/paper\/sid#citing-papers/);
});

test("an unindexed, replaced or withdrawn source contributes no links in either direction", async () => {
  const t = await testWorker();
  paper(t, "2024/001");
  paper(t, "2024/002");
  cites(t, "2024/001", "2024/002");
  const hidden = async () => {
    for (const id of ["2024/001", "2024/002"])
      assert.doesNotMatch(await t.text("/" + id + "?links=references"), /Paper sections/);
  };
  t.d1.run("UPDATE papers SET withdrawn = 1 WHERE id = '2024/002'");
  await hidden();
  t.d1.run("UPDATE papers SET withdrawn = (id = '2024/001')");
  await hidden();
  t.d1.run("UPDATE papers SET withdrawn = 0, pdf_sha256 = 'def' WHERE id = '2024/001'");
  await hidden();
  t.d1.run("UPDATE papers SET pdf_sha256 = 'abc'");
  t.d1.run("DELETE FROM reference_sources");
  await hidden();
});

test("citing papers are paginated newest first by numeric ID, separately from comments", async () => {
  const t = await testWorker();
  paper(t, "2023/001");
  for (let n = 980; n <= 1000; n++) {
    const id = "2025/" + n;
    paper(t, id);
    cites(t, id, "2023/001");
  }
  const first = await t.text("/2023/001?links=cited-by&page=2");
  assert.equal(first.match(/class="result-title tex"/g)?.length, 20);
  assert.match(first, /class="result-title tex" href="\/2025\/1000"/);
  assert.doesNotMatch(first, /class="result-title tex" href="\/2025\/980"/);
  assert.match(first, /href="\/2023\/001\?links=cited-by&amp;links_page=2" rel="next"/);
  const last = await t.text("/2023/001?links=cited-by&links_page=999");
  assert.equal(last.match(/class="result-title tex"/g)?.length, 1);
  assert.match(last, /class="result-title tex" href="\/2025\/980"/);
  assert.match(last, /href="\/2023\/001\?links=cited-by" rel="prev"/);
});

test("arXiv references share the list, not search, local paper counts or backlinks", async () => {
  const t = await testWorker();
  paper(t, "2024/001");
  paper(t, "2024/002");
  const url = "/2024/001?links=references";
  function add(id: string, local: string | null, byId: number) {
    t.d1.run("INSERT INTO arxiv_references VALUES ('2024/001', ?1, ?2, ?3, ?4, ?5)",
      id, local, "Title <X> & Y", '["Zoë & Ada"]', byId);
  }
  add("quant-ph/0101001", null, 1);
  const only = await t.text(url);
  assert.match(only, /References <span>1<\/span>/);
  assert.match(only, /https:\/\/arxiv\.org\/abs\/quant-ph\/0101001/);
  assert.match(only, /Title &lt;X&gt; &amp; Y/);
  assert.match(only, /Zoë &amp; Ada/);
  assert.match(only, /ID match/);
  assert.doesNotMatch(only, /class="paper-n"|href="\/null/);
  assert.doesNotMatch(await t.text("/2024/001"), /arxiv\.org\/abs/);

  cites(t, "2024/001", "2024/002");
  add("2401.00123", "2024/002", 1);
  add("2310.10111", null, 0);
  const mixed = await t.text(url);
  assert.match(mixed, /References <span>3<\/span>/);
  assert.equal(mixed.match(/class="result-title tex"/g)?.length, 3);
  assert.match(mixed, /href="\/2024\/002\?links=cited-by".*arxiv\.org\/abs\/2401\.00123/);
  assert.match(mixed, /Title and author match/);
  assert.match(await t.text("/2024/002?links=cited-by"), /Cited by <span>1<\/span>/);

  t.d1.run("UPDATE papers SET withdrawn = 1 WHERE id = '2024/002'");
  assert.doesNotMatch(await t.text(url), /2401\.00123/);
  t.d1.run("UPDATE papers SET pdf_sha256 = 'new' WHERE id = '2024/001'");
  assert.doesNotMatch(await t.text(url), /Paper sections/);
});

test("mixed reference pagination crosses from local papers to external records without repeats", async () => {
  const t = await testWorker();
  paper(t, "2024/001");
  for (let n = 100; n < 119; n++) {
    paper(t, "2024/" + n);
    cites(t, "2024/001", "2024/" + n);
  }
  for (const id of ["2301.12345", "2501.12345"])
    t.d1.run("INSERT INTO arxiv_references VALUES ('2024/001', ?1, NULL, 'External', '[]', 1)", id);
  const first = await t.text("/2024/001?links=references");
  assert.match(first, /References <span>21<\/span>/);
  assert.match(first, /2501\.12345/);
  assert.doesNotMatch(first, /2301\.12345/);
  const last = await t.text("/2024/001?links=references&links_page=2");
  assert.match(last, /2301\.12345/);
  assert.doesNotMatch(last, /2501\.12345/);
  assert.equal(last.match(/class="result-title tex"/g)?.length, 1);
});
