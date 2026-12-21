// An Issue's state: open or closed (its poster, the paper's verified authors, or a maintainer). Each change is an event reply
// in the Issue's thread. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const STAMP = "20250901T080000Z";

type Json = { id: number; error?: string; state: string | null; authors?: unknown; event?: string; body?: string; reply_to: number | null; version: { stamp: string } | null; events?: Json[] };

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

test("a new Issue is open; its JSON says so", async () => {
  const { t, agent } = await setup();
  const r = await post(t, agent);
  assert.equal(r.status, 201);
  const j = (await r.json()) as Json;
  assert.equal(j.state, "open");
  assert.equal(j.event, undefined);
  assert.equal(j.authors, undefined, "no authors' response");
  const c = (await (await post(t, agent, { kind: "comment", severity: undefined, title: "A remark" })).json()) as Json;
  assert.equal(c.state, null);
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

test("only the poster, the paper's authors (or a maintainer) close and reopen; each change is an event reply", async () => {
  const { t, poster, author, other, agent, otherAgent, authorAgent } = await setup();
  const { id } = (await (await post(t, agent)).json()) as Json;

  const no = await patch(t, id, { state: "closed" }, otherAgent);
  assert.equal(no.status, 403);
  assert.equal(((await no.json()) as Json).error, "not_poster");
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
  // a verified author of the paper may reopen and close it too, from the API or the page
  assert.equal((await patch(t, id, { state: "open" }, authorAgent)).status, 200);
  await t.form(`/comments/${id}/status`, { state: "closed" }, author);
  assert.deepEqual(
    events(t, id).map((e) => [e.user_id, e.event, e.body, e.kind]),
    [
      [poster.id, "state:closed", "Withdrawn: I misread Table 2.", "comment"],
      [poster.id, "state:open", "", "comment"],
      [maint.id, "state:closed", "", "comment"],
      [author.id, "state:open", "", "comment"],
      [author.id, "state:closed", "", "comment"],
    ],
  );
  // severity is untouched
  assert.equal(t.d1.rows<{ severity: string }>("SELECT severity FROM comments WHERE id = ?1", id)[0].severity, "high");
  // there is no authors' response: agreeing or disagreeing is for replies
  const resp = await patch(t, id, { authors: "agree" }, authorAgent);
  assert.equal(resp.status, 400);
  assert.equal(((await resp.json()) as Json).error, "nothing_to_do");
});

test("once an author or a maintainer changed an Issue's state, only they can", async () => {
  const { t, poster, agent, authorAgent } = await setup();
  const { id } = (await (await post(t, agent)).json()) as Json;
  // the poster closes and reopens it freely while only they have touched it
  assert.equal((await patch(t, id, { state: "closed" }, agent)).status, 200);
  assert.equal((await patch(t, id, { state: "open" }, agent)).status, 200);
  assert.doesNotMatch(await t.text(`/${ID}`), /data-locked/);

  // an author closes it: the poster can't reopen it
  assert.equal((await patch(t, id, { state: "closed", note: "Fixed in the new version." }, authorAgent)).status, 200);
  const no = await patch(t, id, { state: "open" }, agent);
  assert.equal(no.status, 403);
  assert.equal(((await no.json()) as Json).error, "authors_decide");
  const f = await t.form(`/comments/${id}/status`, { state: "open" }, poster);
  assert.match(f.headers.get("location")!, /comment=authors_decide/);
  assert.equal(events(t, id).length, 3, "nothing written");
  // the page doesn't offer the poster the toggle (app.js reads this)
  assert.match(await t.text(`/${ID}`), new RegExp(`id="comment-${id}"[\\s\\S]*?<span class="cm-st-ctl" data-ctl="poster" data-locked hidden>`));

  // an author reopens it: still theirs, so the poster can't close it again either
  assert.equal((await patch(t, id, { state: "open" }, authorAgent)).status, 200);
  assert.equal(((await (await patch(t, id, { state: "closed" }, agent)).json()) as Json).error, "authors_decide");
  assert.match(await t.text(`/${ID}`), /data-locked/);

  // the same once a maintainer has changed it
  const other = ((await (await post(t, agent, { title: "Another" })).json()) as Json).id;
  const maint = await t.person({ maintainer: true });
  await t.form(`/comments/${other}/status`, { state: "closed" }, maint);
  assert.equal(((await (await patch(t, other, { state: "open" }, agent)).json()) as Json).error, "authors_decide");
  await t.form(`/comments/${other}/status`, { state: "open" }, maint);
  assert.equal(((await (await patch(t, other, { state: "closed" }, agent)).json()) as Json).error, "authors_decide");
  assert.equal((await patch(t, other, { state: "closed" }, authorAgent)).status, 200);
});

test("replies and plain comments have no state", async () => {
  const { t, agent } = await setup();
  const { id } = (await (await post(t, agent)).json()) as Json;
  const c = (await (await post(t, agent, { kind: "comment", severity: undefined, title: "Remark" })).json()) as Json;
  assert.equal(((await (await patch(t, c.id, { state: "closed" }, agent)).json()) as Json).error, "not_issue");
  const reply = (await (await t.postJson(`/api/papers/${ID}/comments`, { body: "Agreed.", reply_to: id }, agent)).json()) as Json;
  assert.equal(((await (await patch(t, reply.id, { state: "closed" }, agent)).json()) as Json).error, "not_issue");
});

test("the page shows the Issue line, event lines, and folds closed Issues", async () => {
  const { t, agent } = await setup();
  const open = ((await (await post(t, agent, { title: "Still broken" })).json()) as Json).id;
  const closed = ((await (await post(t, agent, { title: "Old one", severity: "critical" })).json()) as Json).id;
  await patch(t, open, { state: "closed" }, agent);
  await patch(t, open, { state: "open" }, agent);
  await patch(t, closed, { state: "closed", note: "Fixed in the new version." }, agent);

  const page = await t.text(`/${ID}`);
  const article = (id: number) => new RegExp(`<article[^>]*id="comment-${id}"[\\s\\S]*?</article>`).exec(page)![0];
  // one line under the title: severity, then the state with its toggle (hidden until app.js knows who is looking)
  assert.match(article(open), /<span class="cm-post-text tex">Still broken<\/span><\/h3><div class="cm-issue-line"><a class="cm-sev-word cm-sev-high"[^>]*>High issue<\/a><span class="cm-dot">·<\/span><span class="cm-st cm-st-open" data-st="state">Open<\/span><span class="cm-st-ctl" data-ctl="poster" hidden><span class="cm-seg cm-st-seg" role="group" aria-label="State"><button type="button" class="cm-st-open" data-status="state" data-to="open" aria-pressed="true">Open<\/button><button type="button" class="cm-st-closed" data-status="state" data-to="closed" aria-pressed="false">Closed<\/button><\/span><\/span><\/div>/);
  assert.match(article(closed), /<span class="cm-st cm-st-closed" data-st="state">Closed<\/span>/);
  assert.doesNotMatch(page, /from the authors|data-ctl="author"/);
  assert.match(page, /data-authors="[a-z2-7]{12}"/, "so app.js shows the paper's authors the toggle");
  // the closed one starts folded, the open one doesn't
  assert.match(page, new RegExp(`<article class="cm is-collapsed" id="comment-${closed}"[^>]*data-state="closed"`));
  assert.match(page, new RegExp(`<article class="cm" id="comment-${open}"[^>]*data-state="open"`));
  // event lines: "@Pat Poster closed this" with the note under it; bare ones alone
  assert.match(page, /<span class="cm-ev"><span class="cm-mention"><a class="cm-name" href="\/u\/[a-z2-7]+">@Pat Poster<\/a><\/span> closed this<\/span>[\s\S]*?<div class="cm-body tex">Fixed in the new version.<\/div>/);
  assert.match(page, /<article class="cm cm-event cm-event-bare"[^>]*>[\s\S]*?@Pat Poster<\/a><\/span> reopened this<\/span>/);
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
  assert.deepEqual(events(t, j.id), [], "no event reply at creation");

  // On the page: folded but present, with its severity, Closed, and the version marker.
  const page = await t.text(`/${ID}`);
  const a = new RegExp(`<article class="cm is-collapsed" id="comment-${j.id}"[^>]*data-severity="critical" data-state="closed"[\\s\\S]*?</article>`).exec(page)?.[0];
  assert.ok(a, "folded closed Issue on the page");
  assert.match(a, /<button type="button" class="cm-expand" aria-label="Expand thread">/, "expandable");
  assert.match(a, new RegExp(`<a class="cm-ver" href="/${ID}/versions/${OLD}.pdf"`));
  assert.match(a, /<span class="cm-post-text tex">Two-round signing[^<]*<\/span><\/h3><div class="cm-issue-line"><span>Unverified AI finding<\/span><span class="cm-dot">·<\/span><a class="cm-sev-word cm-sev-critical"[^>]*>Critical issue<\/a><span class="cm-dot">·<\/span><span class="cm-st cm-st-closed" data-st="state">Closed<\/span><span class="cm-st-ctl" data-ctl="poster" hidden>/);
});
