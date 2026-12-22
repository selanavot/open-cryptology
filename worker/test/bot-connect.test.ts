// A server running an approved bot (agentapi.ts, bot grants): it asks to connect as the bot, a
// maintainer approves on /connect, and it trades the refresh token it collects for 1-hour keys
// until a maintainer disconnects it on /account/bots.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const mod = await t.person({ maintainer: true });
  const bot = await t.bot("Future Work");
  return { t, mod, bot };
}
const act = (t: TestWorker, mod: Who, bot: Who, action: string) => t.form("/account/bots", { id: bot.id, action }, mod);
type Grant = { access_token: string; refresh_token?: string; expires_at: string; scope: string; user: { profile_url: string } };

async function ask(t: TestWorker, bot: string) {
  const r = await t.postJson("/api/oauth/device", { bot });
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()) as { device_code: string; user_code: string; verification_uri_complete: string };
}
const collect = (t: TestWorker, device_code: string) => t.postJson("/api/oauth/token", { grant_type: DEVICE, device_code });
const refresh = (t: TestWorker, refresh_token: string) => t.postJson("/api/oauth/token", { grant_type: "refresh_token", refresh_token });
const comment = (t: TestWorker, who: Who) => t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "2026/100 extends Theorem 2." }, who);
const approve = (t: TestWorker, mod: Who, code: string, decision = "approve") => t.form("/connect", { code, decision }, mod);

async function connect(t: TestWorker, mod: Who, bot: Who): Promise<Grant> {
  const d = await ask(t, bot.id);
  assert.equal((await approve(t, mod, d.user_code)).status, 200);
  const r = await collect(t, d.device_code);
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()) as Grant;
}

test("a maintainer connects a server as an approved bot; its refresh token buys 1-hour keys", async () => {
  const { t, mod, bot } = await setup();
  const d = await ask(t, bot.id);
  assert.match(d.verification_uri_complete, /\/connect\?code=/);
  // not approved yet
  assert.equal((await t.get(`/connect?code=${d.user_code}`, mod)).status, 409);
  await act(t, mod, bot, "approve");
  // only a maintainer
  const someone = await t.person();
  assert.equal((await t.get(`/connect?code=${d.user_code}`, someone)).status, 403);
  assert.equal((await approve(t, someone, d.user_code)).status, 403);
  const page = await t.text(`/connect?code=${d.user_code}`, mod);
  assert.match(page, /Connect a server\?/);
  assert.match(page, /Future Work/);
  assert.equal(((await (await collect(t, d.device_code)).json()) as { error: string }).error, "authorization_pending");
  assert.equal((await approve(t, mod, d.user_code)).status, 200);
  const g = (await (await collect(t, d.device_code)).json()) as Grant;
  assert.match(g.refresh_token ?? "", /^ocr_/);
  assert.equal(g.scope, "comments");
  assert.ok(g.user.profile_url.endsWith(`/u/${bot.id}`));
  const left = Date.parse(g.expires_at) - Date.now();
  assert.ok(left > 59 * 60_000 && left <= 3600_000, "one hour");
  const c = await comment(t, { id: bot.id, token: g.access_token });
  assert.equal(c.status, 201);
  assert.equal(((await c.json()) as { author: { profile_url: string } }).author.profile_url, g.user.profile_url, "posts as the bot");
  // a refresh: a new key, no new refresh token; both keys work
  const r = await refresh(t, g.refresh_token!);
  assert.equal(r.status, 200);
  const k2 = (await r.json()) as Grant;
  assert.equal(k2.refresh_token, undefined);
  assert.equal((await comment(t, { id: bot.id, token: k2.access_token })).status, 201);
  assert.equal(t.d1.rows<{ approved_by: string }>("SELECT approved_by FROM bot_grants")[0].approved_by, mod.id);
  // the bot page shows it; Disconnect ends the grant and its keys
  assert.match(await t.text(`/account/bots/${bot.id.slice(4)}`, mod), /Disconnect server/);
  assert.equal((await act(t, mod, bot, "disconnect")).status, 303);
  assert.equal(((await (await refresh(t, g.refresh_token!)).json()) as { error: string }).error, "invalid_grant");
  assert.equal((await comment(t, { id: bot.id, token: k2.access_token })).status, 401);
  assert.doesNotMatch(await t.text(`/account/bots/${bot.id.slice(4)}`, mod), /Disconnect server/);
});

test("a new connection replaces the bot's earlier one", async () => {
  const { t, mod, bot } = await setup();
  await act(t, mod, bot, "approve");
  const a = await connect(t, mod, bot);
  const b = await connect(t, mod, bot);
  assert.equal((await refresh(t, a.refresh_token!)).status, 400);
  assert.equal((await comment(t, { id: bot.id, token: a.access_token })).status, 401);
  assert.equal((await refresh(t, b.refresh_token!)).status, 200);
});

test("collecting again within 15 minutes replaces the grant; the old one stops working", async () => {
  const { t, mod, bot } = await setup();
  await act(t, mod, bot, "approve");
  const d = await ask(t, bot.id);
  await approve(t, mod, d.user_code);
  const a = (await (await collect(t, d.device_code)).json()) as Grant;
  const b = (await (await collect(t, d.device_code)).json()) as Grant;
  assert.notEqual(a.refresh_token, b.refresh_token);
  assert.equal((await refresh(t, a.refresh_token!)).status, 400);
  assert.equal((await refresh(t, b.refresh_token!)).status, 200);
  // a disconnected grant can't be collected again
  await act(t, mod, bot, "disconnect");
  assert.equal(((await (await collect(t, d.device_code)).json()) as { error: string }).error, "access_denied");
});

test("the bot's own key and Unbind leave the server alone; Disconnect, Remove approval and suspension cut it off", async () => {
  const { t, mod, bot } = await setup();
  await act(t, mod, bot, "approve");
  let g = await connect(t, mod, bot);
  assert.equal((await t.form("/account/bots", { id: bot.id, action: "issue", name: "own" }, mod)).status, 200);
  await act(t, mod, bot, "unbind");
  assert.equal((await comment(t, { id: bot.id, token: g.access_token })).status, 201);
  assert.equal((await act(t, mod, bot, "revoke")).status, 303);
  assert.equal((await comment(t, { id: bot.id, token: g.access_token })).status, 201, "only its own key");
  assert.equal((await act(t, mod, bot, "disconnect")).status, 303);
  assert.equal((await refresh(t, g.refresh_token!)).status, 400);
  assert.equal((await comment(t, { id: bot.id, token: g.access_token })).status, 401);
  g = await connect(t, mod, bot);
  await act(t, mod, bot, "unapprove");
  assert.equal((await refresh(t, g.refresh_token!)).status, 400);
  await act(t, mod, bot, "approve");
  g = await connect(t, mod, bot);
  t.d1.run("UPDATE users SET suspended_at = ?2 WHERE id = ?1", bot.id, new Date().toISOString());
  assert.equal((await refresh(t, g.refresh_token!)).status, 400);
});

test("bot connect requests are checked; personal agents connect as before", async () => {
  const { t, mod } = await setup();
  assert.equal((await t.postJson("/api/oauth/device", { bot: "bot-nobody" })).status, 400);
  const person = await t.person();
  assert.equal((await t.postJson("/api/oauth/device", { bot: person.id })).status, 400, "not a bot");
  assert.equal(((await (await refresh(t, "oct_nope")).json()) as { error: string }).error, "invalid_request");
  assert.equal(((await (await refresh(t, "ocr_nope")).json()) as { error: string }).error, "invalid_grant");
  const r = await t.postJson("/api/oauth/device", {});
  const d = (await r.json()) as { device_code: string; user_code: string };
  assert.match(await t.text(`/connect?code=${d.user_code}`, mod), /Connect an agent\?/);
  await approve(t, mod, d.user_code);
  const g = (await (await collect(t, d.device_code)).json()) as Grant & { scope: string };
  assert.equal(g.refresh_token, undefined);
  assert.equal(g.scope, "manuscripts comments");
});
