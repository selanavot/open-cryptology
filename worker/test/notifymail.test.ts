// Emails about notifications (notifymail.ts). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { sendDue } from "../src/notifymail";
import { ORIGIN, testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const OTHER = "2024/700";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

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
/** A run `ms` from now. Ten minutes on, what was just posted has waited long enough. */
const run = (t: TestWorker, ms = 10 * MIN) => sendDue(t.env, Date.now() + ms);
const keyOf = (t: TestWorker, who: Who) => t.d1.rows<{ email_key: string }>("SELECT email_key FROM users WHERE id = ?1", who.id)[0].email_key;
const isOff = (t: TestWorker, who: Who) => t.d1.rows<{ off: string | null }>("SELECT email_off_at AS off FROM users WHERE id = ?1", who.id)[0].off !== null;
const settings = (t: TestWorker, who: Who, f: { on?: boolean; to?: string; every?: string; types?: string[] }) => {
  const b = new URLSearchParams({ action: "notifications", on: "0", to: f.to ?? "ada@example.test", every: f.every ?? "1440" });
  if (f.on !== false) b.append("on", "1"); // as the page's form: its own 0, then the switch's 1
  for (const k of f.types ?? ["you", "papers", "following", "bots"]) b.append("type", k);
  return t.fetch("/account", { method: "POST", who, body: b, headers: { "content-type": "application/x-www-form-urlencoded" } });
};

test("something new is emailed within minutes, once, with links that say who it is from and how to stop", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "Lemma <3> for $n+1$");
  assert.equal(await run(t, MIN), 0, "not yet: more may follow, or they may be reading it");
  assert.equal(await run(t), 1);
  assert.equal(t.mail.length, 1);
  const m = t.mail[0];
  const key = keyOf(t, ada);
  const [{ id }] = t.d1.rows<{ id: number }>("SELECT id FROM notifications");
  assert.deepEqual([m.to, m.from, m.subject], ["ada@example.test", "notifications@example.test", "Bob posted a comment: “Lemma <3> for n+1”"]);
  assert.equal(
    m.text,
    `New for you on Open Cryptology:\n\nBob posted a comment: “Lemma <3> for n+1”\nPaper: Paper ${ID}\n${ORIGIN}/notifications/${id}?key=${key}\n\n-- \nYou get these emails because you have an account on Open Cryptology.\nAll notifications: ${ORIGIN}/notifications\nTurn off or change these emails: ${ORIGIN}/notifications/email?key=${key}\n`,
  );
  assert.match(m.html, /^<p>New for you on Open Cryptology:<\/p>\n<p><a href="[^"]+">Bob posted a comment: “Lemma &lt;3&gt; for n\+1”<\/a><br>Paper: Paper /);
  assert.match(m.html, /<hr>\n<p>You get these emails because you have an account on Open Cryptology\.<br><a href="[^"]+\/notifications">All notifications<\/a> · <a href="[^"]+\/notifications\/email\?key=\w+">Turn off or change these emails<\/a><\/p>$/);
  assert.doesNotMatch(m.html, /style=|<div|<span/, "plain: links and line breaks only");
  assert.equal(m.headers["List-Unsubscribe"], `<${ORIGIN}/notifications/email?key=${key}>`);
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  for (const ms of [20 * MIN, 2 * DAY]) assert.equal(await run(t, ms), 0, "never again");
});

test("after an email, the next waits a day, and goes only if something is still unread", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "First");
  assert.equal(await run(t), 1);
  await post(t, bob, "Second");
  assert.equal(await run(t, 2 * HOUR), 0);
  assert.equal(await run(t, 23 * HOUR), 0);
  assert.equal(await run(t, DAY + 15 * MIN), 1);
  assert.equal(t.mail[1].subject, "Bob posted a comment: “Second”");
  // Read on the site while waiting: no email. The wait is over by then, so what comes next goes at once.
  await post(t, bob, "Third");
  await t.form("/notifications/read", { all: "1" }, ada);
  assert.equal(await run(t, 3 * DAY), 0);
  await post(t, bob, "Fourth");
  assert.equal(await run(t, 3 * DAY), 1);
  assert.equal(t.mail[2].subject, "Bob posted a comment: “Fourth”");
});

test("how often is theirs to choose: right away, hourly, weekly; or no emails", async () => {
  const { t, ada, bob } = await setup();
  const later = async (title: string, every: string, waits: [number, number][]) => {
    await settings(t, ada, { every });
    t.d1.run("UPDATE users SET email_sent_at = ?1", new Date().toISOString());
    await post(t, bob, title);
    for (const [ms, n] of waits) assert.equal(await run(t, ms), n, `${every}: ${ms / MIN} minutes after the last email`);
  };
  await later("a", "0", [[10 * MIN, 1]]);
  await later("b", "60", [[50 * MIN, 0], [61 * MIN, 1]]);
  await later("c", "10080", [[6 * DAY, 0], [7 * DAY + MIN, 1]]);
  assert.equal(t.mail.length, 3);
  assert.equal((await settings(t, ada, { every: "7" })).status, 400);
  assert.equal((await settings(t, ada, { every: "" })).status, 400);
  const onSwitch = async () => /role="switch" name="on" value="1"( checked)?>/.exec(await t.text("/account/notifications", ada))![1] === " checked";
  assert.equal(await onSwitch(), true);
  await settings(t, ada, { on: false, every: "60", types: ["you"] });
  assert.equal(isOff(t, ada), true);
  assert.equal(await onSwitch(), false);
  assert.match(await t.text("/account/notifications", ada), /value="you" checked>[^]*value="papers">[^]*<option value="60" selected>/, "the rest is kept for when they are on again");
  await post(t, bob, "while off");
  assert.equal(await run(t, 30 * DAY), 0);
  await settings(t, ada, { every: "0" });
  assert.match(await t.text("/account/notifications", ada), /<option value="0" selected>Right away/);
  assert.equal(await run(t), 0, "turning them on starts from now");
});

test("several: the subject counts them, a conversation is one entry", async () => {
  const { t, bob } = await setup();
  const eve = await t.person({ name: "Eve" });
  const q = await post(t, bob, "Question");
  await t.form(`/${ID}/comments`, { body: "Reply", reply_to: String(q) }, eve);
  await post(t, eve, "Another");
  await t.settle();
  assert.equal(await run(t), 1);
  assert.equal(t.mail[0].subject, "Eve posted a comment, and 1 more notification");
  assert.match(t.mail[0].text, /Eve replied in “Question”\nPaper: Paper [^\n]+\n1 more new in this conversation\nhttp/);
});

test("what is said to the person comes first, and makes the subject", async () => {
  const { t, ada, bob } = await setup();
  const q = await post(t, ada, "Mine", OTHER);
  await t.form(`/${OTHER}/comments`, { body: `@${ada.id} look`, reply_to: String(q) }, bob);
  await post(t, bob, "Later news");
  assert.equal(await run(t), 1);
  assert.equal(t.mail[0].subject, "Bob mentioned you, and 1 more notification");
  assert.match(t.mail[0].text, /^New for you on Open Cryptology:\n\nBob mentioned you in “Mine”\n[^]*Bob posted a comment: “Later news”\n/);
});

test("what to hear about is theirs to choose, for the bell and the emails: to them, their papers, what they follow, bots", async () => {
  const { t, ada, bob } = await setup();
  const bot = await t.bot("Future");
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'orcid-work', 'x')", OTHER, ada.id);
  const inBell = async () => [...new Set(t.d1.rows<{ title: string }>("SELECT COALESCE(r.title, c.title) AS title FROM notifications n JOIN comments c ON c.id = n.comment LEFT JOIN comments r ON r.id = c.reply_to WHERE n.user_id = ?1 AND n.read_at IS NULL", ada.id).map((r) => r.title))].sort();
  const all = async () => {
    t.d1.run("UPDATE users SET email_sent_at = NULL");
    t.d1.run("UPDATE notifications SET read_at = 'x'");
    const mine = await post(t, ada, "Mine");
    await t.form(`/${ID}/comments`, { body: "Answer", reply_to: String(mine) }, bob); // to her
    await post(t, bob, "On hers", OTHER); // her paper
    await post(t, bob, "Followed"); // a paper she follows
    await t.postJson(`/api/papers/${OTHER}/comments`, { title: "From a bot", body: "x" }, bot);
    await t.settle();
    t.mail.length = 0;
    const bell = await inBell();
    await run(t);
    const mail = t.mail.length ? [...t.mail[0].text.matchAll(/“(.+)”\n/g)].map((m) => m[1]).sort() : [];
    assert.deepEqual(bell, mail, "the bell and the email say the same");
    return mail;
  };
  assert.deepEqual(await all(), ["Followed", "From a bot", "Mine", "On hers"]);
  await settings(t, ada, { types: ["you"] });
  assert.deepEqual(await all(), ["Mine"]);
  await settings(t, ada, { types: ["papers"] });
  assert.deepEqual(await all(), ["On hers"]);
  await settings(t, ada, { types: ["papers", "bots", "following"] });
  assert.deepEqual(await all(), ["Followed", "From a bot", "On hers"]);
  await settings(t, ada, { types: [] });
  assert.deepEqual(await all(), []);
  assert.doesNotMatch(await t.text("/account/notifications", ada), /name="type"[^>]* checked/);

  // Turned off after it was written: not emailed, now or when it is on again.
  await settings(t, ada, {});
  t.d1.run("UPDATE users SET email_sent_at = NULL");
  await post(t, bob, "Late", OTHER);
  await t.settle();
  await settings(t, ada, { types: ["you"] });
  assert.equal(await run(t), 0);
  await settings(t, ada, {});
  assert.equal(await run(t), 0);
});

test("an account with no address still chooses what to hear about", async () => {
  const { t, ada, bob } = await setup();
  const page = await t.text("/account/notifications", bob);
  assert.match(page, /What to notify me about[^]*name="type" value="you" checked/);
  assert.doesNotMatch(page, /name="on"|name="every"/);
  const b = new URLSearchParams([["action", "notifications"], ["type", "you"]]);
  assert.equal((await t.fetch("/account", { method: "POST", who: bob, body: b, headers: { "content-type": "application/x-www-form-urlencoded" } })).status, 303);
  const q = await post(t, bob, "Mine", OTHER);
  await t.form("/notifications/follow", { target: ID, on: "1" }, bob);
  await post(t, ada, "Followed");
  await t.form(`/${OTHER}/comments`, { body: "Answer", reply_to: String(q) }, ada);
  await t.settle();
  assert.deepEqual(t.d1.rows<{ kind: string }>("SELECT kind FROM notifications WHERE user_id = ?1", bob.id).map((r) => r.kind), ["reply_you"]);
});

test("only news is emailed: not what was posted before someone became an author", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "Before", OTHER);
  const at = new Date().toISOString();
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'orcid-work', ?3)", OTHER, ada.id, at);
  t.d1.run("INSERT INTO author_log (at, target, user_id, event, via) VALUES (?1, ?2, ?3, 'linked', 'orcid-work')", at, OTHER, ada.id);
  await t.form("/notifications/follow", { target: ID, on: "1" }, bob); // any change runs the writer
  await t.settle();
  assert.equal(t.d1.rows("SELECT 1 FROM notifications WHERE user_id = ?1 AND read_at IS NULL", ada.id).length, 1, "it is in the bell");
  assert.equal(await run(t), 0);
  await post(t, bob, "After", OTHER);
  assert.equal(await run(t), 1);
  assert.match(t.mail[0].text, /Bob posted a comment: “After”\nYour paper: Paper /);
  assert.doesNotMatch(t.mail[0].text, /Before/);
});

test("the bell knows an account with no address to email", async () => {
  const { t, ada, bob } = await setup();
  const state = async (who: Who) => (await (await t.get("/notifications/state", who)).json()) as { noEmail?: boolean };
  assert.equal((await state(bob)).noEmail, true);
  assert.equal("noEmail" in (await state(ada)), false);
});

test("read in the app: no email. A scan they asked for is emailed, with everything turned off too", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "Seen");
  await t.form("/notifications/read", { all: "1" }, ada);
  assert.equal(await run(t), 0);
  const bot = await t.bot("Future");
  await settings(t, ada, { types: [] });
  t.d1.run("INSERT INTO notifications (user_id, key, grp, kind, target, actor, data, at) VALUES (?1, 's', 's', 'scan', ?2, ?3, '{\"state\":\"done\"}', ?4)", ada.id, ID, bot.id, new Date().toISOString());
  assert.equal(await run(t), 1);
  assert.match(t.mail[0].subject, /^Future \S+ \(bot\) finished your scan: /);
});

test("off: with the email's link, or with the mail app's button", async () => {
  const { t, ada, bob } = await setup();
  await post(t, bob, "x");
  await run(t);
  const link = `/notifications/email?key=${keyOf(t, ada)}`;
  assert.match(await t.text(link), /Turn them off/);
  assert.equal(isOff(t, ada), false, "opening the link changes nothing");
  // No cookie, and no Origin of ours: a mail provider's server.
  const oneClick = await t.fetch(link, { method: "POST", body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }), headers: { origin: "https://mail.example" } });
  assert.equal(oneClick.status, 200);
  assert.equal(isOff(t, ada), true);
  assert.match(await (await t.form(link, { on: "1" })).text(), /Turn them off/);
  assert.equal(isOff(t, ada), false);
  assert.match(await (await t.form(link, { on: "0" })).text(), /Email notifications are off/);
  assert.equal((await t.get("/notifications/email?key=aaaaaaaaaaaaaaaaaaaaaaaa")).status, 404);
  assert.equal((await t.form("/notifications/email", { on: "0" }, bob)).status, 404);
  assert.equal((await t.get("/notifications/email", bob)).headers.get("location"), "/account/notifications");
});

test("the address: the first log-in method's, or the one they pick; without one, how to add it", async () => {
  const { t, ada, bob } = await setup({ GOOGLE_CLIENT_ID: "g", GITHUB_CLIENT_ID: "h" });
  t.d1.run("INSERT INTO identities (provider, provider_user_id, user_id, handle, url, name, avatar, created_at) VALUES ('github', '7', ?1, 'ada', '', 'Ada', '', '2999')", ada.id);
  t.d1.run("INSERT INTO identity_emails (provider, provider_user_id, email, updated_at) VALUES ('github', '7', 'ada@work.test', 'x')");
  assert.match(await t.text("/account/notifications", ada), /<select[^>]* name="to">\s*<option value="ada@example.test" selected>[^]*ada@work.test/, "two addresses: a choice");
  assert.equal((await settings(t, ada, { to: "someone@else.test" })).status, 400);
  await settings(t, ada, { every: "0" });
  await post(t, bob, "one");
  await run(t);
  await settings(t, ada, { every: "0", to: "ada@work.test" });
  await post(t, bob, "two");
  await run(t);
  t.d1.run("DELETE FROM identity_emails WHERE provider = 'github'");
  const one = await t.text("/account/notifications", ada);
  assert.match(one, /Email me my notifications<\/span><span class="acct-sub">ada@example.test</, "one address: it is just shown");
  assert.doesNotMatch(one, /<select[^>]* name="to"/);
  await post(t, bob, "three");
  await run(t);
  assert.deepEqual(t.mail.map((m) => m.to), ["ada@example.test", "ada@work.test", "ada@example.test"]);
  // Bob has no address: the settings, the notifications page and the bell's panel say how to get one.
  const google = (next: string) => new RegExp(`action="/auth/google"><input type="hidden" name="link" value="1"><input type="hidden" name="next" value="${next}"><button type="submit" class="[^"]*">(<svg[^]*?</svg>)?(Connect Google|<strong>Get notifications by email</strong> <span>Connect Google</span>)<`);
  const none = await t.text("/account/notifications", bob);
  assert.ok(none.includes("Connect Google to get email notifications") && none.includes("connect GitHub"));
  assert.match(none, google("/account/notifications"));
  assert.doesNotMatch(none, /How often/);
  assert.match(await t.text("/notifications", bob), google("/notifications"));
  assert.match(await t.text("/notifications/panel", bob), google("/account/notifications"));
  for (const path of ["/notifications", "/notifications/panel"]) assert.doesNotMatch(await t.text(path, ada), /nt-invite/, "not for someone with an address");
  t.d1.run("UPDATE identities SET provider = 'github' WHERE user_id = ?1", bob.id);
  assert.doesNotMatch(await t.text("/account/notifications", bob), /connect GitHub/, "GitHub is connected already: Google is the way");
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
  assert.equal(await run(t, 2 * DAY), 0);
  assert.equal(tries, 5, "one bad address doesn't stop the others");
  code = "";
  assert.equal(await run(t, 2 * DAY), 0, "and isn't tried again");
  assert.equal(sent.length, 5);
});

test("nobody: without a sender, deleted, suspended, or when it is old news", async () => {
  const off = await setup({ NOTIFY_FROM: undefined });
  await post(off.t, off.bob, "x");
  assert.equal(await run(off.t), 0);
  const { t, ada, bob } = await setup();
  await post(t, bob, "x");
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = ?1", ada.id);
  assert.equal(await run(t), 0);
  t.d1.run("UPDATE users SET suspended_at = NULL WHERE id = ?1", ada.id);
  assert.equal(await run(t, 9 * DAY), 0, "old news");
  assert.equal(await run(t), 0, "and off the list for good");
  const { deleteAccount, mergeAccounts } = await import("../src/auth");
  await settings(t, ada, { on: false });
  await mergeAccounts(t.env, bob.id, ada.id, "");
  assert.equal(isOff(t, bob), true, "off on either account stays off when they merge");
  await deleteAccount(t.env, bob.id);
  assert.equal(await run(t), 0);
});
