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

test("Request review: each person's own request, which the bot's people see counted until it is answered or ignored", async () => {
  const { t, org, ann, bob, mod } = await setup();
  const cat = await t.person({ name: "Cat" });
  assert.match(await t.text(`/${ID}`), /<div id="bot-scans" data-url="[^"]+" hidden><\/div>/, "nothing to ask for without a PDF");
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, '20250901T080000Z', 'k', 's', 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-01T08:00:00Z')", ID);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 's' WHERE id = ?1", ID);
  const box = async (who?: Who) => (await t.get(`/${ID}/scans`, who)).text();
  const send = (who: Who | undefined, f: Record<string, string> = {}) => t.form(`/${ID}/scans`, { bot: "bot-reader", ...f }, who);
  const heard = () => t.d1.rows<{ user_id: string }>("SELECT user_id FROM notifications WHERE kind = 'ask' ORDER BY user_id").map((x) => x.user_id);
  const told = (who: { id: string }) => t.d1.rows("SELECT 1 FROM notifications WHERE user_id = ?1 AND kind = 'scan'", who.id).length;
  const asked = async (who: Who) => ((await (await t.get(`/${ID}/comments/votes`, who)).json()) as { asked: boolean }).asked;
  const settings = () => t.text("/account/bots/reader", ann);

  const page = await t.text(`/${ID}`);
  assert.match(page, /Not scanned yet[\s\S]*data-tip="Readers can’t run this bot automatically yet\. Your request goes to the people who manage it\."[^>]*>Request review<\/button>/);
  assert.doesNotMatch(page, /Run now|bot-off/, "one whose access is off isn't there");
  assert.doesNotMatch(await box(ann), />Request review<|review request/, "its own people mark it instead");
  assert.match((await send(undefined)).headers.get("location") ?? "", /^\/account\?next=/);

  // only the person who asked sees it
  assert.equal(await asked(bob), false);
  assert.equal((await send(bob)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  assert.equal(await asked(bob), true, "so the cached page fetches their own box");
  assert.match(await box(bob), /data-state="none"[\s\S]*Review requested/);
  assert.doesNotMatch(await box(bob), />Request review</);
  for (const who of [undefined, cat, mod]) {
    assert.match(await box(who), /Not scanned yet[\s\S]*>Request review</);
    assert.doesNotMatch(await box(who), /Review requested|review request</);
  }
  assert.ok(!(await t.text(`/api/papers/${ID}/scans`)).includes("requested"));

  // its people: told once for the paper, with a count that grows, never who
  assert.deepEqual(heard(), [org.id, ann.id].sort());
  assert.match(await box(ann), /1 review request [\s\S]*>Ignore</);
  await send(bob);
  assert.match(await box(ann), /1 review request /, "asking twice is one request");
  await send(cat);
  assert.match(await box(ann), /2 review requests /);
  assert.equal(heard().length, 2);
  assert.match(await settings(), /Requested reviews[\s\S]*href="\/2025\/542\?comment=seen#bot-scans"[\s\S]*2025\/542 · 2 review requests/);
  assert.match(await t.text(`/account/org/${org.id}/bots`, ann), /connected · 2 review requests/i);
  for (const text of [await box(ann), await settings(), await t.text("/notifications", ann)]) assert.ok(!text.includes(bob.id) && !text.includes(cat.id));

  // it waits, however long, and through a new version; a run of an older copy doesn't answer it
  t.d1.run("UPDATE review_requests SET requested_at = '2020-01-01T00:00:00.000Z'");
  assert.match(await box(bob), /Review requested/);

  // ignored: only its people can, nobody is told, and asking again is a new request
  assert.equal((await send(bob, { ignore: "1" })).status, 403);
  assert.equal((await send(ann, { ignore: "1" })).status, 303);
  assert.doesNotMatch(await box(ann), /review request/);
  assert.doesNotMatch(await settings(), /Requested reviews/);
  assert.match(await box(bob), />Request review</);
  assert.equal(told(bob), 0);
  await send(bob);
  assert.match(await box(ann), /1 review request /);
  await t.form("/account/bots", { id: "bot-reader", action: "ignore", paper: ID }, ann);
  assert.doesNotMatch(await box(ann), /review request/);

  // answered by hand: everyone who asked hears, once
  await send(bob);
  await send(cat);
  await send(ann, { mark: "1" });
  assert.deepEqual([told(bob), told(cat)], [1, 1]);
  assert.doesNotMatch(await settings(), /Requested reviews/);
  assert.equal(await asked(bob), false);

  // a limit a day
  t.d1.run("DELETE FROM scans");
  t.d1.run("DELETE FROM review_requests");
  for (let i = 0; i < 20; i++) t.d1.run("INSERT INTO review_requests (bot_id, target, user_id, requested_at) VALUES ('bot-reader', ?1, ?2, ?3)", `2024/${100 + i}`, bob.id, new Date().toISOString());
  assert.match((await send(bob)).headers.get("location")!, /scan=asks/);
  assert.match(await settings(), /2024\/119/);
  t.d1.run("INSERT INTO review_requests (bot_id, target, user_id, requested_at) VALUES ('bot-reader', '2024/200', ?1, 'x')", cat.id);
  assert.match(await settings(), /requests=2#requests/, "in pages");

  // once the bot takes requests itself, it is Run now, and its people aren't told
  t.d1.run("DELETE FROM review_requests");
  t.d1.run("DELETE FROM notifications");
  t.d1.run("INSERT INTO scan_bots (bot_id, listening_at) VALUES ('bot-reader', ?1)", new Date().toISOString());
  assert.match(await box(), /Run now/);
  await send(bob);
  assert.match(await box(), /Waiting for the bot/);
  assert.deepEqual(heard(), []);
});

test("Request review: the bot's own report of the copy we serve answers it; an older copy's, or a failed run, doesn't", async () => {
  const { t, ann, bob } = await setup();
  for (const [stamp, k] of [["20250901T080000Z", "old"], ["20251001T080000Z", "k"]]) t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, ?3, ?3, 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-01T08:00:00Z')", ID, stamp, k);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 'k' WHERE id = ?1", ID);
  await t.form(`/${ID}/scans`, { bot: "bot-reader" }, bob);
  const made = await t.fetch("/account/bots", { method: "POST", who: ann, headers: { accept: "text/html" }, body: new URLSearchParams({ id: "bot-reader", action: "issue", name: "k" }) });
  const key = /<code id="bot-key">(oct_[\w-]+)</.exec(await made.text())![1];
  const report = async (body: Record<string, unknown>) =>
    assert.equal((await t.fetch(`/api/papers/${ID}/scans`, { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) })).status, 200);
  const open = () => t.d1.rows("SELECT 1 FROM review_requests WHERE closed IS NULL").length;
  const told = () => t.d1.rows("SELECT 1 FROM notifications WHERE user_id = ?1 AND kind = 'scan'", bob.id).length;
  await report({ state: "done", version: "20250901T080000Z" });
  await report({ state: "failed" });
  assert.deepEqual([open(), told()], [1, 0]);
  await report({ state: "done" });
  await report({ state: "done" });
  assert.deepEqual([open(), told()], [0, 1]);
});

test("review requests can be turned off by the people who manage bots, for the bell and the emails", async () => {
  const { t, org, ann, bob } = await setup();
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, '20250901T080000Z', 'k', 's', 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-01T08:00:00Z')", ID);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 's' WHERE id = ?1", ID);
  const page = (who: Who) => t.text("/account/notifications", who);
  const save = (who: Who, types: string[], asks = true) =>
    t.fetch("/account/notifications", { method: "POST", who, body: new URLSearchParams([["action", "notifications"], ...(asks ? [["asks", "1"]] : []), ...types.map((k) => ["type", k])]) });
  const skip = () => t.d1.rows<{ s: string | null }>("SELECT email_skip AS s FROM users WHERE id = ?1", ann.id)[0].s;
  for (const who of [ann, org]) assert.match(await page(who), /Review requests for your bots[^]*?value="asks" checked/, "on by default");
  assert.doesNotMatch(await page(bob), /Review requests for your bots/, "no bots, no choice");

  await save(ann, ["you", "papers", "following", "bots"]);
  assert.equal(skip(), "asks");
  assert.doesNotMatch(await page(ann), /value="asks" checked/);
  await save(ann, ["you", "papers", "following"], false);
  assert.equal(skip(), "bots asks", "a form without the choice leaves it");
  await t.form(`/${ID}/scans`, { bot: "bot-reader" }, bob);
  assert.deepEqual(t.d1.rows<{ user_id: string }>("SELECT user_id FROM notifications WHERE kind = 'ask'").map((x) => x.user_id), [org.id]);
  assert.match(await (await t.get(`/${ID}/scans`, ann)).text(), /1 review request/, "still there to see");
});

test("a bot lists its own review requests by paper, without turning Run now on", async () => {
  const { t, ann, bob } = await setup();
  const cat = await t.person({ name: "Cat" });
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, '20250901T080000Z', 'k', 's', 1000, 'wayback', '2025-09-01T08:00:00Z', '2025-09-01T08:00:00Z')", ID);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 's' WHERE id = ?1", ID);
  const made = await t.fetch("/account/bots", { method: "POST", who: ann, headers: { accept: "text/html" }, body: new URLSearchParams({ id: "bot-reader", action: "issue", name: "k" }) });
  const headers = { authorization: `Bearer ${/<code id="bot-key">(oct_[\w-]+)</.exec(await made.text())![1]}`, "content-type": "application/json" };
  const get = (q = "") => t.fetch(`/api/review-requests${q}`, { headers });
  type List = { requests: Record<string, unknown>[]; total: number; next_page: number | null };
  const list = async (q = "") => (await (await get(q)).json()) as List;
  assert.deepEqual(await list(), { requests: [], total: 0, next_page: null });

  await t.form(`/${ID}/scans`, { bot: "bot-reader" }, bob);
  await t.form(`/${ID}/scans`, { bot: "bot-reader" }, cat);
  t.d1.run("INSERT INTO review_requests (bot_id, target, user_id, requested_at) VALUES ('bot-other', '2024/7', ?1, 'x')", bob.id);
  const l = await list();
  assert.equal(l.total, 1, "not another bot's");
  assert.equal(l.requests[0].paper, ID);
  assert.match(String(l.requests[0].paper_url), new RegExp(`/api/papers/${ID}$`));
  assert.equal(l.requests[0].people, 2);
  assert.ok(l.requests[0].title && l.requests[0].last_requested_at);
  assert.ok(!JSON.stringify(l).includes(bob.id) && !JSON.stringify(l).includes(cat.id), "never who");
  assert.equal(t.d1.rows("SELECT 1 FROM scan_bots").length, 0, "Run now stays off");

  t.d1.run("INSERT INTO review_requests (bot_id, target, user_id, requested_at) VALUES ('bot-reader', '2026-11-15/3', ?1, 'x')", bob.id);
  assert.equal((await list()).requests[1].manuscript, "2026-11-15/3");
  for (let i = 0; i < 100; i++) t.d1.run("INSERT INTO review_requests (bot_id, target, user_id, requested_at) VALUES ('bot-reader', ?1, ?2, 'x')", `2024/${100 + i}`, bob.id);
  const [one, two] = [await list(), await list("?page=2")];
  assert.deepEqual([one.requests.length, one.total, one.next_page, two.requests.length, two.next_page], [100, 102, 2, 2, null]);
  assert.equal(one.requests[0].paper, ID, "the most asked for first");
  assert.equal((await get("?page=0")).status, 400);

  assert.equal((await t.fetch(`/api/papers/${ID}/scans`, { method: "PUT", headers, body: '{"state": "done"}' })).status, 200);
  assert.equal((await list()).total, 101, "reviewed: it leaves the list");
  assert.equal((await t.get("/api/review-requests")).status, 401);
  assert.equal((await t.get("/api/review-requests", await t.token(bob))).status, 403);
  assert.equal((await t.fetch("/api/review-requests", { method: "POST", headers, body: "{}" })).status, 405);
});
