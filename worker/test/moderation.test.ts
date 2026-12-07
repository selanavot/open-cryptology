// Moderation (moderation.ts): reports, the maintainer review pages and actions, suspended accounts,
// and comments' earlier versions. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { makePdf } from "./makepdf";

async function setup() {
  const t = await testWorker();
  t.paper("2025/542", ["Ada"]);
  const author = await t.person({ name: "Mallory" });
  const reader = await t.person({ name: "Carol" });
  const mod = await t.person({ name: "Maintainer", maintainer: true });
  const r = await t.form("/2025/542/comments", { title: "Buy now", body: "Cheap watches at example.test", kind: "comment" }, author);
  const id = Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);
  return { t, author, reader, mod, id };
}

const location = (r: Response) => r.headers.get("location") ?? "";

test("a reader reports a comment; the maintainer is emailed, sees it and hides it", async () => {
  const { t, reader, mod, id } = await setup();
  assert.match(await t.text("/2025/542"), new RegExp(`href="/report\\?comment=${id}"[^>]*data-can="other"`));

  const form = await t.text(`/report?comment=${id}`, reader);
  assert.match(form, /Report a comment/);
  assert.match(form, /Cheap watches/);
  let r = await t.form("/report", { kind: "comment", target: String(id), reason: "spam", note: "obvious spam" }, reader);
  assert.equal(r.status, 200);
  r = await t.form("/report", { kind: "comment", target: String(id), reason: "spam" }, reader); // again: still one open report
  assert.equal(r.status, 200);
  assert.equal(t.d1.rows("SELECT * FROM reports").length, 1);
  assert.equal(t.mail.filter((m) => /reported item/.test(m.subject)).length, 1);

  const list = await t.text("/review/reports", mod);
  assert.match(list, /Cheap watches/);
  assert.match(list, /obvious spam/);

  r = await t.form("/review/act", { kind: "comment", target: String(id), action: "hide", back: "/review/reports" }, mod);
  assert.equal(r.status, 303);
  assert.match(location(r), /^\/review\/reports\?done=comment%20hidden/);
  assert.doesNotMatch(await t.text("/2025/542"), /Cheap watches/);
  assert.equal(t.d1.rows<{ outcome: string }>("SELECT outcome FROM reports")[0].outcome, "actioned");
  assert.match(await t.text("/review/reports", mod), /No open reports/);
  const log = t.d1.rows<{ action: string; subject: string }>("SELECT action, subject FROM mod_log");
  assert.deepEqual(log.map((l) => l.action), ["hide"]);

  // and back again
  r = await t.form("/review/act", { kind: "comment", target: String(id), action: "unhide", back: `/review/comments/${id}` }, mod);
  assert.match(location(r), /comment%20restored/);
  assert.match(await t.text("/2025/542"), /Cheap watches/);
});

test("open reports come in pages, and an action returns to the same page", async () => {
  const { t, author, reader, mod } = await setup();
  for (let i = 1; i <= 25; i++) {
    const r = await t.form("/2025/542/comments", { title: `Post ${i}`, body: `Body number ${i}`, kind: "comment" }, author);
    const cid = /comment-(\d+)/.exec(location(r))![1];
    t.d1.run(
      "INSERT INTO reports (kind, target, reporter_id, reason, note, snapshot, created_at) VALUES ('comment', ?1, ?2, 'spam', NULL, '{}', ?3)",
      cid,
      reader.id,
      `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
    );
  }
  const first = await t.text("/review/reports", mod);
  assert.match(first, /Body number 25/);
  assert.doesNotMatch(first, /Body number 5\b/);
  assert.match(first, /href="\/review\/reports\?page=2" rel="next"/);
  const second = await t.text("/review/reports?page=2", mod);
  assert.match(second, /Body number 5\b/);
  assert.doesNotMatch(second, /Body number 25/);

  const last = /name="target" value="(\d+)"/.exec(second)![1];
  let r = await t.form("/review/act", { kind: "comment", target: last, action: "dismiss", back: "/review/reports?page=2" }, mod);
  assert.equal(location(r), "/review/reports?page=2&done=reports%20dismissed");
  // Past the last page: to the last one.
  r = await t.get("/review/reports?page=9", mod);
  assert.equal(r.status, 303);
  assert.equal(location(r), "/review/reports?page=2");
});

test("an account's comments come in pages, and its other lists under pills", async () => {
  const { t, author, reader, mod, id } = await setup();
  for (let i = 1; i <= 30; i++) t.d1.run("INSERT INTO comments (target, user_id, body, state, created_at, kind) VALUES ('2025/542', ?1, ?2, 'visible', ?3, 'comment')", author.id, `Note number ${i}`, `2026-02-01T00:00:${String(i).padStart(2, "0")}.000Z`);
  await t.form("/report", { kind: "comment", target: String(id), reason: "spam", note: "obvious spam" }, reader);
  const base = `/review/users/${author.id}`;
  const first = await t.text(base, mod);
  assert.match(first, /Note number 30/);
  assert.doesNotMatch(first, /Note number 5\b/);
  assert.match(first, new RegExp(`href="${base}\\?page=2" rel="next"`));
  assert.match(first, /Comments <span>31<\/span>/);
  const second = await t.text(`${base}?page=2`, mod);
  assert.match(second, /Note number 5\b/);
  assert.match(first, /Cheap watches/);
  assert.match(await t.text(`${base}?list=reports`, mod), /obvious spam/);
  const r = await t.form("/review/act", { kind: "comment", target: String(id), action: "hide", back: `${base}?page=2` }, mod);
  assert.equal(location(r), `${base}?page=2&done=comment%20hidden`);
});

test("hiding from the comment's menu is logged too", async () => {
  const { t, mod, id } = await setup();
  await t.form(`/comments/${id}/hide`, {}, mod);
  assert.equal(t.d1.rows<{ action: string }>("SELECT action FROM mod_log")[0].action, "hide");
});

test("dismissing closes the reports without touching the comment", async () => {
  const { t, reader, mod, id } = await setup();
  await t.form("/report", { kind: "comment", target: String(id), reason: "other" }, reader);
  await t.form("/review/act", { kind: "comment", target: String(id), action: "dismiss" }, mod);
  assert.equal(t.d1.rows<{ outcome: string }>("SELECT outcome FROM reports")[0].outcome, "dismissed");
  assert.match(await t.text("/2025/542"), /Cheap watches/);
});

test("review pages and actions are for maintainers only; reporting needs a sign-in", async () => {
  const { t, reader, id } = await setup();
  assert.equal((await t.get("/review/reports", reader)).status, 403);
  assert.equal((await t.form("/review/act", { kind: "comment", target: String(id), action: "hide" }, reader)).status, 403);
  assert.match(await t.text("/2025/542"), /Cheap watches/);
  const r = await t.get(`/report?comment=${id}`);
  assert.equal(r.status, 303);
  assert.match(location(r), /^\/account\?next=%2Freport%3Fcomment%3D/);
  // Signed-out readers see Report in the menu; it opens the log-in pop-up (data-login).
  const page = await t.text("/2025/542");
  assert.match(page, /<details class="cm-menu">/);
  assert.match(page, new RegExp(`href="/report\\?comment=${id}" rel="nofollow" data-can="other" data-login="Log in or create an account to report">Report`));
});

test("edits keep the earlier text for maintainers; a report keeps a copy if the author deletes it", async () => {
  const { t, author, reader, mod, id } = await setup();
  await t.form("/report", { kind: "comment", target: String(id), reason: "spam" }, reader);
  await t.form(`/comments/${id}/edit`, { body: "Nothing to see here" }, author);
  assert.doesNotMatch(await t.text("/2025/542"), /Cheap watches/);
  let page = await t.text(`/review/comments/${id}`, mod);
  assert.match(page, /Nothing to see here/);
  assert.match(page, /Earlier versions[\s\S]*Cheap watches/);
  assert.match(await t.text("/review/reports", mod), /Edited since it was reported/);

  await t.form(`/comments/${id}/delete`, {}, author);
  assert.equal(t.d1.rows("SELECT * FROM comment_revisions").length, 0);
  page = await t.text(`/review/comments/${id}`, mod);
  assert.match(page, /Deleted by its author\. As reported:[\s\S]*Cheap watches/);
});

test("a comment's edit history is public, until a maintainer deletes the earlier versions", async () => {
  const { t, author, mod, id } = await setup();
  assert.doesNotMatch(await t.text("/2025/542"), /\/history/); // not edited: no link
  await t.form(`/comments/${id}/edit`, { body: "Second text" }, author);
  await t.form(`/comments/${id}/edit`, { body: "Third text", title: "Retitled" }, author);
  assert.match(await t.text("/2025/542"), new RegExp(`<a class="cm-edited" href="/comments/${id}/history"`));

  const page = await t.text(`/comments/${id}/history`); // signed out
  assert.match(page, /Current[\s\S]*Third text[\s\S]*Earlier[\s\S]*Second text[\s\S]*Original[\s\S]*Cheap watches/);
  assert.match(page, /Retitled[\s\S]*Buy now/);
  assert.match(page, new RegExp(`<a class="report-link" href="/report\\?comment=${id}" rel="nofollow" data-login="Log in or create an account to report">Report</a>`));
  const one = (await (await t.get(`/api/comments/${id}`)).json()) as { history_url: string };
  assert.match(one.history_url, new RegExp(`/api/comments/${id}/history$`));
  const j = (await (await t.get(`/api/comments/${id}/history`)).json()) as { versions: { body: string; until: string | null }[] };
  assert.deepEqual(j.versions.map((v) => v.body), ["Third text", "Second text", "Cheap watches at example.test"]);
  assert.equal(j.versions[0].until, null);

  let r = await t.form("/review/act", { kind: "comment", target: String(id), action: "clear_history", back: `/review/comments/${id}` }, mod); // no tick
  assert.match(location(r), /nothing%20changed/);
  r = await t.form("/review/act", { kind: "comment", target: String(id), action: "clear_history", confirm: "yes", back: `/review/comments/${id}` }, mod);
  assert.match(location(r), /earlier%20versions%20deleted/);
  const after = await t.text(`/comments/${id}/history`);
  assert.doesNotMatch(after, /Cheap watches|Second text/);
  assert.match(after, /Earlier versions weren’t kept/);

  await t.form(`/comments/${id}/hide`, {}, mod);
  assert.equal((await t.get(`/comments/${id}/history`)).status, 404);
  assert.equal((await t.get(`/api/comments/${id}/history`)).status, 404);
});

test("a comment's short link goes to its place on the paper's page", async () => {
  const { t, id } = await setup();
  const r = await t.get(`/comments/${id}`);
  assert.equal(r.status, 302);
  assert.equal(location(r), `/2025/542#comment-${id}`);
  assert.equal((await t.get(`/comments/${id + 1000}`)).status, 404);
});

test("a suspended account can't post, edit, vote, rename or use agents; unsuspending undoes it", async () => {
  const { t, author, reader, mod, id } = await setup();
  const agent = await t.token(author);
  const r = await t.form("/review/act", { kind: "user", target: author.id, action: "suspend", note: "spam", back: `/review/users/${author.id}` }, mod);
  assert.match(location(r), /account%20suspended/);
  assert.match(await t.text(`/review/users/${author.id}`, mod), /suspended since/);

  let res = await t.form("/2025/542/comments", { title: "More", body: "More spam", kind: "comment" }, author);
  assert.match(location(res), /comment=suspended/);
  res = await t.form(`/comments/${id}/edit`, { body: "edited" }, author);
  assert.match(location(res), /comment=suspended/);
  const other = Number(/comment-(\d+)/.exec(location(await t.form("/2025/542/comments", { title: "Hi", body: "Real comment", kind: "comment" }, reader)))![1]);
  res = await t.form(`/comments/${other}/vote`, { vote: "1" }, author);
  assert.match(location(res), /comment=suspended/);
  res = await t.form("/account", { action: "profile", name: "Someone Else" }, author);
  assert.equal(res.status, 403);
  // Suspending revoked the agent's token.
  res = await t.postJson("/api/papers/2025/542/comments", { title: "Via agent", body: "x" }, agent);
  assert.equal(res.status, 401);
  // A token from after the suspension doesn't work either.
  res = await t.postJson("/api/papers/2025/542/comments", { title: "Via agent", body: "x" }, await t.token(author));
  assert.equal(res.status, 403);
  // Deleting their own comment still works.
  res = await t.form(`/comments/${id}/delete`, {}, author);
  assert.match(location(res), /comment=deleted/);
  // So does an upload attempt being refused.
  const fd = new FormData();
  fd.set("file", new File([makePdf({ pages: [["On Lattices", "Ada"]] })], "p.pdf", { type: "application/pdf" }));
  assert.equal((await t.multipart("/submit", fd, author)).status, 403);

  await t.form("/review/act", { kind: "user", target: author.id, action: "unsuspend" }, mod);
  res = await t.form("/2025/542/comments", { title: "Back", body: "I'm back", kind: "comment" }, author);
  assert.match(location(res), /comment=posted/);
  assert.deepEqual(t.d1.rows<{ action: string }>("SELECT action FROM mod_log ORDER BY id").map((x) => x.action), ["suspend", "unsuspend"]);
});

test("hide all hides every visible comment of the account and closes their reports", async () => {
  const { t, author, reader, mod, id } = await setup();
  await t.form("/2025/542/comments", { title: "Two", body: "Second spam", kind: "comment" }, author);
  await t.form("/report", { kind: "comment", target: String(id), reason: "spam" }, reader);
  let r = await t.form("/review/act", { kind: "user", target: author.id, action: "hide_all" }, mod); // no tick: nothing
  assert.match(location(r), /nothing%20changed/);
  r = await t.form("/review/act", { kind: "user", target: author.id, action: "hide_all", confirm: "yes" }, mod);
  assert.match(location(r), /2%20comments%20hidden/);
  const page = await t.text("/2025/542");
  assert.doesNotMatch(page, /Cheap watches|Second spam/);
  assert.equal(t.d1.rows("SELECT * FROM reports WHERE closed_at IS NULL").length, 0);
});

test("accounts can be reported, and a maintainer can reset an offensive name", async () => {
  const { t, author, reader, mod } = await setup();
  await t.form("/account", { action: "profile", name: "Rude Name" }, author);
  assert.match(await t.text(`/u/${author.id}`), new RegExp(`href="/report\\?user=${author.id}"`));
  await t.form("/report", { kind: "user", target: author.id, reason: "abuse" }, reader);
  assert.match(await t.text("/review/reports", mod), /Rude Name/);
  await t.form("/review/act", { kind: "user", target: author.id, action: "reset_name" }, mod);
  assert.doesNotMatch(await t.text(`/u/${author.id}`), /Rude Name/);
  assert.match(t.d1.rows<{ note: string }>("SELECT note FROM mod_log")[0].note, /Rude Name/);
});

test("bot and person profiles have a Report link; the bot's report keeps its bio", async () => {
  const { t, author, reader } = await setup();
  const b = await t.bot("Checker");
  t.d1.run("UPDATE users SET bot_bio = 'Checks proofs.' WHERE id = ?1", b.id);
  const botPage = await t.text(`/u/${b.id}`);
  assert.match(botPage, new RegExp(`<header class="ms-profile-head">[\\s\\S]*href="/report\\?user=${b.id}"[\\s\\S]*</header>`));
  assert.match(botPage, /Checks proofs\.[\s\S]*<p class="profile-foot">Want to run your own bot\?/); // the site's line is apart from the bio
  assert.match(await t.text(`/u/${author.id}`), new RegExp(`<header class="profile-head">[\\s\\S]*href="/report\\?user=${author.id}"[\\s\\S]*</header>`));

  await t.form("/report", { kind: "user", target: b.id, reason: "spam" }, reader);
  assert.deepEqual(JSON.parse(t.d1.rows<{ snapshot: string }>("SELECT snapshot FROM reports")[0].snapshot), { name: `Checker ${b.id}`, bio: "Checks proofs." });
});
