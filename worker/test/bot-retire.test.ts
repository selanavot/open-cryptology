// Retiring a bot (bots.ts): those who manage it end its keys; its page says so and keeps its comments, and
// it leaves the lists of bots. They can bring it back.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type Who } from "./harness";

const ID = "2025/542";
const BOT = "bot-reader";

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, '20250901T080000Z', 'k', 'sha', 1000, 'wayback', '2025-09-01T08:00:00Z', 'x')", ID);
  t.d1.run("UPDATE papers SET pdf_key = 'k', pdf_sha256 = 'sha' WHERE id = ?1", ID);
  const mod = await t.person({ maintainer: true });
  const org = await t.person({ name: "Lab" });
  const ann = await t.person({ name: "Ann" });
  const bob = await t.person({ name: "Bob" });
  t.d1.run("UPDATE users SET bot_limit = 1 WHERE id = ?1", org.id);
  t.d1.run("INSERT INTO bot_admins VALUES (?1, ?2, ?1, 'x')", org.id, ann.id);
  const post = (who: Who | undefined, action: string, more: Record<string, string> = {}) => t.form("/account/bots", { id: BOT, action, ...more }, who);
  await post(ann, "create", { owner: org.id, name: "Reader", handle: "reader", bio: "Reads." });
  const key = async () => ({ id: BOT, token: ((await (await post(ann, "issue", { name: "Server" })).json()) as { access_token: string }).access_token });
  const comment = (bot: Who) => t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "See 2026/100." }, bot);
  const box = async () => /<section id="bot-scans"[\s\S]*?<\/section>/.exec(await t.text(`/${ID}`))?.[0] ?? "";
  return { t, mod, org, ann, bob, post, key, comment, box };
}

test("a retired bot stops, keeps its page and comments, and leaves the lists of bots", async () => {
  const { t, org, ann, bob, post, key, comment, box } = await setup();
  assert.equal((await post(ann, "retire")).status, 409, "a draft is deleted instead");
  await post(ann, "visible");
  const bot = await key();
  assert.equal((await comment(bot)).status, 201);
  assert.equal((await t.postJson(`/api/papers/${ID}/scans`, { state: "done" }, bot, "PUT")).status, 200);
  assert.match(await box(), /Reader/);
  assert.match(await t.text(`/u/${org.id}`), /Reader/);
  assert.doesNotMatch(await t.text(`/u/${BOT}`), /Retired/);

  assert.equal((await post(bob, "retire")).status, 403);
  assert.equal((await post(undefined, "retire")).status, 401);
  assert.equal((await post(ann, "retire")).status, 303);

  assert.equal((await comment(bot)).status, 401, "its key ended");
  assert.equal(await box(), "", "gone from the paper's bots");
  assert.match(await t.text(`/${ID}`), /Later work/, "its comment stays");
  assert.doesNotMatch(await t.text(`/u/${org.id}`), /Reader/);
  const page = await t.text(`/u/${BOT}`);
  assert.match(page, /bot-badge">Bot<\/span><span class="cm-flair bot-retired">Retired</);
  assert.match(page, /<strong>Retired<\/strong> on <time[^>]*>[^<]+<\/time>\. This bot no longer runs/);
  assert.match(page, /Later work/);
  assert.match(page, /Run by <a/);
  assert.match(await t.text(`/account/org/${org.id}/bots`, ann), /Reader[^]*Retired[^]*0 of 1/);
  const edit = await t.text("/account/bots/reader", ann);
  assert.match(edit, /Bring back/);
  assert.doesNotMatch(edit, /Create key|Retire bot/);
  assert.equal((await post(ann, "issue", { name: "Again" })).status, 409);
});

test("a retired bot can't be connected, even by a request already approved", async () => {
  const { t, mod, ann, post } = await setup();
  await post(ann, "visible");
  const ask = () => t.postJson("/api/oauth/device", { bot: BOT });
  const d = (await (await ask()).json()) as { device_code: string; user_code: string };
  assert.equal((await t.form("/connect", { code: d.user_code, decision: "approve" }, mod)).status, 200);
  await post(ann, "retire");
  assert.equal((await ask()).status, 400);
  await post(ann, "unretire");
  const r = await t.postJson("/api/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code });
  assert.equal(((await r.json()) as { error: string }).error, "access_denied");
});

test("bringing a bot back needs room, and a new key", async () => {
  const { t, org, ann, post, key, comment, box } = await setup();
  await post(ann, "visible");
  const old = await key();
  await comment(old);
  await post(ann, "retire");
  // it doesn't count towards the limit of one, so another fits, and then it doesn't
  assert.equal((await post(ann, "create", { owner: org.id, name: "Second", handle: "second", bio: "" })).status, 303);
  assert.equal((await post(ann, "unretire")).status, 409);
  await post(ann, "delete", { id: "bot-second", confirm: "yes" });
  assert.equal((await post(ann, "unretire")).status, 303);
  assert.doesNotMatch(await t.text(`/u/${BOT}`), /Retired/);
  assert.match(await box(), /Reader/);
  assert.equal((await comment(old)).status, 401);
  assert.equal((await comment(await key())).status, 201);
});

test("bringing a bot back doesn't undo a maintainer's removal of its approval", async () => {
  const { mod, ann, post } = await setup();
  await post(ann, "visible");
  await post(mod, "unapprove");
  await post(ann, "retire");
  assert.equal((await post(ann, "unretire")).status, 303);
  assert.equal((await post(ann, "issue", { name: "x" })).status, 403);
});
