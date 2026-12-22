// A bot's own API key (bots.ts): the people who manage the bot create it on the bot's page, see it once,
// and it works until they replace or revoke it.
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
  t.d1.run("UPDATE users SET bot_limit = 2 WHERE id = ?1", org.id);
  t.d1.run("INSERT INTO bot_admins VALUES (?1, ?2, ?1, 'x')", org.id, ann.id);
  const post = (who: Who | undefined, action: string, more: Record<string, string> = {}) => t.form("/account/bots", { id: "bot-reader", action, ...more }, who);
  await post(ann, "create", { owner: org.id, name: "Reader", handle: "reader", bio: "" });
  const page = () => t.text("/account/bots/reader", ann);
  /** Create (or replace) the key as a browser does; the key, from the page. */
  const create = async (who: Who = ann) => {
    const r = await t.fetch("/account/bots", { method: "POST", who, headers: { accept: "text/html" }, body: new URLSearchParams({ id: "bot-reader", action: "issue" }) });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    return /<code id="bot-key">(oct_[\w-]+)<\/code>/.exec(await r.text())![1];
  };
  const comment = (token: string) => t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "See 2026/100." }, { id: "bot-reader", token });
  return { t, mod, org, ann, bob, post, page, create, comment };
}

test("an organization's person creates a bot's key; it lasts, and is shown once", async () => {
  const { t, ann, bob, post, page, create, comment } = await setup();
  assert.equal((await post(ann, "issue")).status, 409, "not for a draft");
  assert.doesNotMatch(await page(), /Create key/);
  await post(ann, "visible");
  assert.match(await page(), /Create key/);
  assert.equal((await post(bob, "issue")).status, 403);
  assert.equal((await post(undefined, "issue")).status, 401);

  const key = await create();
  assert.equal((await comment(key)).status, 201);
  const me = (await (await t.get("/api/me", { id: "bot-reader", token: key })).json()) as { can: string[]; expires_at: string | null; user: { profile_url: string } };
  assert.equal(me.expires_at, null);
  assert.ok(me.user.profile_url.endsWith("/u/bot-reader"));
  assert.ok(!me.can.includes("post manuscripts"));
  const after = await page();
  assert.match(after, /Replace key[^]*Revoke key/);
  assert.ok(!after.includes(key));
  assert.equal(t.d1.rows("SELECT 1 FROM api_tokens WHERE hash = ?1 OR id = ?1", key).length, 0, "only its hash is kept");
});

test("replacing or revoking a key ends it at once", async () => {
  const { t, org, ann, post, page, create, comment } = await setup();
  await post(ann, "visible");
  const a = await create();
  const b = await create(org);
  assert.equal((await comment(a)).status, 401);
  assert.equal((await comment(b)).status, 201);
  assert.match(await t.text(`/account/org/${org.id}/bots`, ann), /Reader[^]*Connected/);
  assert.equal((await post(ann, "revoke")).status, 303);
  assert.equal((await comment(b)).status, 401);
  assert.match(await page(), /Create key/);
  assert.match(await t.text(`/account/org/${org.id}/bots`, ann), /Not connected/);
});

test("a maintainer who removes approval ends the key, and only they can bring access back", async () => {
  const { mod, ann, post, page, create, comment } = await setup();
  await post(ann, "visible");
  const key = await create();
  assert.equal((await post(mod, "unapprove")).status, 303);
  assert.equal((await comment(key)).status, 401);
  assert.equal((await post(ann, "issue")).status, 403);
  assert.match(await page(), /turned off this bot’s access/);
  await post(mod, "approve");
  assert.equal((await comment(await create())).status, 201);
});
