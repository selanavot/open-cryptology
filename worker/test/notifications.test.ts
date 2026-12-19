// Following and notifications (follows.ts, notify.ts, notifications.ts). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const OTHER = "2024/700";
const JSON_H = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };

const idFrom = (r: Response) => Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);
const posts = async (t: TestWorker, who: Who, body = "Text", id = ID) => {
  const c = idFrom(await t.form(`/${id}/comments`, { title: `About ${body}`, body }, who));
  await t.settle();
  return c;
};
const replies = async (t: TestWorker, who: Who, to: number, body = "A reply", id = ID) => {
  const c = idFrom(await t.form(`/${id}/comments`, { body, reply_to: String(to) }, who));
  await t.settle();
  return c;
};
const send = async (t: TestWorker, path: string, fields: Record<string, string>, who?: Who) =>
  (await (await t.fetch(path, { method: "POST", who, body: new URLSearchParams(fields), headers: JSON_H })).json()) as Record<string, unknown>;
const follow = (t: TestWorker, who: Who, f: { post?: number; on?: string; target?: string } = {}) =>
  send(t, "/notifications/follow", { target: f.target ?? ID, post: String(f.post ?? ""), on: f.on ?? "1" }, who);
const state = async (t: TestWorker, who: Who, on = ID) =>
  (await (await t.get(`/notifications/state?on=${encodeURIComponent(on)}`, who)).json()) as { unread: number; following: boolean; posts: Record<string, boolean> };
const author = (t: TestWorker, who: Who, id = ID) => {
  const at = new Date().toISOString();
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'orcid-work', ?3)", id, who.id, at);
  t.d1.run("INSERT INTO author_log (at, target, user_id, event, via) VALUES (?1, ?2, ?3, 'linked', 'orcid-work')", at, id, who.id);
};
const kinds = (t: TestWorker, who: Who) => t.d1.rows<{ kind: string }>("SELECT kind FROM notifications WHERE user_id = ?1 ORDER BY id", who.id).map((r) => r.kind);
/** The page's entries as text: "subject | what happened". */
const lines = async (t: TestWorker, who: Who, q = "") =>
  [...(await t.text(`/notifications${q}`, who)).matchAll(/class="result-title tex"[^>]*>(.*?)<\/a><div class="row-sub">(.*?)<\/div>/g)].map((m) =>
    `${m[1]} | ${m[2].split(/<[^>]*>/).join("").replace(/\s+/g, " ").trim()}`,
  );

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  t.paper(OTHER, ["Ada"]);
  return { t, ada: await t.person({ name: "Ada" }), bob: await t.person({ name: "Bob" }), eve: await t.person({ name: "Eve" }) };
}

test("a paper's followers hear of new posts and replies; nobody else, nor the writer", async () => {
  const { t, ada, bob, eve } = await setup();
  assert.deepEqual(await follow(t, bob), { was: null, unread: 0, noEmail: true, following: true, posts: {}, scans: [], news: [] });
  await follow(t, eve);
  const post = await posts(t, eve, "Lemma 3");
  await replies(t, eve, post);
  assert.deepEqual(kinds(t, bob), ["post", "reply"]);
  assert.deepEqual(kinds(t, eve), []);
  assert.deepEqual(kinds(t, ada), []);
  assert.equal((await state(t, bob)).unread, 1, "one conversation");
  assert.deepEqual(await lines(t, bob), [`About Lemma 3 | Eve replied · 1 more new · Paper ${ID}`]);
});

test("an author follows their paper without asking, until they unfollow it", async () => {
  const { t, ada, bob } = await setup();
  author(t, ada);
  assert.equal((await state(t, ada)).following, true);
  await posts(t, bob, "one");
  assert.deepEqual(kinds(t, ada), ["post"]);
  await follow(t, ada, { on: "0" });
  await posts(t, bob, "two");
  assert.deepEqual(kinds(t, ada), ["post"]);
});

test("someone newly linked to a paper finds its earlier posts", async () => {
  const { t, ada, bob } = await setup();
  const post = await posts(t, bob, "early");
  await replies(t, bob, post);
  author(t, ada);
  await follow(t, bob, { target: OTHER }); // any change runs the writer
  await t.settle();
  assert.deepEqual(await lines(t, ada), [`About early | Bob posted a comment · Paper ${ID}`]);
});

test("writing in a conversation follows it; unfollowing it leaves mentions", async () => {
  const { t, ada, bob } = await setup();
  const r = await t.form(`/${ID}/comments`, { title: "Q", body: "?" }, ada);
  assert.match(r.headers.get("location")!, /comment=posted&followed=1#/);
  const post = idFrom(r);
  await t.settle();
  assert.deepEqual((await state(t, ada)).posts, { [post]: true });
  assert.doesNotMatch((await t.form(`/${ID}/comments`, { body: "More", reply_to: String(post) }, ada)).headers.get("location")!, /followed/);
  const answer = await replies(t, bob, post);
  assert.deepEqual(kinds(t, ada), ["reply_you"]);
  await replies(t, bob, answer);
  assert.deepEqual(kinds(t, ada), ["reply_you", "reply"]);
  await follow(t, ada, { post, on: "0" });
  await replies(t, bob, post);
  assert.equal(kinds(t, ada).length, 2);
  await replies(t, bob, post, `@${ada.id} see this`);
  assert.deepEqual(kinds(t, ada), ["reply_you", "reply", "mention"]);
});

test("one conversation on a followed paper can be left, or followed on its own", async () => {
  const { t, ada, bob, eve } = await setup();
  const one = await posts(t, eve, "one");
  const two = await posts(t, eve, "two");
  await follow(t, ada);
  await follow(t, ada, { post: one, on: "0" });
  await follow(t, bob, { post: one });
  await replies(t, eve, one);
  await replies(t, eve, two);
  assert.deepEqual(await lines(t, ada), [`About two | Eve replied · Paper ${ID}`]);
  assert.deepEqual(await lines(t, bob), [`About one | Eve replied · Paper ${ID}`]);
});

test("a bot's posts on one paper in a day show as one entry, read as one", async () => {
  const { t, ada } = await setup();
  const bot = await t.bot("Future");
  await follow(t, ada);
  for (const title of ["a", "b", "c"]) await t.postJson(`/api/papers/${ID}/comments`, { title, body: "x" }, bot);
  await t.postJson(`/api/papers/${ID}/comments`, { title: "d", body: `@${bot.id}`, kind: "issue", severity: "low" }, bot);
  await t.settle();
  assert.equal((await state(t, ada)).unread, 1);
  const [line] = await lines(t, ada);
  assert.match(line, /^Paper 2025\/542 \| Future bot-\S+ Bot posted 4 comments$/);
  assert.equal(t.d1.rows("SELECT 1 FROM notifications WHERE user_id = ?1", bot.id).length, 0, "bots have none");
  assert.equal(t.d1.rows("SELECT 1 FROM follows WHERE user_id = ?1", bot.id).length, 0);
  const id = t.d1.rows<{ id: number }>("SELECT MAX(id) AS id FROM notifications")[0].id;
  const r = await t.get(`/notifications/${id}`, ada);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `/${ID}?comment=seen#comments`, "past the copy of the page the browser kept");
  assert.equal((await state(t, ada)).unread, 0);
});

test("an Issue closed: its poster hears it is theirs, followers that it is this one", async () => {
  const { t, ada, bob } = await setup();
  author(t, ada);
  await follow(t, bob, { target: ID });
  const eve = await t.person({ name: "Eve" });
  const issue = idFrom(await t.form(`/${ID}/comments`, { title: "Bug", body: "x", kind: "issue", severity: "high" }, eve));
  await t.settle();
  await t.form(`/comments/${issue}/status`, { state: "closed" }, ada);
  await t.settle();
  assert.deepEqual(await lines(t, eve), [`Bug | Ada closed your Issue · Paper ${ID}`]);
  assert.deepEqual(await lines(t, bob), [`Bug | Ada closed this Issue · 1 more new · Paper ${ID}`]);
});

test("a conversation is one entry, led by what matters most; opening it reads all of it", async () => {
  const { t, ada, bob, eve } = await setup();
  await follow(t, ada);
  const post = await posts(t, bob, "Q");
  const other = await posts(t, eve, "Other");
  await replies(t, eve, post);
  const mention = await replies(t, bob, post, `@${ada.id} what do you think?`);
  await replies(t, eve, post);
  assert.deepEqual(await lines(t, ada), [
    `About Q | Bob mentioned you · 3 more new · Paper ${ID}`,
    `About Other | Eve posted a comment · Paper ${ID}`,
  ]);
  assert.equal((await state(t, ada)).unread, 2);
  const [{ id }] = t.d1.rows<{ id: number }>("SELECT id FROM notifications WHERE comment = ?1", mention);
  assert.equal((await t.get(`/notifications/${id}`, ada)).headers.get("location"), `/${ID}?comment=seen#comment-${mention}`);
  assert.equal((await state(t, ada)).unread, 1, "the post that started it is read too; the other paper's post isn't");
  assert.deepEqual((await lines(t, ada, "?show=unread")).length, 1);
  await replies(t, eve, post);
  assert.equal((await lines(t, ada))[0], `About Q | Eve replied · Paper ${ID}`, "news brings it back to the top");
  assert.ok(other);
});

test("new versions and withdrawals go to followers, not to the authors", async () => {
  const { t, ada, bob } = await setup();
  author(t, ada);
  await follow(t, ada);
  await follow(t, bob);
  const at = new Date().toISOString();
  const version = (stamp: string) => {
    t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, ?2, ?2, 1, 'upload', ?3, ?3)", ID, stamp, at);
    t.d1.run("INSERT INTO events (at, type, target, data) VALUES (?1, 'paper.version', ?2, json_object('version', ?3))", at, ID, stamp);
  };
  version("20250101T000000Z");
  await follow(t, bob);
  await t.settle();
  version("20260101T000000Z");
  t.d1.run("INSERT INTO events (at, type, target) VALUES (?1, 'paper.withdrawn', ?2)", at, ID);
  await follow(t, bob);
  await t.settle();
  assert.deepEqual((await lines(t, bob)).map((l) => l.split(" | ")[1]), ["Withdrawn on ePrint", "New version", "PDF added"]);
  assert.deepEqual(kinds(t, ada), []);
});

test("a deleted or hidden comment takes its notifications with it", async () => {
  const { t, bob, eve } = await setup();
  const mod = await t.person({ maintainer: true });
  await follow(t, bob);
  const a = await posts(t, eve, "a");
  const b = await posts(t, eve, "b");
  await t.form(`/comments/${a}/delete`, {}, eve);
  await t.form(`/comments/${b}/hide`, {}, mod);
  await t.settle();
  assert.deepEqual(kinds(t, bob), []);
});

test("mark one or all as read, and undo", async () => {
  const { t, bob, ada, eve } = await setup();
  await follow(t, bob);
  await posts(t, ada, "a");
  await posts(t, eve, "b");
  const [first] = t.d1.rows<{ id: number }>("SELECT id FROM notifications ORDER BY id");
  assert.equal((await send(t, "/notifications/read", { id: String(first.id) }, eve)).unread, 0, "someone else's: nothing");
  assert.equal((await state(t, bob)).unread, 2);
  assert.equal((await send(t, "/notifications/read", { id: String(first.id) }, bob)).unread, 1);
  await new Promise((r) => setTimeout(r, 2));
  const all = await send(t, "/notifications/read", { all: "1" }, bob);
  assert.equal(all.unread, 0);
  assert.match(await t.text("/notifications?show=unread", bob), /All caught up\./);
  assert.equal((await send(t, "/notifications/unread", { at: String(all.at) }, bob)).unread, 1, "only what that click read");
  assert.equal((await t.get(`/notifications/${first.id}`, eve)).headers.get("location"), "/notifications");
});

test("undo puts back the choice there was, or none", async () => {
  const { t, ada } = await setup();
  author(t, ada);
  assert.equal((await follow(t, ada, { on: "0" })).was, null);
  assert.equal((await follow(t, ada, { on: "" })).following, true);
  assert.equal(t.d1.rows("SELECT 1 FROM follows").length, 0);
});

test("a scan someone asked for: told once when it ends", async () => {
  const { t, ada } = await setup();
  const bot = await t.bot("Scanner");
  t.d1.run("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1", bot.id, new Date().toISOString());
  const stamp = "20250101T000000Z";
  const at = new Date().toISOString();
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, 'k', 'h', 1, 'upload', ?3, ?3)", ID, stamp, at);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 'h' WHERE id = ?1", ID);
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, requested_by, requested_at, updated_at) VALUES (?1, ?2, ?3, 'requested', ?4, ?5, ?5)", bot.id, ID, stamp, ada.id, at);
  for (const state of ["running", "failed", "done", "failed", "done"]) assert.equal((await t.postJson(`/api/papers/${ID}/scans`, { state }, bot, "PUT")).status, 200);
  const l = await lines(t, ada);
  assert.equal(l.length, 1);
  assert.match(l[0], /finished your scan$/);
  const [{ id }] = t.d1.rows<{ id: number }>("SELECT id FROM notifications WHERE kind = 'scan'");
  assert.equal((await t.get(`/notifications/${id}`, ada)).headers.get("location"), `/${ID}?comment=seen#bot-scans`);
  assert.equal((await t.get(`/${ID}?comment=seen`)).headers.get("cache-control"), "no-store");
});

test("a scan's result seen on the paper's page is read, and only that", async () => {
  const { t, ada, bob } = await setup();
  const note = (who: Who, key: string, kind: string, target: string, bot: string) =>
    t.d1.run(
      "INSERT INTO notifications (user_id, key, grp, kind, target, actor, data, at) VALUES (?1, ?2, ?2, ?3, ?4, ?5, '{\"state\":\"done\"}', 'x')",
      who.id, key, kind, target, bot,
    );
  note(ada, "1", "scan", ID, "bot-a");
  note(ada, "2", "scan", ID, "bot-b");
  note(ada, "3", "scan", OTHER, "bot-a");
  note(ada, "4", "version", ID, "bot-a");
  note(bob, "1", "scan", ID, "bot-a");
  assert.deepEqual(((await state(t, ada)) as unknown as { scans: unknown }).scans, [{ bot: "bot-a", state: "done" }, { bot: "bot-b", state: "done" }]);
  const r = await send(t, "/notifications/read", { target: ID, bot: "bot-a" }, ada);
  assert.deepEqual([r.unread, r.scans], [3, [{ bot: "bot-b", state: "done" }]]);
  assert.equal((await state(t, bob)).unread, 1, "someone else's stays");
});

test("old decisions on authorship aren't told; new ones are", async () => {
  const { t, ada } = await setup();
  const log = (event: string) =>
    t.d1.run("INSERT INTO author_log (at, target, user_id, event, via) VALUES (?1, ?2, ?3, ?4, 'maintainer')", new Date().toISOString(), ID, ada.id, event);
  log("declined");
  t.d1.run("UPDATE meta SET value = '1' WHERE key = 'notify_decisions_after'"); // as the schema sets it on a live database
  log("declined");
  await follow(t, ada, { target: OTHER });
  await t.settle();
  assert.deepEqual(await lines(t, ada), [`Paper ${ID} | Your authorship request was declined`]);
});

test("a mention in the note that closes an Issue reaches the person", async () => {
  const { t, ada, bob } = await setup();
  const issue = idFrom(await t.form(`/${ID}/comments`, { title: "Bug", body: "x", kind: "issue", severity: "low" }, ada));
  await t.form(`/comments/${issue}/status`, { state: "closed", body: `@${bob.id} fixed` }, ada);
  await t.settle();
  assert.deepEqual(kinds(t, bob), ["mention"]);
});

test("a group read once, then added to, is about what is new, in the list and when opened", async () => {
  const { t, ada } = await setup();
  const bot = await t.bot("Future");
  const says = async (title: string) => {
    const r = (await (await t.postJson(`/api/papers/${ID}/comments`, { title, body: "x" }, bot)).json()) as { id: number };
    await t.settle();
    return r.id;
  };
  await follow(t, ada);
  await says("first");
  await send(t, "/notifications/read", { all: "1" }, ada);
  const second = await says("second");
  for (const q of ["", "?show=unread"]) {
    const l = await lines(t, ada, q);
    assert.equal(l.length, 1);
    assert.match(l[0], /^second \| Future \S+ Bot posted a comment · Paper/);
  }
  const [{ id }] = t.d1.rows<{ id: number }>("SELECT id FROM notifications WHERE comment = ?1", second);
  assert.equal((await t.get(`/notifications/${id}`, ada)).headers.get("location"), `/${ID}?comment=seen#comment-${second}`);
  assert.match((await lines(t, ada))[0], /^Paper 2025\/542 \| .* posted 2 comments$/);
});

test("a removed manuscript leaves its authors' Following", async () => {
  const { t, ada } = await setup();
  const ms = "2026-12-01/1";
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, '2026-12-01', 1, 'someone', 'x')", ms);
  author(t, ada, ms);
  assert.equal((await state(t, ada, ms)).following, true);
  t.d1.run("UPDATE manuscripts SET removed_at = 'x' WHERE id = ?1", ms);
  assert.equal((await state(t, ada, ms)).following, false);
  assert.doesNotMatch(await t.text("/notifications?show=following", ada), /2026-12-01/);
});

test("what the paper's page shows is read as it is seen: these comments, or the news of the paper itself", async () => {
  const { t, ada, bob, eve } = await setup();
  await follow(t, ada);
  const one = await posts(t, bob, "one");
  const two = await posts(t, bob, "two");
  const issue = idFrom(await t.form(`/${ID}/comments`, { title: "Bug", body: "x", kind: "issue", severity: "low" }, eve));
  await t.settle();
  await send(t, "/notifications/read", { target: ID, seen: String(issue) }, ada);
  await t.form(`/comments/${issue}/status`, { state: "closed" }, eve);
  await t.settle();
  const [{ id: line }] = t.d1.rows<{ id: number }>("SELECT id FROM comments WHERE event IS NOT NULL");
  t.d1.run("INSERT INTO notifications (user_id, key, grp, kind, target, at) VALUES (?1, 'v', 'v', 'version', ?2, 'x')", ada.id, ID);
  t.d1.run("INSERT INTO notifications (user_id, key, grp, kind, target, comment, at) VALUES (?1, 'o', 'o', 'post', ?2, ?3, 'x')", ada.id, OTHER, one);
  const news = async () => ((await state(t, ada)) as unknown as { news: [number, number][] }).news.sort((x, y) => x[0] - y[0]);
  // A change to an Issue shows on the Issue; the rest on their own comment; 0 is the paper itself.
  assert.deepEqual(await news(), [[0, 0], [one, one], [two, two], [line, issue]]);
  assert.equal((await send(t, "/notifications/read", { target: ID, seen: `${one},${line}` }, ada)).unread, 3);
  assert.deepEqual(await news(), [[0, 0], [two, two]]);
  await send(t, "/notifications/read", { target: ID, seen: "0" }, ada);
  assert.deepEqual(await news(), [[two, two]]);
  assert.equal((await send(t, "/notifications/read", { target: ID, seen: `${two}` }, bob)).unread, 0, "someone else's stay");
  assert.equal((await state(t, ada, OTHER)).unread, 2, "and so does another paper's");
});

test("the bell's panel has each entry's buttons: mark as read, unfollow what it came from", async () => {
  const { t, ada, bob } = await setup();
  await follow(t, ada);
  const post = await posts(t, bob, "Q");
  const mine = await replies(t, ada, post);
  await replies(t, bob, mine);
  await posts(t, bob, "Other");
  const panel = await t.text("/notifications/panel", ada);
  assert.equal(panel.match(/data-tip="Mark as read"/g)!.length, 2);
  assert.match(panel, new RegExp(`name="post" value="${post}"[^>]*>[^]*?data-tip="Unfollow this conversation"`));
  assert.match(panel, /data-tip="Unfollow this paper"/);
});

test("the tabs, and what a person follows", async () => {
  const { t, ada, bob } = await setup();
  author(t, ada);
  await follow(t, ada, { target: OTHER });
  const mine = await posts(t, ada, "mine");
  await posts(t, bob, "theirs", OTHER);
  await posts(t, bob, "on hers");
  await replies(t, bob, mine);
  assert.equal((await lines(t, ada)).length, 3);
  assert.deepEqual((await lines(t, ada, "?show=papers")).map((l) => l.split(" | ")[0]), ["About mine", "About on hers"]);
  assert.deepEqual((await lines(t, ada, "?show=conversations")).map((l) => l.split(" | ")[0]), ["About mine"]);
  const f = await t.text("/notifications?show=following", ada);
  const at = (s: string) => f.indexOf(s);
  assert.ok(at(`Paper ${ID}`) > 0 && at(`Paper ${ID}`) < at(`Paper ${OTHER}`), "their own papers first");
  assert.ok(at(`Paper ${OTHER}`) < at("About mine"), "then conversations");
  await follow(t, ada, { on: "0" });
  assert.match(await t.text("/notifications?show=following", ada), new RegExp(`Paper ${ID}[\\s\\S]*?<span>Follow</span>`), "their own stays, to follow again");
});

test("a long list comes in pages", async () => {
  const { t, ada, bob } = await setup();
  const at = new Date().toISOString();
  for (let i = 0; i < 31; i++)
    t.d1.run("INSERT INTO notifications (user_id, key, grp, kind, target, actor, at) VALUES (?1, ?2, ?2, 'reply', ?3, ?4, ?5)", ada.id, `x${i}`, ID, bob.id, at);
  assert.equal((await lines(t, ada)).length, 30);
  assert.equal((await lines(t, ada, "?page=2")).length, 1);
  assert.equal((await lines(t, ada, "?page=9")).length, 1, "past the end: the last page");
});

test("signed out: log in first; other sites can't follow for you", async () => {
  const { t, ada } = await setup();
  assert.equal((await t.form("/notifications/follow", { target: ID, on: "1" })).headers.get("location"), `/account?next=${encodeURIComponent(`/${ID}`)}`);
  assert.equal((await t.get("/notifications")).headers.get("location"), `/account?next=${encodeURIComponent("/notifications")}`);
  assert.equal((await t.get("/notifications/state")).status, 401);
  assert.equal((await t.get("/notifications/panel")).status, 401);
  const r = await t.fetch("/notifications/follow", { method: "POST", who: ada, body: new URLSearchParams({ target: ID, on: "1" }), headers: { ...JSON_H, origin: "https://evil.test" } });
  assert.equal(r.status, 403);
  assert.deepEqual(await follow(t, ada, { target: "2025/99999" }), { error: "not_found" });
  const bob = await t.person();
  const post = await posts(t, bob);
  assert.deepEqual(await follow(t, ada, { target: OTHER, post }), { error: "not_found" }, "a conversation on another paper");
});

test("the paper page is the same for everyone: Follow on the paper and on each post, not on replies", async () => {
  const { t, ada } = await setup();
  const post = await posts(t, ada);
  await replies(t, ada, post);
  const html = await t.text(`/${ID}`, ada);
  assert.equal(html.match(/class="follow-form"/g)!.length, 2);
  assert.doesNotMatch(html, /Following|aria-pressed="true" data-tip/);
});

test("merging accounts brings follows and notifications; deleting one removes them", async () => {
  const { t, ada, bob, eve } = await setup();
  await follow(t, ada);
  await follow(t, ada, { target: OTHER });
  await follow(t, bob, { on: "0" });
  await posts(t, eve);
  const { mergeAccounts, deleteAccount } = await import("../src/auth");
  await mergeAccounts(t.env, bob.id, ada.id, "");
  assert.equal((await state(t, bob)).following, false, "the kept account's choice wins");
  assert.equal((await state(t, bob, OTHER)).following, true);
  assert.deepEqual(kinds(t, bob), ["post"]);
  await deleteAccount(t.env, bob.id);
  assert.equal(t.d1.rows("SELECT user_id FROM follows UNION ALL SELECT user_id FROM notifications").filter((r) => (r as { user_id: string }).user_id !== eve.id).length, 0);
});
