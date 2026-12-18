// Search over comments (worker/src/commentsearch.ts): the index follows comments through its
// triggers, /api/comments and /comments search and list them, and /search and /api/search show the
// first matches. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker, type TestWorker, type Who } from "./harness";
import { commentExprs } from "../src/commentsearch";

const A = "2024/123";
const B = "2025/542";
type Hit = { id: number; title: string | null; snippet: string; kind: string; severity: string | null; state: string | null; reply_to: number | null; post: { id: number; title: string } | null; paper?: { id: string; title: string; url: string }; manuscript?: { id: string }; author: { name: string } };
type List = { total: number; match: string | null; page: number; pages: number; next: string | null; comments: Hit[] };

async function setup() {
  const t = await testWorker();
  t.paper(A, ["Ada"]);
  t.paper(B, ["Bob"]);
  t.d1.run("UPDATE papers SET title = 'Threshold signatures from lattices' WHERE id = ?1", A);
  const me = await t.person({ name: "Carol" });
  const agent = await t.token(me);
  const post = async (target: string, b: object) => {
    const r = await t.postJson(`/api/papers/${target}/comments`, b, agent);
    assert.equal(r.status, 201, await r.clone().text());
    return ((await r.json()) as { id: number }).id;
  };
  return { t, me, agent, post };
}
const find = async (t: TestWorker, query: string) => (await (await t.get(`/api/comments?${query}`)).json()) as List;
const ids = (l: List) => l.comments.map((c) => c.id);

test("queries: every word, stopwords aside; phrases and prefixes kept; paper fields find nothing", () => {
  assert.deepEqual(commentExprs("the attack on Fantastic-Four"), { all: '"attack" "Fantastic Four"', any: '"attack" OR "Fantastic Four"' });
  assert.deepEqual(commentExprs('"to be" lattic*'), { all: '"to be" "lattic"*', any: '"to be" OR "lattic"*' });
  assert.equal(commentExprs("the of")!.all, '"the" "of"');
  assert.equal(commentExprs("author:boneh attack"), null);
  assert.equal(commentExprs('"'), null);
  assert.equal(commentExprs('x" AND y NEAR(')!.all, '"x" "y" "NEAR"'); // FTS syntax typed in is just words
});

test("a new comment is found at once, with its paper; a title word outranks a text word", async () => {
  const { t, post } = await setup();
  const inText = await post(A, { title: "A question", body: "Does the simulator rewind in Lemma 4?" });
  const inTitle = await post(B, { kind: "issue", severity: "high", title: "Simulator misses a corner case", body: "See the proof of Theorem 2." });
  const r = await find(t, "q=simulator");
  assert.deepEqual([r.total, r.match, ids(r)], [2, "all", [inTitle, inText]]);
  const [first, second] = r.comments;
  assert.deepEqual([first.kind, first.severity, first.state, first.paper?.id], ["issue", "high", "open", B]);
  assert.deepEqual(second.paper, { id: A, title: "Threshold signatures from lattices", url: `${ORIGIN}/${A}`, api_url: `${ORIGIN}/api/papers/${A}` } as Hit["paper"]);
  assert.match(second.snippet, /simulator rewind/);
  assert.equal(second.author.name, "Carol");
  // stemmed, any case, without the accent; every word must be there
  await post(A, { title: "Later work", body: "Brüggemann and Schneider attack the batched checks." });
  assert.equal((await find(t, "q=bruggemann+ATTACKS")).total, 1);
  assert.equal((await find(t, "q=" + encodeURIComponent('"corner case"'))).total, 1);
  assert.equal((await find(t, "q=simul*")).total, 2);
});

test("edits, deletions and moderation: the index follows", async () => {
  const { t, me, agent, post } = await setup();
  const id = await post(A, { title: "Zeroize", body: "The nonce is reused." });
  assert.equal((await find(t, "q=nonce")).total, 1);
  assert.equal((await t.postJson(`/api/comments/${id}`, { title: "Renamed", body: "The counter wraps." }, agent, "PATCH")).status, 200);
  assert.deepEqual([(await find(t, "q=nonce")).total, (await find(t, "q=zeroize")).total, (await find(t, "q=counter+wraps")).total, (await find(t, "q=renamed")).total], [0, 0, 1, 1]);
  // hidden by a maintainer: not listed, and back when restored
  t.d1.run("UPDATE comments SET state = 'hidden' WHERE id = ?1", id);
  assert.equal((await find(t, "q=counter")).total, 0);
  t.d1.run("UPDATE comments SET state = 'visible' WHERE id = ?1", id);
  assert.equal((await find(t, "q=counter")).total, 1);
  // deleted by its author
  assert.ok((await t.form(`/comments/${id}/delete`, {}, me)).status < 400);
  assert.deepEqual([(await find(t, "q=counter")).total, (await find(t, "q=renamed")).total, (await find(t, "")).total], [0, 0, 0]);
});

test("replies name their post; open and close events are not comments", async () => {
  const { t, agent, post } = await setup();
  const issue = await post(A, { kind: "issue", severity: "low", title: "Wrong constant", body: "It should be 3." });
  const reply = await post(A, { reply_to: issue, body: "Agreed, the erratum says so." });
  assert.equal((await t.postJson(`/api/comments/${issue}`, { state: "closed", note: "Fixed in the erratum." }, agent, "PATCH")).status, 200);
  const r = await find(t, "q=erratum");
  assert.deepEqual(ids(r), [reply]);
  assert.deepEqual([r.comments[0].title, r.comments[0].reply_to, r.comments[0].post], [null, issue, { id: issue, url: `${ORIGIN}/comments/${issue}`, title: "Wrong constant" } as Hit["post"]]);
  assert.match(await t.text("/comments?q=erratum"), /Re: Wrong constant/);
});

test("without a query: the newest; filters for issues, their state and severity", async () => {
  const { t, agent, post } = await setup();
  const c = await post(A, { title: "Note", body: "x" });
  const low = await post(A, { kind: "issue", severity: "low", title: "Low one", body: "x" });
  const crit = await post(B, { kind: "issue", severity: "critical", title: "Broken", body: "x" });
  await t.postJson(`/api/comments/${low}`, { state: "closed" }, agent, "PATCH");
  assert.deepEqual(ids(await find(t, "")), [crit, low, c]);
  assert.deepEqual(ids(await find(t, "kind=issue")), [crit, low]);
  assert.deepEqual(ids(await find(t, "kind=issue&state=open")), [crit]);
  assert.deepEqual(ids(await find(t, "state=closed")), [low]);
  assert.deepEqual(ids(await find(t, "severity=critical")), [crit]);
  assert.deepEqual(ids(await find(t, "q=broken&state=closed")), []);
  for (const bad of ["kind=question", "state=done", "severity=huge", "page=9999", "q=author:ada"]) {
    const res = await t.get(`/api/comments?${bad}`);
    assert.equal(res.status, 400, bad);
    assert.equal(((await res.json()) as { error: string }).error, "bad_request");
  }
});

test("pages of 20, on /api/comments and /comments", async () => {
  const { t, post } = await setup();
  for (let i = 1; i <= 23; i++) await post(A, { title: `Pairing note ${i}`, body: "x" });
  const p1 = await find(t, "q=pairing");
  assert.deepEqual([p1.total, p1.pages, p1.comments.length, p1.next], [23, 2, 20, `${ORIGIN}/api/comments?q=pairing&page=2`]);
  const p2 = await find(t, "q=pairing&page=2");
  assert.deepEqual([p2.comments.length, p2.next], [3, null]);
  assert.equal(new Set([...ids(p1), ...ids(p2)]).size, 23);
  const page = await t.text("/comments?q=pairing");
  assert.equal(page.match(/class="cs-row"/g)!.length, 20);
  assert.match(page, /<a href="\/comments\?q=pairing&amp;page=2" rel="next">/);
  assert.match(page, /<a href="\/comments\?q=pairing&amp;show=open">Open issues<\/a>/);
  assert.match(await t.text("/comments?q=pairing&page=2"), /rel="prev"/);
  assert.match(await t.text("/comments?q=nothinghere"), /No comments found/);
});

test("/search and /api/search: the first matches above the papers, only when a comment has every word", async () => {
  const { t, post } = await setup();
  const first = await post(B, { kind: "issue", severity: "medium", title: "Lattice reduction breaks the parameters", body: "BKZ with <b>blocksize</b> 400." });
  for (let i = 0; i < 4; i++) await post(B, { title: `More on lattice attacks ${i}`, body: "x" });
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  const s = (await (await t.get("/api/search?q=lattice")).json()) as { comment_matches: { total: number; match: string; url: string; results: Hit[] }; results: { id: string }[] };
  assert.deepEqual([s.comment_matches.total, s.comment_matches.match, s.comment_matches.results.length], [5, "all", 3]);
  assert.equal(s.comment_matches.url, `${ORIGIN}/api/comments?q=lattice`);
  assert.equal(s.results[0].id, A); // the papers are still there
  assert.equal("comment_matches" in ((await (await t.get("/api/search?q=lattice&page=2")).json()) as object), false);
  // a paper's title typed in: no comment has every word, so none is shown (not the ones with some)
  assert.equal(((await (await t.get("/api/search?q=threshold+signatures+from+lattices")).json()) as typeof s).comment_matches.total, 0);
  assert.equal((await find(t, "q=threshold+signatures+from+lattices")).match, "some");
  // paper fields: the papers answer, the comments stay out
  assert.equal(((await (await t.get("/api/search?q=title:lattices")).json()) as typeof s).comment_matches, null);

  const page = await t.text("/search?q=lattice");
  assert.match(page, /<h4 class="results-h">Comments<\/h4>/);
  assert.equal(page.match(/class="cs-row"/g)!.length, 3);
  assert.match(page, /<a href="\/comments\?q=lattice">All 5 comments<\/a>/);
  assert.ok(page.indexOf("search-cm") < page.indexOf("results-bar"));
  const row = await t.text("/search?q=blocksize");
  assert.ok(row.includes(`href="/comments/${first}"`));
  assert.ok(row.includes("&lt;b&gt;<mark>blocksize</mark>&lt;/b&gt;")); // a comment's text is never markup
  assert.doesNotMatch(await t.text("/search?q=zzzz"), /search-cm/);
});

test("manuscripts: their comments are found; a removed manuscript's are not", async () => {
  const { t, me, agent } = await setup();
  const MS = "2026-11-15/3";
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, '2026-11-15', 3, ?2, '2026-11-15T00:00:00Z')", MS, me.id);
  t.d1.run("INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, size, sha256, created_at) VALUES (?1, 1, 'A note on OT', '[\"Ada\"]', 'x', 'pdf', 'ms/1.pdf', 8, 'b', '2026-11-15T00:00:00Z')", MS);
  assert.equal((await t.postJson(`/api/manuscripts/${MS}/comments`, { title: "Nice extension", body: "Works for silent OT too." }, agent)).status, 201);
  const r = await find(t, "q=silent");
  assert.deepEqual([r.total, r.comments[0].manuscript, r.comments[0].paper], [1, { id: MS, title: "A note on OT", url: `${ORIGIN}/${MS}`, api_url: `${ORIGIN}/api/manuscripts/${MS}` } as Hit["manuscript"], undefined]);
  // and the manuscript itself, beside the papers: by every word of its title, authors or abstract, or by its id
  type S = { id_match: { api_url: string } | null; manuscript_matches?: { id: string; api_url: string; comments: { total: number } }[] };
  const search = async (q: string) => (await (await t.get(`/api/search?q=${q}`)).json()) as S;
  const s = await search("a+note+on+OT");
  assert.deepEqual(s.manuscript_matches!.map((x) => [x.id, x.api_url, x.comments.total]), [[MS, `${ORIGIN}/api/manuscripts/${MS}`, 1]]);
  assert.deepEqual((await search("note+lattices")).manuscript_matches, []);
  assert.equal("manuscript_matches" in (await search("note&page=2")), false);
  assert.equal((await search(MS)).id_match?.api_url, `${ORIGIN}/api/manuscripts/${MS}`);
  assert.equal((await t.get(`/search?q=${MS}`)).headers.get("location"), `${ORIGIN}/${MS}`);
  t.d1.run("UPDATE manuscripts SET removed_at = '2026-12-01T00:00:00Z' WHERE id = ?1", MS);
  assert.equal((await find(t, "q=silent")).total, 0);
  assert.deepEqual((await search("note")).manuscript_matches, []);
});

test("without the index (before the schema is applied): search still answers, comment search says so", async () => {
  const { t, post } = await setup();
  await post(A, { title: "Lattice", body: "x" });
  t.d1.run("DROP TRIGGER comments_fts_insert");
  t.d1.run("DROP TRIGGER comments_fts_update");
  t.d1.run("DROP TRIGGER comments_fts_delete");
  t.d1.run("DROP TABLE comments_fts");
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  const s = await t.get("/api/search?q=lattices");
  assert.equal(s.status, 200);
  const j = (await s.json()) as { comment_matches: unknown; results: unknown[] };
  assert.deepEqual([j.comment_matches, j.results.length], [null, 1]);
  assert.equal((await t.get("/search?q=lattices")).status, 200);
  assert.equal((await t.get("/api/comments?q=lattice")).status, 503);
  assert.equal((await t.get("/comments?q=lattice")).status, 503);
  // the newest comments don't need the index
  assert.equal((await find(t, "")).total, 1);
  assert.equal((await t.postJson(`/api/papers/${A}/comments`, { title: "Still posts", body: "x" }, await t.token(await t.person()))).status, 201);
});
