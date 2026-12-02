// An Issue's status: open or closed (its poster), and the authors' response (verified authors).
// Each change is an event reply in the Issue's thread. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const STAMP = "20250901T080000Z";

type Json = { id: number; error?: string; state: string | null; authors: string | null; event?: string; body?: string; reply_to: number | null; version: { stamp: string } | null; events?: Json[] };

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada", "Bob"]);
  t.d1.run(
    "INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, ?3, 'sha', 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-02T00:00:00Z')",
    ID, STAMP, `pdf/${ID}/${STAMP}.pdf`,
  );
  t.d1.run("UPDATE papers SET pdf_key = ?2, pdf_sha256 = 'sha', pdf_maybe_stale = 0 WHERE id = ?1", ID, `pdf/${ID}/${STAMP}.pdf`);
  const poster = await t.person({ name: "Pat Poster" });
  const author = await t.person({ name: "Ada Author" });
  const other = await t.person({ name: "Oscar Other" });
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'maintainer', '2026-01-01')", ID, author.id);
  return { t, poster, author, other, agent: await t.token(poster), authorAgent: await t.token(author), otherAgent: await t.token(other) };
}

const post = async (t: TestWorker, who: Who, o: object = {}) =>
  t.postJson(`/api/papers/${ID}/comments`, { kind: "issue", severity: "high", title: "Lemma 3 is false", body: "The bound fails for n = 2.", ...o }, who);
const patch = (t: TestWorker, id: number, o: object, who: Who) => t.postJson(`/api/comments/${id}`, o, who, "PATCH");
const events = (t: TestWorker, id: number) =>
  t.d1.rows<{ user_id: string; event: string; body: string; version: string | null; kind: string }>("SELECT user_id, event, body, version, kind FROM comments WHERE reply_to = ?1 AND event IS NOT NULL ORDER BY id", id);

test("a new Issue is open with no response; its JSON says so", async () => {
  const { t, agent } = await setup();
  const r = await post(t, agent);
  assert.equal(r.status, 201);
  const j = (await r.json()) as Json;
  assert.equal(j.state, "open");
  assert.equal(j.authors, null);
  assert.equal(j.event, undefined);
  const c = (await (await post(t, agent, { kind: "comment", severity: undefined, title: "A remark" })).json()) as Json;
  assert.equal(c.state, null);
  assert.equal(c.authors, null);
});

test("an Issue can be posted closed; only Issues take a state", async () => {
  const { t, poster, agent } = await setup();
  const j = (await (await post(t, agent, { state: "closed" })).json()) as Json;
  assert.equal(j.state, "closed");
  assert.deepEqual(events(t, j.id), [], "the initial state is no event");
  const bad = await post(t, agent, { kind: "comment", severity: undefined, state: "closed" });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as Json).error, "bad_state");
  assert.equal(((await (await post(t, agent, { state: "resolved" })).json()) as Json).error, "bad_state");
  // the page's comment box
  const r = await t.form(`/${ID}/comments`, { title: "Old bug", body: "Fixed in v2.", kind: "issue", severity: "low", state: "closed" }, poster);
  const id = Number(/comment-(\d+)/.exec(r.headers.get("location")!)![1]);
  assert.equal(t.d1.rows<{ issue_state: string }>("SELECT issue_state FROM comments WHERE id = ?1", id)[0].issue_state, "closed");
});

test("only the poster (or a maintainer) closes and reopens; each change is an event reply", async () => {
  const { t, poster, other, agent, otherAgent, authorAgent } = await setup();
  const { id } = (await (await post(t, agent)).json()) as Json;

  for (const who of [otherAgent, authorAgent]) {
    const r = await patch(t, id, { state: "closed" }, who);
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as Json).error, "not_poster");
  }
  // the page form says no too, and nothing is written
  const f = await t.form(`/comments/${id}/status`, { state: "closed" }, other);
  assert.match(f.headers.get("location")!, /comment=not_poster/);
  assert.deepEqual(events(t, id), []);

  const r = await patch(t, id, { state: "closed", note: "Withdrawn: I misread Table 2." }, agent);
  assert.equal(r.status, 200);
  const j = (await r.json()) as Json;
  assert.equal(j.state, "closed");
  assert.equal(j.events?.length, 1);
  assert.equal(j.events![0].event, "state:closed");
  assert.equal(j.events![0].reply_to, id);
  assert.equal(j.events![0].body, "Withdrawn: I misread Table 2.");
  assert.equal(j.events![0].version?.stamp, STAMP, "pinned to the current version");

  // the same state again: nothing to do
  const again = await patch(t, id, { state: "closed" }, agent);
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as Json).error, "unchanged");

  // reopened from the page, without a note; a maintainer may close it
  const back = await t.form(`/comments/${id}/status`, { state: "open", body: "" }, poster);
  assert.match(back.headers.get("location")!, /comment=status/);
  const maint = await t.person({ maintainer: true });
  await t.form(`/comments/${id}/status`, { state: "closed" }, maint);
  assert.deepEqual(
    events(t, id).map((e) => [e.user_id, e.event, e.body, e.kind]),
    [
      [poster.id, "state:closed", "Withdrawn: I misread Table 2.", "comment"],
      [poster.id, "state:open", "", "comment"],
      [maint.id, "state:closed", "", "comment"],
    ],
  );
  // severity is untouched
  assert.equal(t.d1.rows<{ severity: string }>("SELECT severity FROM comments WHERE id = ?1", id)[0].severity, "high");
});

test("only verified authors respond; a note is optional, also to disagree", async () => {
  const { t, author, agent, otherAgent, authorAgent } = await setup();
  const { id } = (await (await post(t, agent)).json()) as Json;

  for (const who of [otherAgent, agent]) {
    const r = await patch(t, id, { authors: "agree" }, who);
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as Json).error, "not_author");
  }
  assert.equal(((await (await patch(t, id, { authors: "maybe" }, authorAgent)).json()) as Json).error, "bad_response");
  assert.deepEqual(events(t, id), []);

  const bare = await patch(t, id, { authors: "disagree" }, authorAgent);
  assert.equal(bare.status, 200);
  assert.equal(((await bare.json()) as Json).authors, "disagree");
  const r = await patch(t, id, { authors: "agree", note: "Lemma 3 assumes n > 2; see line 4." }, authorAgent);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as Json).authors, "agree");
  // the authors can't close it: that's the poster's call
  assert.equal(((await (await patch(t, id, { state: "closed" }, authorAgent)).json()) as Json).error, "not_poster");
  // from the page: fixed, no note; then cleared through the API
  await t.form(`/comments/${id}/status`, { authors: "fixed" }, author);
  const cleared = (await (await patch(t, id, { authors: null }, authorAgent)).json()) as Json;
  assert.equal(cleared.authors, null);
  assert.deepEqual(
    events(t, id).map((e) => [e.user_id, e.event, e.body]),
    [
      [author.id, "authors:disagree", ""],
      [author.id, "authors:agree", "Lemma 3 assumes n > 2; see line 4."],
      [author.id, "authors:fixed", ""],
      [author.id, "authors:none", ""],
    ],
  );
});

test("a poster who is also an author sets both; replies and comments have no status", async () => {
  const { t, author, authorAgent, agent } = await setup();
  const { id } = (await (await post(t, authorAgent)).json()) as Json;
  const j = (await (await patch(t, id, { authors: "fixed", state: "closed", note: "Fixed in the new version." }, authorAgent)).json()) as Json;
  assert.equal(j.state, "closed");
  assert.equal(j.authors, "fixed");
  assert.deepEqual(
    j.events!.map((e) => [e.event, e.body]),
    [
      ["state:closed", ""],
      ["authors:fixed", "Fixed in the new version."],
    ],
  );
  const c = (await (await post(t, agent, { kind: "comment", severity: undefined, title: "Remark" })).json()) as Json;
  assert.equal(((await (await patch(t, c.id, { state: "closed" }, agent)).json()) as Json).error, "not_issue");
  const reply = (await (await t.postJson(`/api/papers/${ID}/comments`, { body: "Agreed.", reply_to: id }, agent)).json()) as Json;
  assert.equal(((await (await patch(t, reply.id, { authors: "agree" }, authorAgent)).json()) as Json).error, "not_issue");
  assert.ok(author);
});

test("the page shows the Issue line, event lines, and folds closed Issues", async () => {
  const { t, agent, authorAgent } = await setup();
  const open = ((await (await post(t, agent, { title: "Still broken" })).json()) as Json).id;
  const closed = ((await (await post(t, agent, { title: "Old one", severity: "critical" })).json()) as Json).id;
  await patch(t, open, { authors: "disagree", note: "It holds; see Lemma 2." }, authorAgent);
  await patch(t, closed, { state: "closed" }, agent);

  const page = await t.text(`/${ID}`);
  const article = (id: number) => new RegExp(`<article[^>]*id="comment-${id}"[\\s\\S]*?</article>`).exec(page)![0];
  // chips after the title
  assert.match(article(open), /<span class="cm-post-text tex">Still broken<\/span><\/h3><div class="cm-issue-line"><a class="cm-sev-word cm-sev-high"[^>]*>High issue<\/a><span class="cm-dot">·<\/span><span class="cm-st cm-st-open" data-st="state">Open<\/span><span class="cm-st-ctl" data-ctl="poster" hidden>[\s\S]*?<\/span><\/span><span class="cm-dot">·<\/span><span class="cm-st cm-st-disagree" data-st="authors">Authors disagree<\/span><span class="cm-st-ctl" data-ctl="author" hidden>/);
  assert.match(page, /<span class="cm-st cm-st-closed" data-st="state">Closed<\/span><span class="cm-st-ctl" data-ctl="poster" hidden>[\s\S]*?<\/span><\/span><span class="cm-dot">·<\/span><span class="cm-st cm-st-none" data-st="authors">No response from the authors<\/span>/);
  // the closed one starts folded, the open one doesn't
  assert.match(page, new RegExp(`<article class="cm is-collapsed" id="comment-${closed}"[^>]*data-state="closed"`));
  assert.match(page, new RegExp(`<article class="cm" id="comment-${open}"[^>]*data-state="open"`));
  // event lines: "@Ada Author Author disagrees" with the note under it; "@Pat closed this" alone
  assert.match(page, /<span class="cm-ev"><span class="cm-mention"><a class="cm-name" href="\/u\/[a-z2-7]+">@Ada Author<\/a><span class="cm-flair cm-flair-author"[^>]*>Author<\/span><\/span> disagrees<\/span>/);
  assert.match(page, /disagrees<\/span>[\s\S]*?<div class="cm-body tex">It holds; see Lemma 2.<\/div>/);
  assert.match(page, /<article class="cm cm-event cm-event-bare"[^>]*>[\s\S]*?@Pat Poster<\/a><\/span> closed this<\/span>/);
  // toggles for the poster and authors next to the words, hidden until app.js knows who is looking
  assert.match(article(open), /data-st="state">Open<\/span><span class="cm-st-ctl" data-ctl="poster" hidden><span class="cm-seg cm-st-seg" role="group" aria-label="State"><button type="button" class="cm-st-open" data-status="state" data-to="open" data-label="Open" aria-pressed="true">Open<\/button><button type="button" class="cm-st-closed" data-status="state" data-to="closed" data-label="Closed" aria-pressed="false">Closed<\/button>/);
  assert.match(article(open), /data-st="authors">Authors disagree<\/span><span class="cm-st-ctl" data-ctl="author" hidden>[\s\S]*?data-to="disagree" data-label="Authors disagree" aria-pressed="true">Disagree<\/button>/);
  assert.match(page, /data-authors="[a-z2-7]{12}"/);
  // the count leaves out events without a note: 2 posts and 1 note
  assert.match(page, /Discussion <span class="cm-count">3<\/span>/);
  // the Issues page: open first, though the closed one is more severe
  const issues = await t.text(`/${ID}?show=issues`);
  assert.ok(issues.indexOf(`id="comment-${open}"`) < issues.indexOf(`id="comment-${closed}"`));
});

test("a bot posts an Issue already closed, critical, about an earlier version, in one call", async () => {
  const { t } = await setup();
  const OLD = "20250301T120000Z";
  t.d1.run(
    "INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, ?3, 'sha-old', 900, 'wayback', '2025-03-01T12:00:00Z', '2025-03-02T00:00:00Z')",
    ID, OLD, `pdf/${ID}/${OLD}.pdf`,
  );
  const bot = await t.bot("Hindsight");
  const r = await post(t, bot, {
    severity: "critical",
    version: OLD,
    state: "closed",
    title: "Two-round signing in the first version is insecure",
    body: "The first version's 2-round signing falls to a later attack; the later version goes back to 3 rounds, which fixes it.",
  });
  assert.equal(r.status, 201);
  const j = (await r.json()) as Json & { severity: string };
  assert.equal(j.state, "closed");
  assert.equal(j.severity, "critical");
  assert.equal(j.version?.stamp, OLD);
  assert.equal(j.authors, null, "no response until an author sets one");
  assert.deepEqual(events(t, j.id), [], "no event reply at creation");

  // On the page: folded but present, with its severity, Closed, no response, and the version marker.
  const page = await t.text(`/${ID}`);
  const a = new RegExp(`<article class="cm is-collapsed" id="comment-${j.id}"[^>]*data-severity="critical" data-state="closed"[\\s\\S]*?</article>`).exec(page)?.[0];
  assert.ok(a, "folded closed Issue on the page");
  assert.match(a, /<button type="button" class="cm-expand" aria-label="Expand thread">/, "expandable");
  assert.match(a, new RegExp(`<a class="cm-ver" href="/${ID}/versions/${OLD}.pdf"`));
  assert.match(a, /<span class="cm-post-text tex">Two-round signing[^<]*<\/span><\/h3><div class="cm-issue-line"><a class="cm-sev-word cm-sev-critical"[^>]*>Critical issue<\/a><span class="cm-dot">·<\/span><span class="cm-st cm-st-closed" data-st="state">Closed<\/span><span class="cm-st-ctl" data-ctl="poster" hidden>[\s\S]*?<\/span><\/span><span class="cm-dot">·<\/span><span class="cm-st cm-st-none" data-st="authors">No response from the authors<\/span>/);
});
