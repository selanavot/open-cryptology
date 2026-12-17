// The daily notification email (notifymail.ts). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { sendDigests } from "../src/notifymail";
import { ORIGIN, testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const OTHER = "2024/700";
const DAY = 86400_000;

async function setup(over = {}) {
  const t = await testWorker({ NOTIFY_FROM: "notifications@example.test", ...over });
  t.paper(ID, ["Ada"]);
  t.paper(OTHER, ["Ada"]);
  const ada = await t.person({ name: "Ada" });
  const bob = await t.person({ name: "Bob" });
  address(t, ada, "ada@example.test");
  await t.form("/notifications/follow", { target: ID, on: "1" }, ada);
  return { t, ada, bob };
}
/** An email on the person's (Google) log-in. */
const address = (t: TestWorker, who: Who, email: string) =>
  t.d1.run("INSERT INTO identity_emails (provider, provider_user_id, email, updated_at) VALUES ('google', ?1, ?2, 'x')", `g-${who.id}`, email);
const post = async (t: TestWorker, who: Who, title: string, id = ID) => {
  const r = await t.form(`/${id}/comments`, { title, body: "x" }, who);
  await t.settle();
  return Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);
};
/** The run `days` days from now, when what was just posted is due. */
const run = (t: TestWorker, days = 1) => sendDigests(t.env, Date.now() + days * DAY);
const keyOf = (t: TestWorker, who: Who) => t.d1.rows<{ email_key: string }>("SELECT email_key FROM users WHERE id = ?1", who.id)[0].email_key;
const isOff = (t: TestWorker, who: Who) => t.d1.rows<{ off: string | null }>("SELECT email_off_at AS off FROM users WHERE id = ?1", who.id)[0].off !== null;

test("what is new goes out once, with links that say who it is from and how to stop", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "Lemma <3> for $n+1$");
  assert.equal(await sendDigests(t.env, Date.now() - DAY), 0, "not due yet");
  assert.equal(await run(t), 1);
  assert.equal(t.mail.length, 1);
  const m = t.mail[0];
  const key = keyOf(t, ada);
  const [{ id }] = t.d1.rows<{ id: number }>("SELECT id FROM notifications");
  assert.deepEqual([m.to, m.from, m.subject], ["ada@example.test", "notifications@example.test", "Bob posted a comment: Lemma <3> for n+1"]);
  assert.equal(
    m.text,
    `Lemma <3> for n+1\nBob posted a comment · Paper ${ID}\n${ORIGIN}/notifications/${id}?key=${key}\n\nYou have an account on Open Cryptology.\nAll notifications: ${ORIGIN}/notifications\nTurn off this daily email: ${ORIGIN}/notifications/email?key=${key}\n`,
  );
  assert.match(m.html, /Lemma &lt;3&gt; for n\+1/);
  assert.equal(m.headers["List-Unsubscribe"], `<${ORIGIN}/notifications/email?key=${key}>`);
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  for (const days of [1, 2]) assert.equal(await run(t, days), 0, "never again");
});

test("read in the app, or about a scan: no email", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "Seen");
  await t.form("/notifications/read", { all: "1" }, ada);
  t.d1.run("INSERT INTO notifications (user_id, key, grp, kind, target, data, at) VALUES (?1, 's', 's', 'scan', ?2, '{}', ?3)", ada.id, ID, new Date().toISOString());
  assert.equal(await run(t), 0);
});

test("several: the subject counts them, a conversation is one, and a day is one email", async () => {
  const { t, bob } = await setup();
  const eve = await t.person({ name: "Eve" });
  const q = await post(t, bob, "Question");
  await t.form(`/${ID}/comments`, { body: "Reply", reply_to: String(q) }, eve);
  await post(t, eve, "Another");
  await t.settle();
  assert.equal(await run(t), 1);
  assert.equal(t.mail[0].subject, "Eve posted a comment, and 1 more");
  assert.match(t.mail[0].text, /Question\nEve replied · 1 more new · Paper/);
  // Something from before the day's email turns up after it: the next day.
  t.d1.run("UPDATE notifications SET emailed_at = NULL WHERE id = (SELECT MIN(id) FROM notifications)");
  assert.equal(await run(t), 0);
  assert.equal(await run(t, 2), 1);
});

test("what is said to the person comes first, and makes the subject", async () => {
  const { t, ada, bob } = await setup();
  const q = await post(t, ada, "Mine", OTHER);
  await t.form(`/${OTHER}/comments`, { body: `@${ada.id} look`, reply_to: String(q) }, bob);
  await post(t, bob, "Later news");
  assert.equal(await run(t), 1);
  assert.equal(t.mail[0].subject, "Bob mentioned you, and 1 more");
  assert.match(t.mail[0].text, /^Mine\n[^]*Later news\n/);
});

test("off: on the account page, with the email's link, or with the mail app's button", async () => {
  const { t, ada, bob } = await setup();
  assert.match(await t.text("/account", ada), /<option value="ada@example.test" selected>/);
  await t.form("/account", { action: "email", to: "" }, ada);
  assert.match(await t.text("/account", ada), /<option value="" selected>Off/);
  await post(t, bob, "While off");
  assert.equal(await run(t), 0);
  await t.form("/account", { action: "email", to: "ada@example.test" }, ada);
  assert.equal(await run(t), 1);

  const link = `/notifications/email?key=${keyOf(t, ada)}`;
  assert.match(await t.text(link), /Turn it off/);
  assert.equal(isOff(t, ada), false, "opening the link changes nothing");
  // No cookie, and no Origin of ours: a mail provider's server.
  const oneClick = await t.fetch(link, { method: "POST", body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }), headers: { origin: "https://mail.example" } });
  assert.equal(oneClick.status, 200);
  assert.equal(isOff(t, ada), true);
  assert.match(await (await t.form(link, { on: "1" })).text(), /Turn it off/);
  assert.equal(isOff(t, ada), false);
  assert.match(await (await t.form(link, { on: "0" })).text(), /The daily email is off/);
  assert.equal((await t.get("/notifications/email?key=aaaaaaaaaaaaaaaaaaaaaaaa")).status, 404);
  assert.equal((await t.form("/notifications/email", { on: "0" }, bob)).status, 404);
  assert.equal((await t.get("/notifications/email", bob)).headers.get("location"), "/account#email");
});

test("the address: the first log-in method's, or the one they pick; only their own", async () => {
  const { t, ada, bob } = await setup();
  t.d1.run("INSERT INTO identities (provider, provider_user_id, user_id, handle, url, name, avatar, created_at) VALUES ('github', '7', ?1, 'ada', '', 'Ada', '', '2999')", ada.id);
  t.d1.run("INSERT INTO identity_emails (provider, provider_user_id, email, updated_at) VALUES ('github', '7', 'ada@work.test', 'x')");
  assert.equal((await t.form("/account", { action: "email", to: "someone@else.test" }, ada)).status, 400);
  await post(t, bob, "one");
  await run(t);
  await t.form("/account", { action: "email", to: "ada@work.test" }, ada);
  await post(t, bob, "two");
  await run(t, 2);
  t.d1.run("DELETE FROM identity_emails WHERE provider = 'github'");
  await post(t, bob, "three");
  await run(t, 3);
  assert.deepEqual(t.mail.map((m) => m.to), ["ada@example.test", "ada@work.test", "ada@example.test"]);
  assert.doesNotMatch(await t.text("/account", bob), /Daily email/, "no address, nothing to choose");
});

test("a link in the email: read for its owner, leads on for anyone holding it, and needs the key", async () => {
  const { t, ada, bob } = await setup();
  const c = await post(t, bob, "Q");
  await run(t);
  const path = /\/notifications\/\d+\?key=\w+/.exec(t.mail[0].text)![0];
  const there = `/${ID}?comment=seen#comment-${c}`;
  const unread = () => t.d1.rows("SELECT 1 FROM notifications WHERE read_at IS NULL").length;
  assert.equal((await t.get(path)).headers.get("location"), there);
  assert.equal((await t.get(path, bob)).headers.get("location"), there);
  assert.equal(unread(), 1, "a mail scanner opening it reads nothing");
  assert.match((await t.get(path.split("?")[0])).headers.get("location")!, /^\/account\?next=/);
  assert.equal((await t.get(path, ada)).headers.get("location"), there);
  assert.equal(unread(), 0);
});

test("failures: a bad address is dropped, anything else is tried again", async () => {
  let code = "E_DAILY_LIMIT_EXCEEDED";
  let tries = 0;
  const sent: string[] = [];
  const { t, bob } = await setup({
    MAILER: { send: async (m: { to: string }) => { tries++; if (code) throw Object.assign(new Error("no"), { code }); sent.push(m.to); } },
  });
  for (let i = 0; i < 4; i++) {
    const p = await t.person();
    address(t, p, `p${i}@example.test`);
    await t.form("/notifications/follow", { target: ID, on: "1" }, p);
  }
  await post(t, bob, "news");
  assert.equal(await run(t), 0);
  assert.equal(tries, 3, "three failures in a row end the run");
  code = "";
  assert.equal(await run(t), 5, "the next run sends them all");
  code = "E_RECIPIENT_SUPPRESSED";
  await post(t, bob, "more");
  tries = 0;
  assert.equal(await run(t, 2), 0);
  assert.equal(tries, 5, "one bad address doesn't stop the others");
  code = "";
  assert.equal(await run(t, 2), 0, "and isn't tried again");
  assert.equal(sent.length, 5);
});

test("nobody: without a sender, deleted, suspended, or after three days", async () => {
  const off = await setup({ NOTIFY_FROM: undefined });
  await post(off.t, off.bob, "x");
  assert.equal(await run(off.t), 0);
  const { t, ada, bob } = await setup();
  await post(t, bob, "x");
  assert.equal(await run(t, 5), 0, "old news");
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = ?1", ada.id);
  assert.equal(await run(t), 0);
  t.d1.run("UPDATE users SET suspended_at = NULL WHERE id = ?1", ada.id);
  const { deleteAccount, mergeAccounts } = await import("../src/auth");
  await t.form("/account", { action: "email", to: "" }, ada);
  await mergeAccounts(t.env, bob.id, ada.id, "");
  assert.equal(isOff(t, bob), true, "off on either account stays off when they merge");
  await deleteAccount(t.env, bob.id);
  assert.equal(await run(t), 0);
});
