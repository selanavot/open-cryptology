// The public event stream (events.ts): each public change appends a pointer in the same batch, and
// GET /api/events pages through them. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";
import { makePdf } from "./makepdf";

const ID = "2025/542";
type Ev = { id: string; type: string; at: string; paper?: string; manuscript?: string; comment?: number; [k: string]: unknown };
type Page = { events: Ev[]; next: string; error?: string };

const page = async (t: TestWorker, q = "") => (await (await t.get(`/api/events${q}`)).json()) as Page;
const all = async (t: TestWorker) => (await page(t)).events.map(({ id: _i, at: _a, ...e }) => e);
const idFrom = (r: Response) => Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);

test("comments: new, edited, deleted, hidden and shown again, as pointers only", async () => {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const me = await t.person();
  const mod = await t.person({ maintainer: true });
  const post = idFrom(await t.form(`/${ID}/comments`, { title: "Lemma 3", body: "Secret words", kind: "comment" }, me));
  const reply = idFrom(await t.form(`/${ID}/comments`, { body: "A reply", reply_to: String(post) }, me));
  await t.form(`/comments/${reply}/edit`, { body: "Edited reply" }, me);
  await t.form(`/comments/${reply}/delete`, {}, me);
  await t.form(`/comments/${post}/hide`, {}, mod);
  await t.form("/review/act", { kind: "comment", target: String(post), action: "unhide" }, mod);
  assert.deepEqual(await all(t), [
    { type: "comment.new", paper: ID, comment: post, reply_to: null, kind: "comment", version: null },
    { type: "comment.new", paper: ID, comment: reply, reply_to: post, kind: "comment", version: null },
    { type: "comment.edited", paper: ID, comment: reply },
    { type: "comment.deleted", paper: ID, comment: reply },
    { type: "comment.deleted", paper: ID, comment: post },
    { type: "comment.edited", paper: ID, comment: post },
  ]);
  assert.doesNotMatch(await t.text("/api/events"), /Secret|reply\b.*words|Lemma/, "no content");
});

test("a refused comment (daily limit) leaves no event", async () => {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const me = await t.person();
  const day = new Date().toISOString();
  for (let i = 0; i < 200; i++) t.d1.run("INSERT INTO comments (target, user_id, body, created_at, title) VALUES (?1, ?2, 'x', ?3, 't')", ID, me.id, day);
  const r = await t.form(`/${ID}/comments`, { title: "One more", body: "x" }, me);
  assert.match(r.headers.get("location") ?? "", /comment=rate/);
  assert.deepEqual((await page(t)).events, []);
});

test("Issue status: issue.state points at the Issue and its event reply", async () => {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const poster = await t.person();
  const agent = await t.token(poster);
  const issue = ((await (await t.postJson(`/api/papers/${ID}/comments`, { kind: "issue", severity: "high", title: "Bug", body: "x" }, agent)).json()) as { id: number }).id;
  await t.postJson(`/api/comments/${issue}`, { state: "closed" }, agent, "PATCH");
  await t.postJson(`/api/comments/${issue}`, { state: "open", note: "Not fixed after all." }, agent, "PATCH");
  const replies = t.d1.rows<{ id: number }>("SELECT id FROM comments WHERE reply_to = ?1 ORDER BY id", issue).map((r) => r.id);
  assert.equal(replies.length, 2);
  assert.deepEqual((await all(t)).slice(1), [
    { type: "issue.state", paper: ID, comment: issue, state: "closed", reply: replies[0] },
    { type: "issue.state", paper: ID, comment: issue, state: "open", reply: replies[1] },
  ]);
});

test("hiding all of an account's comments: one comment.deleted each", async () => {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const me = await t.person();
  const mod = await t.person({ maintainer: true });
  const a = idFrom(await t.form(`/${ID}/comments`, { title: "One", body: "x" }, me));
  const b = idFrom(await t.form(`/${ID}/comments`, { title: "Two", body: "y" }, me));
  await t.form(`/comments/${a}/delete`, {}, me);
  await t.form("/review/act", { kind: "user", target: me.id, action: "hide_all", confirm: "yes" }, mod);
  const del = (await all(t)).filter((e) => e.type === "comment.deleted").map((e) => e.comment);
  assert.deepEqual(del, [a, b]);
});

test("uploads: paper.version when a copy goes live, not while it waits for review", async () => {
  const t = await testWorker();
  const title = "Succinct Arguments from Lattice Commitments";
  t.paper(ID, ["Ada Lovelace"]);
  t.d1.run("UPDATE papers SET title = ?2 WHERE id = ?1", ID, title);
  const good = makePdf({ pages: [[title, "Ada Lovelace", "Abstract."]] });
  const r = await t.fetch(`/api/upload/${ID}`, { method: "POST", body: good, headers: { "content-type": "application/pdf" } });
  assert.equal(r.status, 201, await r.clone().text());
  const stamp = t.d1.rows<{ stamp: string }>("SELECT stamp FROM versions WHERE paper_id = ?1", ID)[0].stamp;
  assert.deepEqual(await all(t), [{ type: "paper.version", paper: ID, version: stamp }]);
  // A file that doesn't match: queued for review, so nothing public yet; approving it is the event.
  t.d1.run("UPDATE papers SET pdf_maybe_stale = 1 WHERE id = ?1", ID);
  const other = makePdf({ pages: [["Something else entirely", "Nobody", "Text."]] });
  const q = await t.fetch(`/api/upload/${ID}`, { method: "POST", body: other, headers: { "content-type": "application/pdf" } });
  assert.equal(q.status, 202, await q.clone().text());
  assert.equal((await page(t)).events.length, 1);
  const mod = await t.person({ maintainer: true });
  const up = t.d1.rows<{ id: string }>("SELECT id FROM uploads WHERE status = 'pending'")[0].id;
  // (uploads in the same second would share a stamp: date the first copy earlier)
  t.d1.run("UPDATE versions SET stamp = '20250101T000000Z', r2_key = 'pdf/old.pdf'");
  await t.form(`/review/${up}`, { action: "approve" }, mod);
  const evs = (await all(t)).map((e) => e.type);
  assert.deepEqual(evs, ["paper.version", "paper.version"]);
});

test("manuscripts: new, and removed", async () => {
  const t = await testWorker();
  const me = await t.person();
  const mod = await t.person({ maintainer: true });
  const fd = new FormData();
  fd.set("file", new File([makePdf({ pages: [["On Lattices", "Ada Lovelace"]] })], "p.pdf", { type: "application/pdf" }));
  fd.set("metadata", JSON.stringify({ title: "On Lattices", authors: ["Ada Lovelace"], abstract: "We study lattices.", license: "CC-BY-4.0" }));
  const r = await t.multipart("/api/manuscripts", fd, await t.token(me));
  assert.equal(r.status, 201, await r.clone().text());
  const id = ((await r.json()) as { id: string }).id;
  await t.form("/review/act", { kind: "manuscript", target: id, action: "remove", confirm: "yes" }, mod);
  assert.deepEqual(await all(t), [
    { type: "manuscript.new", manuscript: id, version: 1 },
    { type: "manuscript.removed", manuscript: id },
  ]);
});

test("GET /api/events: oldest first, pages with a cursor, cache headers, bad input", async () => {
  const t = await testWorker();
  for (let i = 0; i < 5; i++) t.d1.run("INSERT INTO events (at, type, target) VALUES ('2026-12-01T00:00:00Z', 'paper.new', ?1)", `2026/${i + 1}`);
  const p1 = await t.get("/api/events?limit=2");
  assert.equal(p1.headers.get("access-control-allow-origin"), "*");
  assert.match(p1.headers.get("cache-control") ?? "", /immutable/, "a full page never changes");
  const j1 = (await p1.json()) as Page;
  assert.deepEqual(j1.events.map((e) => e.paper), ["2026/1", "2026/2"]);
  const j2 = await page(t, `?after=${j1.next}&limit=2`);
  assert.deepEqual(j2.events.map((e) => e.paper), ["2026/3", "2026/4"]);
  const last = await t.get(`/api/events?after=${j2.next}&limit=2`);
  assert.equal(last.headers.get("cache-control"), "public, max-age=30");
  const j3 = (await last.json()) as Page;
  assert.deepEqual(j3.events.map((e) => e.paper), ["2026/5"]);
  const j4 = await page(t, `?after=${j3.next}`);
  assert.deepEqual(j4, { events: [], next: j3.next }, "caught up: same cursor");
  for (const q of ["?after=-1", "?after=abc", "?limit=0", "?limit=201", "?limit=x"]) {
    const r = await t.get(`/api/events${q}`);
    assert.equal(r.status, 400, q);
  }
});
