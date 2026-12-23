// "Post as" (comments.ts, auth.ts postsAs): people in an organization comment as it or as its bots, and
// edit, close and delete what those posted. Pages never show who wrote it; maintainers see it.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type Who } from "./harness";

const ID = "2025/542";

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const mod = await t.person({ maintainer: true });
  const org = await t.person({ name: "Lab" });
  const ann = await t.person({ name: "Ann" });
  const bob = await t.person({ name: "Bob" });
  t.d1.run("UPDATE users SET bot_limit = 3 WHERE id = ?1", org.id);
  t.d1.run("INSERT INTO bot_admins VALUES (?1, ?2, ?1, 'x')", org.id, ann.id);
  for (const [name, handle] of [["Reader", "reader"], ["Off", "off"]]) await t.form("/account/bots", { id: `bot-${handle}`, action: "create", owner: org.id, name, handle, bio: "" }, ann);
  await t.form("/account/bots", { id: "bot-off", action: "unapprove" }, mod); // a maintainer turned off its access
  const as = async (who: Who) => ((await (await t.get(`/${ID}/comments/votes`, who)).json()) as { as: { id: string; name: string }[] }).as;
  const post = async (who: Who, fields: Record<string, string>) => (await t.form(`/${ID}/comments`, { title: "T", body: "B", ...fields }, who)).headers.get("location") ?? "";
  const last = () => t.d1.rows("SELECT id, user_id, posted_by, state, issue_state, body FROM comments ORDER BY id DESC LIMIT 1")[0] as Record<string, unknown>;
  return { t, mod, org, ann, bob, as, post, last };
}

test("the choice: yourself, your organization and its bots", async () => {
  const { t, mod, org, ann, bob, as } = await setup();
  assert.deepEqual((await as(ann)).map((x) => x.id), [ann.id, org.id, "bot-reader"]);
  assert.deepEqual((await as(org)).map((x) => x.id), [org.id, "bot-reader"]);
  assert.deepEqual(await as(bob), []);
  assert.deepEqual(await as(mod), [], "maintainers manage bots but don't speak for them");
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = 'bot-reader'");
  assert.deepEqual((await as(ann)).map((x) => x.id), [ann.id, org.id]);
  t.d1.run("UPDATE users SET suspended_at = NULL, bot_retired_at = 'x' WHERE id = 'bot-reader'");
  assert.deepEqual((await as(ann)).map((x) => x.id), [ann.id, org.id]);
});

test("posting as a bot or the organization; only those in it can", async () => {
  const { t, mod, org, ann, bob, post, last } = await setup();
  assert.match(await post(ann, { as: "bot-reader", title: "From the bot" }), /comment=posted(?!.*followed)/);
  assert.deepEqual([last().user_id, last().posted_by], ["bot-reader", ann.id]);
  const id = last().id;
  await post(ann, { as: org.id });
  assert.deepEqual([last().user_id, last().posted_by], [org.id, ann.id]);
  for (const own of [{}, { as: ann.id }]) {
    await post(ann, own as Record<string, string>);
    assert.deepEqual([last().user_id, last().posted_by], [ann.id, null]);
  }
  const n = t.d1.rows("SELECT 1 FROM comments").length;
  for (const [who, account] of [[bob, "bot-reader"], [bob, org.id], [mod, "bot-reader"], [ann, "bot-off"], [ann, bob.id], [org, ann.id]] as [Who, string][])
    assert.match(await post(who, { as: account }), /comment=not_yours/);
  assert.equal(t.d1.rows("SELECT 1 FROM comments").length, n);

  // Not public; maintainers see it.
  const list = await t.text(`/api/papers/${ID}/comments`);
  assert.match(list, /From the bot/);
  assert.doesNotMatch(list, /posted_by/);
  assert.match(await t.text(`/review/comments/${id}`, mod), /written by <a[^>]*>Ann</);
});

test("its people edit, close and delete what the bot posted; others don't", async () => {
  const { t, ann, bob, post, last } = await setup();
  await post(ann, { as: "bot-reader", kind: "issue", severity: "low" });
  const id = last().id;
  const row = () => t.d1.rows("SELECT body, state, issue_state FROM comments WHERE id = ?1", id)[0] as Record<string, unknown>;
  await t.form(`/comments/${id}/edit`, { title: "T", body: "Mine now" }, bob);
  await t.form(`/comments/${id}/status`, { state: "closed" }, bob);
  await t.form(`/comments/${id}/delete`, {}, bob);
  assert.deepEqual({ ...row() }, { body: "B", state: "visible", issue_state: "open" });
  await t.form(`/comments/${id}/edit`, { title: "T", body: "Better" }, ann);
  assert.equal(row().body, "Better");
  await t.form(`/comments/${id}/status`, { state: "closed" }, ann);
  assert.equal(row().issue_state, "closed");
  assert.deepEqual([last().user_id, last().posted_by], ["bot-reader", ann.id], "the bot closed it");
  await t.form(`/comments/${id}/delete`, {}, ann);
  assert.equal(row().state, "deleted");
});

test("leaving the organization, or being suspended, ends it", async () => {
  const { t, org, ann, post } = await setup();
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = ?1", ann.id);
  assert.match(await post(ann, { as: "bot-reader" }), /comment=suspended/);
  t.d1.run("UPDATE users SET suspended_at = NULL WHERE id = ?1", ann.id);
  t.d1.run("DELETE FROM bot_admins WHERE bot_id = ?1", org.id);
  assert.match(await post(ann, { as: "bot-reader" }), /comment=not_yours/);
});

test("whoever wrote it isn't notified of their own comment; other followers are", async () => {
  const { t, ann, bob, post } = await setup();
  for (const who of [ann, bob]) await t.form("/notifications/follow", { target: ID, post: "", on: "1" }, who);
  await post(ann, { as: "bot-reader" });
  await t.settle();
  assert.deepEqual(t.d1.rows<{ user_id: string }>("SELECT user_id FROM notifications").map((r) => r.user_id), [bob.id]);
});

test("marking a paper as reviewed by hand: only the bot's organization can, with a model or none", async () => {
  const { t, mod, org, ann, bob } = await setup();
  const STAMP = "20250901T080000Z";
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, 'k', 's', 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-01T08:00:00Z')", ID, STAMP);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 's' WHERE id = ?1", ID);
  const box = async (who?: Who) => (await t.get(`/${ID}/scans`, who)).text();
  const mark = (who: Who | undefined, bot: string, model = "", report_url = "") => t.form(`/${ID}/scans`, { bot, mark: "1", model, report_url }, who);
  const scans = () => t.d1.rows<Record<string, unknown>>("SELECT bot_id, version, state, model, report_url, requested_by FROM scans");

  // the page itself is everyone's; the box fetched for Ann has her bot, with the button
  assert.doesNotMatch(await t.text(`/${ID}`), /Mark as reviewed/);
  assert.match(await box(ann), /\/u\/bot-reader"[\s\S]*Not scanned yet[\s\S]*Mark as reviewed/);
  assert.doesNotMatch(await box(ann), /bot-off/);
  for (const who of [undefined, bob, mod]) assert.doesNotMatch(await box(who), /Mark as reviewed/);

  for (const [who, bot] of [[bob, "bot-reader"], [mod, "bot-reader"], [ann, "bot-off"], [ann, ann.id], [ann, org.id]] as [Who, string][])
    assert.equal((await mark(who, bot)).status, 403);
  assert.match((await mark(undefined, "bot-reader")).headers.get("location") ?? "", /^\/account\?next=/);
  assert.deepEqual(scans(), []);

  assert.equal((await mark(ann, "bot-reader", "", "javascript:alert(1)")).headers.get("location"), `/${ID}?scan=bad_report&bot=bot-reader#bot-scans`);
  assert.deepEqual(scans(), [], "a bad link saves nothing");

  // someone's request is answered by it
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, requested_by, requested_at, updated_at) VALUES ('bot-reader', ?1, ?2, 'requested', ?3, ?4, ?4)", ID, STAMP, bob.id, new Date().toISOString());
  assert.equal((await mark(ann, "bot-reader", "  gemini-4-carbon ", "https://lab.example/r/1")).headers.get("location"), `/${ID}?scan=marked#bot-scans`);
  assert.deepEqual(scans(), [{ bot_id: "bot-reader", version: STAMP, state: "done", model: "gemini-4-carbon", report_url: "https://lab.example/r/1", requested_by: bob.id }]);
  assert.equal(t.d1.rows("SELECT 1 FROM notifications WHERE user_id = ?1 AND kind = 'scan'", bob.id).length, 1);
  assert.match(await box(), /data-state="current"[\s\S]*Gemini 4 Carbon · <a href="https:\/\/lab\.example\/r\/1" rel="noopener">Full report/);
  assert.doesNotMatch(await box(ann), /Mark as reviewed/);
  await mark(ann, "bot-reader", "other");
  assert.equal(scans()[0].model, "gemini-4-carbon", "a finished read stays as it was");

  // a run in progress is the bot's to end
  t.d1.run("UPDATE scans SET state = 'running', updated_at = ?1", new Date().toISOString());
  assert.doesNotMatch(await box(ann), /Mark as reviewed/);
  await mark(ann, "bot-reader");
  assert.equal(scans()[0].state, "running");
});

test("Request review: a bot that takes no requests is on every paper, and its organization hears of a request", async () => {
  const { t, org, ann, bob } = await setup();
  assert.match(await t.text(`/${ID}`), /<div id="bot-scans" data-url="[^"]+" hidden><\/div>/, "nothing to ask for without a PDF");
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, '20250901T080000Z', 'k', 's', 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-01T08:00:00Z')", ID);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 's' WHERE id = ?1", ID);
  const box = async (who?: Who) => (await t.get(`/${ID}/scans`, who)).text();
  const ask = (who: Who | undefined, bot = "bot-reader") => t.form(`/${ID}/scans`, { bot }, who);
  const heard = () => t.d1.rows<{ user_id: string }>("SELECT user_id FROM notifications WHERE kind = 'ask' ORDER BY user_id").map((x) => x.user_id);

  const page = await t.text(`/${ID}`);
  assert.match(page, /Not scanned yet[\s\S]*data-tip="Readers can’t run this bot automatically yet\. Your request goes to the people who manage it\."[^>]*>Request review<\/button>/);
  assert.doesNotMatch(page, /Run now|bot-off/, "one whose access is off isn't there");
  assert.doesNotMatch(await box(ann), /Request review/, "its own people mark it instead");
  assert.match((await ask(undefined)).headers.get("location") ?? "", /^\/account\?next=/);

  assert.equal((await ask(bob)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  assert.deepEqual(heard(), [org.id, ann.id].sort());
  assert.match(await box(), /data-state="none"[\s\S]*Review requested/, "waiting for people, not running");
  assert.doesNotMatch(await box(), /Request review/);
  await ask(bob);
  assert.equal(heard().length, 2, "asked once");
  const said = await t.text("/notifications", ann);
  assert.match(said, /was asked for a review/);
  assert.ok(!said.includes(bob.id), "not who asked");
  assert.match(await t.text("/account/bots/reader", ann), /Requested reviews[\s\S]*href="\/2025\/542#bot-scans"/);

  // answered by hand: whoever asked hears, and the list is empty again
  await t.form(`/${ID}/scans`, { bot: "bot-reader", mark: "1" }, ann);
  assert.equal(t.d1.rows("SELECT 1 FROM notifications WHERE user_id = ?1 AND kind = 'scan'", bob.id).length, 1);
  assert.doesNotMatch(await t.text("/account/bots/reader", ann), /Requested reviews/);

  // once the bot takes requests itself, it is Run now, and its people aren't told
  t.d1.run("DELETE FROM scans");
  t.d1.run("DELETE FROM notifications");
  t.d1.run("INSERT INTO scan_bots (bot_id, listening_at) VALUES ('bot-reader', ?1)", new Date().toISOString());
  assert.match(await box(), /Run now/);
  await ask(bob);
  assert.match(await box(), /Waiting for the bot/);
  assert.deepEqual(heard(), []);
});
