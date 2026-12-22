// A bot's own API keys (bots.ts): the people who manage the bot name and create them on the bot's page,
// see each once, and it works until they revoke it.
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
  /** Create a key as a browser does; the key, from the page. */
  const create = async (name = "Server", who: Who = ann) => {
    const r = await t.fetch("/account/bots", { method: "POST", who, headers: { accept: "text/html" }, body: new URLSearchParams({ id: "bot-reader", action: "issue", name }) });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    return /<code id="bot-key">(oct_[\w-]+)<\/code>/.exec(await r.text())![1];
  };
  const comment = (token: string) => t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "See 2026/100." }, { id: "bot-reader", token });
  return { t, mod, org, ann, bob, post, page, create, comment };
}

test("an organization's person creates a bot's key by name; it lasts, and is shown once", async () => {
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
  assert.match(after, /Server<[^]*Revoke now/);
  assert.ok(!after.includes(key));
  assert.equal(t.d1.rows("SELECT 1 FROM api_tokens WHERE hash = ?1 OR id = ?1", key).length, 0, "only its hash is kept");
});

test("a bot has several keys, each revoked on its own", async () => {
  const { t, org, ann, post, page, create, comment } = await setup();
  await post(ann, "visible");
  const a = await create("Old  server");
  const b = await create("New server", org);
  assert.equal((await comment(a)).status, 201);
  assert.equal((await comment(b)).status, 201);
  assert.match(await page(), /New server<[^]*Old server</);
  assert.match(await t.text(`/account/org/${org.id}/bots`, ann), /Reader[^]*Connected/);
  const old = t.d1.rows<{ id: string }>("SELECT id FROM api_tokens WHERE name = 'Old server'")[0].id;
  assert.equal((await post(ann, "revoke", { key: old })).status, 303);
  assert.equal((await comment(a)).status, 401);
  assert.equal((await comment(b)).status, 201);
  assert.doesNotMatch(await page(), /Old server/);

  // another bot's key isn't theirs to revoke through this one
  const other = await t.bot("Other");
  t.d1.run("UPDATE api_tokens SET name = 'Theirs' WHERE user_id = ?1", other.id);
  const theirs = t.d1.rows<{ id: string }>("SELECT id FROM api_tokens WHERE user_id = ?1", other.id)[0].id;
  await post(ann, "revoke", { key: theirs });
  assert.equal(t.d1.rows("SELECT 1 FROM api_tokens WHERE id = ?1 AND revoked_at IS NULL", theirs).length, 1);

  assert.equal((await post(ann, "issue", { name: " " })).status, 400);
  assert.equal((await post(ann, "issue", { name: "x".repeat(61) })).status, 400);
  for (let i = 0; i < 49; i++) await create(`Key ${i}`);
  assert.equal((await post(ann, "issue", { name: "One more" })).status, 409, "fifty at most");
  await post(ann, "revoke", { key: t.d1.rows<{ id: string }>("SELECT id FROM api_tokens WHERE name = 'Key 0'")[0].id });
  await create("One more");
  await post(ann, "revoke");
  assert.equal((await comment(b)).status, 401);
  assert.match(await t.text(`/account/org/${org.id}/bots`, ann), /Not connected/);
});

test("a maintainer who removes approval ends the key, and only they can bring access back", async () => {
  const { mod, ann, post, page, create, comment } = await setup();
  await post(ann, "visible");
  const key = await create();
  assert.equal((await post(mod, "unapprove")).status, 303);
  assert.equal((await comment(key)).status, 401);
  assert.equal((await post(ann, "issue", { name: "x" })).status, 403);
  assert.match(await page(), /turned off this bot’s access/);
  await post(mod, "approve");
  assert.equal((await comment(await create())).status, 201);
});
