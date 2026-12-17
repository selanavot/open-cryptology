// What the views agents read say about a paper's comments (worker/src/commentinfo.ts): the JSON, the
// Markdown, the text page, search results and the PDF's headers. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, ORIGIN, TEXT_SCHEMA, testWorker } from "./harness";
import { countText } from "../src/commentinfo";
import { pageRowid } from "../src/fulltext";
import { llmsTxt } from "../src/text";
import type { Env } from "../src/db";

const ID = "2019/114";
const QUIET = "2016/505";
const LIST = `${ORIGIN}/api/papers/${ID}/comments`;

/** Two papers with a PDF and text; ID has four posts (two open issues, one closed, a comment) and a reply. */
async function setup() {
  const text = new FakeD1(TEXT_SCHEMA);
  const t = await testWorker({ TEXT: text as unknown as D1Database });
  for (const id of [ID, QUIET]) {
    const [y, n] = id.split("/").map(Number);
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, pdf_key, pdf_sha256) VALUES (?1, ?2, ?3, ?4, '[\"Ada Lovelace\"]', ?5, ?6)",
      id, y, n, `Threshold paper ${n}`, `pdf/${id}.pdf`, "a".repeat(64),
    );
    await t.r2.put(`pdf/${id}.pdf`, "%PDF-1.7");
    for (const p of [1, 2]) text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, 'an oracle')", pageRowid(y, n, p));
    text.run("INSERT INTO docs VALUES (?1, ?2, 'pdftotext 24.02.0/1', 2, 100, '2026-12-07T00:00:00Z')", id, "a".repeat(64));
  }
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  const agent = await t.token(await t.person());
  const post = async (b: object) => {
    const r = await t.postJson(`/api/papers/${ID}/comments`, { body: "Why.", ...b }, agent);
    assert.equal(r.status, 201);
    return ((await r.json()) as { id: number }).id;
  };
  const low = await post({ kind: "issue", severity: "low", title: "Typo in the spec" });
  const high = await post({ kind: "issue", severity: "high", title: 'Lemma 2 "fails" <b>' });
  const closed = await post({ kind: "issue", severity: "critical", title: "Fixed in v2", state: "closed" });
  const note = await post({ title: "Later work" });
  await post({ reply_to: low });
  return { t, agent, low, high, closed, note };
}

test("a paper's JSON: the counts, the list's url and the posts, open issues first", async () => {
  const { t, low, high, closed, note } = await setup();
  const c = JSON.parse(await t.text(`/api/papers/${ID}`)).comments;
  assert.deepEqual([c.total, c.open_issues, c.url, c.page_url], [5, 2, LIST, `${ORIGIN}/${ID}#comments`]);
  assert.deepEqual(c.posts.map((p: { id: number }) => p.id), [high, low, note, closed]);
  assert.deepEqual(c.posts[0], { id: high, url: `${ORIGIN}/comments/${high}`, kind: "issue", severity: "high", state: "open", title: 'Lemma 2 "fails" <b>' });
  assert.equal(c.posts[2].state, null);
  // The count is the Discussion heading's, and the url works.
  assert.match(await t.text(`/${ID}`), /Discussion <span class="cm-count">5<\/span>/);
  assert.equal(JSON.parse(await t.text(`/api/papers/${ID}/comments`)).total, 5);
  const none = JSON.parse(await t.text(`/api/papers/${QUIET}`)).comments;
  assert.deepEqual([none.total, none.open_issues, none.posts], [0, 0, []]);
});

test("search results carry the counts", async () => {
  const { t } = await setup();
  for (const path of ["/api/search?q=threshold", "/api/search?q=threshold&sort=new", "/api/fulltext?q=oracle"]) {
    const { results } = JSON.parse(await t.text(path)) as { results: { id: string; comments: unknown }[] };
    const of = (id: string) => results.find((r) => r.id === id)!.comments;
    assert.deepEqual(of(ID), { total: 5, open_issues: 2, url: LIST }, path);
    assert.deepEqual(of(QUIET), { total: 0, open_issues: 0, url: LIST.replace(ID, QUIET) }, path);
  }
});

test("the Markdown: counts in the front matter, the posts under the title, on every page of it", async () => {
  const { t, high } = await setup();
  for (const path of [`/${ID}.md`, `/${ID}.md?page=2`]) {
    const md = await t.text(path);
    assert.match(md, /^---\n[^]*\ncomments: 5\nopen_issues: 2\ncomments_url: "[^"]+\/comments"\n---\n/);
    const note = md.slice(md.indexOf("# Threshold paper 114"), md.indexOf("## Page"));
    assert.match(note, /> This paper has 5 comments \(2 open issues\) on Open Cryptology\./);
    assert.ok(note.includes(LIST));
    assert.ok(note.includes(`> - Open issue (high): "Lemma 2 \\"fails\\" <b>" ${ORIGIN}/comments/${high}\n`));
    assert.match(note, /> - Closed issue \(critical\): "Fixed in v2"/);
  }
  const quiet = await t.text(`/${QUIET}.md`);
  assert.match(quiet, /\ncomments: 0\nopen_issues: 0\n/);
  assert.doesNotMatch(quiet, /This paper has/);
});

test("the text page: a line with the posts, only when there are any", async () => {
  const { t, high } = await setup();
  const page = await t.text(`/${ID}/text`);
  assert.ok(page.includes(`<a href="/${ID}#comments">5 comments (2 open issues)</a>`));
  assert.ok(page.includes(`Open issue (high): <a class="tex" href="/comments/${high}">Lemma 2 &quot;fails&quot; &lt;b&gt;</a>`));
  assert.ok(page.indexOf("ft-cm") < page.indexOf("Page 1"));
  assert.doesNotMatch(await t.text(`/${QUIET}/text`), /ft-cm/);
});

test("the PDF: the same bytes, with the counts and a link in its headers", async () => {
  const { t } = await setup();
  const res = await t.get(`/${ID}.pdf`);
  assert.equal(await res.text(), "%PDF-1.7");
  assert.deepEqual([res.headers.get("x-comments"), res.headers.get("x-open-issues")], ["5", "2"]);
  assert.ok(res.headers.get("link")!.includes(`<${LIST}>; rel="replies"; type="application/json"; title="5 comments (2 open issues)"`));
  const quiet = await t.get(`/${QUIET}.pdf`);
  assert.equal(quiet.headers.get("x-comments"), "0");
  assert.doesNotMatch(quiet.headers.get("link") ?? "", /replies/);
});

test("removed and deleted comments don't count, nor are their titles shown", async () => {
  const { t, high, low } = await setup();
  t.d1.run("UPDATE comments SET state = 'hidden' WHERE id = ?1", high);
  t.d1.run("UPDATE comments SET state = 'deleted', body = '' WHERE id = ?1", low);
  const c = JSON.parse(await t.text(`/api/papers/${ID}`)).comments;
  assert.deepEqual([c.total, c.open_issues, c.posts.length], [3, 0, 2]);
  assert.doesNotMatch(await t.text(`/${ID}.md`), /Lemma 2|Typo in the spec/);
});

test("if comments can't be read, the views say nothing about them rather than none", async () => {
  const { t } = await setup();
  t.d1.run("ALTER TABLE comments RENAME TO gone");
  assert.equal(JSON.parse(await t.text(`/api/papers/${ID}`)).comments, null);
  assert.equal(JSON.parse(await t.text("/api/search?q=threshold")).results[0].comments, null);
  assert.doesNotMatch(await t.text(`/${ID}.md`), /^comments:/m);
  const pdf = await t.get(`/${ID}.pdf`);
  assert.deepEqual([pdf.status, pdf.headers.get("x-comments")], [200, null]);
});

test("manuscripts: the JSON, the list and the PDF's headers", async () => {
  const t = await testWorker();
  const who = await t.person();
  const MS = "2026-11-15/3";
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, '2026-11-15', 3, ?2, '2026-11-15T00:00:00Z')", MS, who.id);
  t.d1.run(
    "INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, size, sha256, created_at) VALUES (?1, 1, 'A note', '[\"Ada\"]', 'x', 'pdf', 'ms/1.pdf', 8, 'b', '2026-11-15T00:00:00Z')",
    MS,
  );
  await t.r2.put("ms/1.pdf", "%PDF-1.7");
  const r = await t.postJson(`/api/manuscripts/${MS}/comments`, { title: "Nice", body: "b" }, await t.token(who));
  assert.equal(r.status, 201);
  const url = `${ORIGIN}/api/manuscripts/${MS}/comments`;
  const c = JSON.parse(await t.text(`/api/manuscripts/${MS}`)).comments;
  assert.deepEqual([c.total, c.open_issues, c.url, c.posts[0].title], [1, 0, url, "Nice"]);
  assert.deepEqual(JSON.parse(await t.text("/api/manuscripts")).manuscripts[0].comments, { total: 1, open_issues: 0, url });
  const pdf = await t.get(`/${MS}.pdf`);
  assert.equal(pdf.headers.get("x-comments"), "1");
  assert.match(pdf.headers.get("link")!, /rel="license", <[^>]+>; rel="replies"/);
});

test("wording, and llms.txt says to check the comments", async () => {
  assert.equal(countText({ total: 1, open_issues: 1 }), "1 comment (1 open issue)");
  assert.equal(countText({ total: 3, open_issues: 0 }), "3 comments");
  const txt = await llmsTxt({ SITE_NAME: "Open Cryptology" } as Env, "https://x.test").text();
  assert.match(txt.slice(0, 900), /Check the comments on a paper/);
  for (const s of ["X-Comments", "X-Open-Issues", 'rel="replies"', "comments {total, open_issues, url"]) assert.ok(txt.includes(s), s);
});
