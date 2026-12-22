// Organizations: an account a maintainer marks as one owns bots and adds people, by one-use link, who
// manage them (bots.ts, moderation.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteAccount, mergeAccounts } from "../src/auth";
import { ORIGIN, testWorker, type Who } from "./harness";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9]);

async function setup(limit = "2") {
  const t = await testWorker();
  const mod = await t.person({ maintainer: true });
  const org = await t.person({ name: "Lab" });
  const other = await t.person({ name: "Rival" });
  const ann = await t.person({ name: "Ann" });
  const bob = await t.person({ name: "Bob" });
  const mark = (who: Who, target: Who, fields: Record<string, string> = { action: "organization", limit }) =>
    t.form("/review/act", { kind: "user", target: target.id, back: `/review/users/${target.id}`, ...fields }, who);
  await mark(mod, org);
  await mark(mod, other);
  const post = (who: Who | undefined, fields: Record<string, string>) => t.form("/account/bots", fields, who);
  const invite = async (who: Who, o = org) => {
    const r = await post(who, { action: "invite", org: o.id });
    return new RegExp(`${ORIGIN}(/account/bots/join\\?token=([\\w-]+))`).exec(await r.text())?.slice(1) as [string, string] | undefined;
  };
  const add = async (who: Who) => post(who, { action: "join", token: (await invite(org))![1] });
  const people = (o = org) => t.d1.rows<{ u: string }>("SELECT user_id AS u FROM bot_admins WHERE bot_id = ?1", o.id).map((r) => r.u);
  return { t, mod, org, other, ann, bob, mark, post, invite, add, people };
}

test("only a maintainer makes an organization, which then sees Settings > Bots", async () => {
  const { t, mod, org, ann, mark } = await setup();
  assert.match(await t.text("/account", org), /href="\/account\/bots"/);
  assert.doesNotMatch(await t.text("/account", ann), /href="\/account\/bots"/);
  assert.equal((await t.get("/account/bots", ann)).headers.get("location"), "/account");
  await mark(ann, ann);
  await mark(mod, ann, { action: "organization", limit: "0" });
  await mark(mod, ann, { action: "organization", limit: "x" });
  assert.equal(t.d1.rows<{ n: number }>("SELECT count(*) AS n FROM users WHERE bot_limit IS NOT NULL")[0].n, 2);
  assert.match(await t.text(`/review/users/${org.id}`, mod), /<strong>organization<\/strong>/);
  assert.equal(t.d1.rows("SELECT 1 FROM mod_log WHERE action = 'organization' AND target = ?1", org.id).length, 1);
});

test("an invite link adds one person, once", async () => {
  const { t, org, ann, bob, post, invite, people } = await setup();
  const [path, token] = (await invite(org))!;
  assert.equal(t.d1.rows("SELECT 1 FROM bot_invites WHERE hash = ?1", token).length, 0, "only its hash is kept");
  const out = await t.get(path);
  assert.equal(out.headers.get("location"), `/account?next=${encodeURIComponent(path)}`, "log in, then come back");
  assert.match(await t.text(path, ann), /Join Lab[^]*as Ann/);
  assert.deepEqual(people(), [], "opening the link adds nobody");
  assert.equal((await post(undefined, { action: "join", token })).status, 401);
  assert.equal((await post(ann, { action: "join", token })).headers.get("location"), "/account/bots?saved=joined");
  assert.deepEqual(people(), [ann.id]);
  assert.equal((await post(bob, { action: "join", token })).status, 410);
  assert.equal((await t.get(path, bob)).status, 410);
  assert.equal((await post(bob, { action: "join", token: "nonsense" })).status, 410);

  const old = (await invite(org))![1];
  t.d1.run("UPDATE bot_invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE used_at IS NULL");
  assert.equal((await post(bob, { action: "join", token: old })).status, 410, "too old");
  const cancelled = (await invite(org))![1];
  await post(org, { action: "uninvite", org: org.id });
  assert.equal((await post(bob, { action: "join", token: cancelled })).status, 410);
  await post(org, { action: "join", token: (await invite(org))![1] });
  assert.deepEqual(people(), [ann.id], "an organization doesn't join itself");
});

test("people manage the organization's bots, and nobody else's", async () => {
  const { t, mod, org, other, ann, bob, post, add } = await setup();
  await add(ann);
  assert.equal((await post(ann, { action: "create", owner: org.id, handle: "lab-one", name: "Lab One" })).status, 303);
  assert.equal((await post(other, { action: "create", owner: other.id, handle: "rival", name: "Rival One" })).status, 303);
  assert.equal((await post(ann, { action: "create", owner: other.id, handle: "x", name: "X" })).status, 400);
  assert.equal((await post(ann, { action: "create", handle: "x", name: "X" })).status, 400, "a bot needs an owner");
  t.d1.run("UPDATE users SET bot_avatar = ?1 WHERE id IN ('bot-lab-one', 'bot-rival')", JPEG);

  for (const who of [ann, org, mod]) {
    for (const path of ["/account/bots/lab-one", "/account/bots/lab-one/preview", "/u/bot-lab-one/avatar.jpg"]) assert.equal((await t.get(path, who)).status, 200, path);
    assert.equal((await post(who, { action: "edit", id: "bot-lab-one", name: "Lab One", bio: "", website: "" })).status, 303);
  }
  for (const path of ["/account/bots/rival", "/account/bots/rival/preview", "/u/bot-rival/avatar.jpg"]) assert.equal((await t.get(path, ann)).status, 404, path);
  for (const action of ["edit", "visible", "delete"]) assert.equal((await post(ann, { action, id: "bot-rival", name: "Mine", confirm: "yes" })).status, 404, action);
  assert.equal((await t.get("/u/bot-lab-one/avatar.jpg", bob)).status, 404);
  const list = await t.text("/account/bots", ann);
  assert.match(list, /Lab One/);
  assert.doesNotMatch(list, /Rival/);
  assert.match(await t.text("/account/bots", mod), /Lab One[^]*Rival One/);

  // keys and approval stay with the maintainers
  assert.equal((await post(ann, { action: "visible", id: "bot-lab-one" })).status, 303);
  assert.doesNotMatch(await t.text("/account/bots/lab-one", ann), /Issue key/);
  for (const action of ["issue", "revoke", "approve", "unapprove", "bind", "unbind", "disconnect"]) assert.equal((await post(ann, { action, id: "bot-lab-one" })).status, 403, action);
});

test("only the organization and maintainers add and remove people; anyone can leave", async () => {
  const { t, mod, org, other, ann, bob, post, add, invite, people } = await setup();
  await add(ann);
  await add(bob);
  assert.equal((await post(ann, { action: "invite", org: org.id })).status, 403);
  assert.equal((await post(ann, { action: "uninvite", org: org.id })).status, 403);
  assert.equal((await post(ann, { action: "remove", org: org.id, user: bob.id })).status, 403);
  assert.equal((await post(other, { action: "remove", org: org.id, user: bob.id })).status, 404);
  const seen = await t.text("/account/bots", ann);
  assert.match(seen, /Leave/);
  assert.doesNotMatch(seen, />Remove<|Invite someone/);
  assert.doesNotMatch(await t.text(`/u/${org.id}`), /Ann|Bob/, "not public");
  assert.equal((await post(ann, { action: "remove", org: org.id, user: ann.id })).status, 303);
  assert.equal((await t.get("/account/bots", ann)).headers.get("location"), "/account");
  assert.equal((await post(org, { action: "remove", org: org.id, user: bob.id })).status, 303);
  assert.deepEqual(people(), []);
  assert.ok(await invite(mod), "a maintainer invites for it");
});

test("at most ten people, counting unused links", async () => {
  const { t, org, ann, post, invite } = await setup();
  const last = (await invite(org))!;
  for (let i = 0; i < 9; i++) t.d1.run("INSERT INTO bot_admins VALUES (?1, ?2, 'x', 'x')", org.id, `person${i}`);
  assert.equal((await post(org, { action: "invite", org: org.id })).status, 409);
  t.d1.run("INSERT INTO bot_admins VALUES (?1, 'person9', 'x', 'x')", org.id);
  assert.equal((await post(ann, { action: "join", token: last[1] })).status, 409);
  t.d1.run("DELETE FROM bot_admins WHERE user_id = 'person9'");
  assert.equal((await post(ann, { action: "join", token: last[1] })).status, 303, "a refused try doesn't use the link up");
});

test("suspending, unmarking, merging and deleting", async () => {
  const { t, mod, org, ann, bob, mark, post, add, invite, people } = await setup();
  await add(ann);
  await post(org, { action: "create", owner: org.id, handle: "lab-one", name: "Lab One" });
  const token = (await invite(org))![1];
  const sees = async (who: Who) => (await t.get("/account/bots/lab-one", who)).status === 200;

  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = ?1", bob.id);
  assert.notEqual((await post(bob, { action: "join", token })).status, 303);
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = ?1", org.id);
  assert.equal(await sees(ann), false, "a suspended organization's people");
  t.d1.run("UPDATE users SET suspended_at = NULL");
  assert.equal(await sees(ann), true);

  // Ann's account goes into Bob's, then the organization's into a new one
  await mergeAccounts(t.env, bob.id, ann.id, "o1");
  assert.deepEqual(people(), [bob.id]);
  const neu = await t.person({ name: "New Lab" });
  await mergeAccounts(t.env, neu.id, org.id, "o2");
  assert.deepEqual(people(neu), [bob.id]);
  assert.equal(await sees(bob), true);
  assert.equal(await sees(neu), true);

  assert.match((await mark(mod, neu, { action: "not_organization" })).headers.get("location") ?? "", /nothing/, "asks to confirm");
  await mark(mod, neu, { action: "not_organization", confirm: "yes" });
  assert.equal(await sees(bob), false);
  assert.equal(await sees(neu), false);
  assert.equal(await sees(mod), true, "the bot stays");
  assert.equal(t.d1.rows("SELECT 1 FROM bot_invites").length, 0);

  await mark(mod, neu);
  t.d1.run("INSERT INTO bot_admins VALUES (?1, ?2, 'x', 'x')", neu.id, bob.id);
  await deleteAccount(t.env, bob.id);
  assert.deepEqual(people(neu), []);
});
