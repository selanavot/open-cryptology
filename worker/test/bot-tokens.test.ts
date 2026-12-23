// Approved bots and workflow-bound keys (bots.ts, oidc.ts): a maintainer approves a bot (higher
// daily limit) and binds it to a GitHub Actions workflow; the workflow's OIDC token, checked
// against GitHub's JWKS (stubbed here, with a locally made RSA key), buys a 1-hour key.
// Run: npm --prefix worker test
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker, type TestWorker, type Who } from "./harness";
import { ageJwksCache, GITHUB_ISSUER, GITHUB_JWKS, parseWorkflowRef, resetJwksCache } from "../src/oidc";

const ID = "2025/542";
const REPO = "Artemis-Works/later-work";
const WF = ".github/workflows/run.yml";
const REPO_ID = "123456";

// ---- a fake GitHub: RSA keys, a JWKS endpoint, signed tokens

type Key = { kid: string; priv: CryptoKey; jwk: JsonWebKey };
async function rsaKey(kid: string): Promise<Key> {
  const k = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return { kid, priv: k.privateKey, jwk: { ...(await crypto.subtle.exportKey("jwk", k.publicKey)), kid } as JsonWebKey };
}
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
async function sign(key: Key, claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const head = `${enc({ alg: "RS256", typ: "JWT", kid: key.kid, ...header })}.${enc(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.priv, new TextEncoder().encode(head));
  return `${head}.${Buffer.from(sig).toString("base64url")}`;
}
const now = () => Math.floor(Date.now() / 1000);
const claims = (o: Record<string, unknown> = {}) => ({
  iss: GITHUB_ISSUER, aud: ORIGIN, iat: now() - 5, nbf: now() - 5, exp: now() + 300,
  repository: REPO, repository_id: REPO_ID, ref: "refs/heads/main",
  job_workflow_ref: `${REPO}/${WF}@refs/heads/main`, ...o,
});

let published: Key[] = [];
let jwksFetches = 0;
const realFetch = globalThis.fetch;
function fakeGithub(keys: Key[]) {
  published = keys;
  resetJwksCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u !== GITHUB_JWKS) throw new Error(`unexpected fetch ${u}`);
    jwksFetches++;
    return Response.json({ keys: published.map((k) => k.jwk) });
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---- the site

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const mod = await t.person({ maintainer: true });
  const bot = await t.bot("Later Work");
  const key = await rsaKey("k1");
  fakeGithub([key]);
  return { t, mod, bot, key };
}
const act = (t: TestWorker, mod: Who, bot: Who, action: string, extra: Record<string, string> = {}) => t.form("/account/bots", { id: bot.id, action, ...extra }, mod);
const bind = (t: TestWorker, mod: Who, bot: Who, extra: Record<string, string> = {}) =>
  act(t, mod, bot, "bind", { repository: REPO, workflow: WF, ref: "refs/heads/main", ...extra });
const exchange = (t: TestWorker, jwt: string) => t.fetch("/api/bots/token", { method: "POST", headers: { authorization: `Bearer ${jwt}` } });
const comment = (t: TestWorker, who: Who) => t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "2026/100 extends Theorem 2." }, who);

test("parseWorkflowRef", () => {
  assert.deepEqual(parseWorkflowRef("o/r/.github/workflows/a.yml@refs/heads/main"), { repository: "o/r", workflow: ".github/workflows/a.yml", ref: "refs/heads/main" });
  assert.equal(parseWorkflowRef("o/.github/workflows/a.yml"), null);
});

test("only maintainers approve; approval raises the daily limit and isn't shown publicly", async () => {
  const { t, mod, bot } = await setup();
  const someone = await t.person();
  assert.equal((await act(t, someone, bot, "approve")).status, 403);
  const day = new Date().toISOString();
  for (let i = 0; i < 200; i++) t.d1.run("INSERT INTO comments (target, user_id, body, created_at, title) VALUES (?1, ?2, 'x', ?3, 't')", ID, bot.id, day);
  assert.equal((await comment(t, bot)).status, 429, "200 a day for an ordinary account");
  assert.equal((await act(t, mod, bot, "approve")).status, 303);
  assert.equal((await comment(t, bot)).status, 201, "more for an approved bot");
  assert.match(await t.text(`/account/bots/${bot.id.slice(4)}`, mod), /Remove approval/);
  assert.doesNotMatch(await t.text(`/u/${bot.id}`), /pprove/);
  assert.equal((await act(t, mod, bot, "unapprove")).status, 303);
  assert.equal((await comment(t, bot)).status, 401, "removing approval ends its keys");
});

test("a bot's website is set on /account/bots and shown on its profile", async () => {
  const { t, mod, bot } = await setup();
  const edit = (website: string) => act(t, mod, bot, "edit", { name: "Later Work", bio: "A bot.", website });
  assert.equal((await edit("not a site")).status, 400);
  assert.equal((await edit("later-work.example.org/reports")).status, 303);
  assert.equal(t.d1.db.prepare("SELECT website FROM users WHERE id = ?").get(bot.id)?.website, "https://later-work.example.org/reports");
  assert.match(await t.text(`/u/${bot.id}`), /href="https:\/\/later-work\.example\.org\/reports"[^>]*>.*later-work\.example\.org\/reports/s);
  assert.match(await t.text(`/account/bots/${bot.id.slice(4)}`, mod), /value="https:\/\/later-work\.example\.org\/reports"/);
  assert.equal((await edit("")).status, 303);
  assert.doesNotMatch(await t.text(`/u/${bot.id}`), /later-work\.example\.org/);
});

test("a bound workflow's OIDC token buys a 1-hour key that posts comments", async () => {
  const { t, mod, bot, key } = await setup();
  assert.equal((await bind(t, mod, bot)).status, 409, "approve first");
  await act(t, mod, bot, "approve");
  assert.equal((await bind(t, mod, bot)).status, 303);
  assert.match(await t.text(`/account/bots/${bot.id.slice(4)}`, mod), /artemis-works\/later-work/);
  const r = await exchange(t, await sign(key, claims()));
  assert.equal(r.status, 200, await r.clone().text());
  const j = (await r.json()) as { access_token: string; expires_at: string; scope: string; profile_url: string };
  assert.equal(j.scope, "comments");
  assert.equal(j.profile_url, `${ORIGIN}/u/${bot.id}`);
  const left = Date.parse(j.expires_at) - Date.now();
  assert.ok(left > 59 * 60_000 && left <= 3600_000, "one hour");
  const k: Who = { id: bot.id, token: j.access_token };
  assert.equal((await comment(t, k)).status, 201);
  // a second run gets its own key; the first keeps working
  const j2 = (await (await exchange(t, await sign(key, claims()))).json()) as { access_token: string };
  assert.equal((await comment(t, { id: bot.id, token: j2.access_token })).status, 201);
  assert.equal((await comment(t, k)).status, 201);
  assert.equal(t.d1.rows<{ repository_id: string }>("SELECT repository_id FROM bot_workflows")[0].repository_id, REPO_ID, "pinned");
  // unbinding cuts off both keys and the exchange
  await act(t, mod, bot, "unbind");
  assert.equal((await comment(t, k)).status, 401);
  assert.equal((await exchange(t, await sign(key, claims()))).status, 403);
});

test("tokens that aren't right are refused", async () => {
  const { t, mod, bot, key } = await setup();
  await act(t, mod, bot, "approve");
  await bind(t, mod, bot);
  const other = await rsaKey("k1"); // same kid, another key: a forged signature
  const cases: [string, Promise<string>, number][] = [
    ["no token", Promise.resolve(""), 401],
    ["garbage", Promise.resolve("a.b.c"), 401],
    ["forged", sign(other, claims()), 401],
    ["alg none", sign(key, claims(), { alg: "none" }), 401],
    ["issuer", sign(key, claims({ iss: "https://example.test" })), 401],
    ["audience", sign(key, claims({ aud: "https://elsewhere.test" })), 401],
    ["expired", sign(key, claims({ exp: now() - 120 })), 401],
    ["not yet", sign(key, claims({ nbf: now() + 600 })), 401],
    ["other workflow", sign(key, claims({ job_workflow_ref: `${REPO}/.github/workflows/other.yml@refs/heads/main` })), 403],
    ["other ref", sign(key, claims({ job_workflow_ref: `${REPO}/${WF}@refs/pull/1/merge` })), 403],
    ["other repository", sign(key, claims({ repository: "someone/else", job_workflow_ref: `someone/else/${WF}@refs/heads/main` })), 403],
    ["reusable workflow elsewhere", sign(key, claims({ job_workflow_ref: `someone/else/${WF}@refs/heads/main` })), 403],
    ["no repository id", sign(key, claims({ repository_id: undefined })), 403],
  ];
  for (const [name, jwt, status] of cases) {
    const tok = await jwt;
    const r = tok ? await exchange(t, tok) : await t.fetch("/api/bots/token", { method: "POST" });
    assert.equal(r.status, status, name);
  }
  assert.equal((await exchange(t, await sign(key, claims()))).status, 200, "and the right one works");
  // the repository's id is pinned: a re-created repository of the same name gets nothing
  assert.equal((await exchange(t, await sign(key, claims({ repository_id: "999" })))).status, 403);
  // GET isn't allowed
  assert.equal((await t.get("/api/bots/token")).status, 405);
});

test("a ref-less binding takes any ref; repository names match case-insensitively", async () => {
  const { t, mod, bot, key } = await setup();
  await act(t, mod, bot, "approve");
  assert.equal((await bind(t, mod, bot, { ref: "", repository: "https://github.com/artemis-works/LATER-WORK" })).status, 303);
  assert.equal((await exchange(t, await sign(key, claims({ job_workflow_ref: `${REPO}/${WF}@refs/heads/dev` })))).status, 200);
  // one bot per workflow
  const bot2 = await t.bot("Another");
  await act(t, mod, bot2, "approve");
  assert.equal((await bind(t, mod, bot2)).status, 409);
  assert.equal((await bind(t, mod, bot2, { workflow: "other.yml" })).status, 400);
});

test("GitHub rotates its keys: an unknown key id fetches the JWKS again", async () => {
  const { t, mod, bot, key } = await setup();
  await act(t, mod, bot, "approve");
  await bind(t, mod, bot);
  assert.equal((await exchange(t, await sign(key, claims()))).status, 200);
  const before = jwksFetches;
  assert.equal((await exchange(t, await sign(key, claims()))).status, 200);
  assert.equal(jwksFetches, before, "cached");
  const k2 = await rsaKey("k2");
  published = [key, k2];
  assert.equal((await exchange(t, await sign(k2, claims()))).status, 401, "not again within a minute");
  assert.equal(jwksFetches, before);
  ageJwksCache(61_000);
  assert.equal((await exchange(t, await sign(k2, claims()))).status, 200);
  assert.equal(jwksFetches, before + 1);
});

test("Unbind ends the workflow's keys, not the bot's own; a suspended bot gets no key", async () => {
  const { t, mod, bot, key } = await setup();
  await act(t, mod, bot, "approve");
  await bind(t, mod, bot);
  const j = (await (await exchange(t, await sign(key, claims()))).json()) as { access_token: string };
  const own = (await (await act(t, mod, bot, "issue", { name: "own" })).json()) as { access_token: string };
  await act(t, mod, bot, "revoke");
  assert.equal((await comment(t, { id: bot.id, token: own.access_token })).status, 401);
  assert.equal((await comment(t, { id: bot.id, token: j.access_token })).status, 201, "Revoke is for its own keys");
  const own2 = (await (await act(t, mod, bot, "issue", { name: "own 2" })).json()) as { access_token: string };
  await act(t, mod, bot, "unbind");
  assert.equal((await comment(t, { id: bot.id, token: j.access_token })).status, 401);
  assert.equal((await comment(t, { id: bot.id, token: own2.access_token })).status, 201);
  await bind(t, mod, bot);
  t.d1.run("UPDATE users SET suspended_at = '2026-01-01' WHERE id = ?1", bot.id);
  assert.equal((await exchange(t, await sign(key, claims()))).status, 403);
});
