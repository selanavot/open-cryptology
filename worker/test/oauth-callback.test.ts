// OAuth callbacks a browser sends more than once (auth.ts, resumeSignIn): the response to the
// first is lost or dropped, the provider's code is spent, and the copy must still sign the person
// in, without letting anyone who has only the callback URL in. ORCID is faked (fetch is replaced).
// Run: npm --prefix worker test
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";

const ADA = "0000-0002-1825-0097";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** ORCID's token endpoint: each code works once, after `delayMs`; its public API knows nothing. */
function fakeOrcid(delayMs = 0) {
  const spent = new Set<string>();
  let exchanges = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u === "https://orcid.org/oauth/token") {
      const asked = new URLSearchParams(String(init?.body));
      if (asked.get("grant_type") === "client_credentials") return Response.json({ access_token: "read" });
      exchanges++;
      const code = asked.get("code")!;
      if (spent.has(code)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      spent.add(code);
      await new Promise((r) => setTimeout(r, delayMs));
      return Response.json({ orcid: ADA, name: "Ada Lovelace" });
    }
    if (u.startsWith("https://pub.orcid.org/")) return new Response("{}", { status: 404 });
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
  return { exchanges: () => exchanges };
}

/** Start an ORCID sign-in; returns the callback ORCID would send the browser to, and its cookie. */
async function startOrcid(t: TestWorker, next = "/2026/1779/authors/claim") {
  const r = await t.form("/auth/orcid", { next });
  assert.equal(r.status, 303);
  const state = new URL(r.headers.get("location")!).searchParams.get("state")!;
  const oauth = r.headers.getSetCookie().find((c) => c.startsWith("__Host-oc_oauth="))!.split(";")[0];
  return { callback: `/auth/orcid/callback?code=Ab12Cd&state=${state}`, oauth };
}

const sessionOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith("__Host-oc_session="))?.split(";")[0];
const setup = () => testWorker({ ORCID_CLIENT_ID: "APP-TEST", ORCID_CLIENT_SECRET: "secret" });

test("a callback sent again after its response was lost signs the person in", async () => {
  const orcid = fakeOrcid();
  const t = await setup();
  const { callback, oauth } = await startOrcid(t);

  const first = await t.get(callback, undefined, { cookie: oauth });
  assert.equal(first.status, 303);
  assert.equal(first.headers.get("location"), "/2026/1779/authors/claim");
  const session = sessionOf(first)!;
  await t.settle();

  // The browser never saw `first`: it sends the same callback, with the same OAuth cookie, twice.
  for (let i = 0; i < 2; i++) {
    const again = await t.get(callback, undefined, { cookie: oauth });
    assert.equal(again.status, 303, await again.clone().text());
    assert.equal(again.headers.get("location"), "/2026/1779/authors/claim");
    assert.equal(sessionOf(again), session);
    assert.ok(again.headers.getSetCookie().some((c) => c.startsWith("oc_login=")));
  }
  assert.equal(orcid.exchanges(), 1); // the copies don't ask ORCID again
  assert.equal(t.d1.rows("SELECT * FROM sessions").length, 1);
  const me = await t.get("/api/me", { id: "", cookie: session });
  assert.equal(me.status, 200);

  // Once the OAuth cookie is gone, a signed-in browser is sent on rather than shown an error.
  const late = await t.get(callback, { id: "", cookie: session });
  assert.equal(late.status, 303);
  assert.equal(late.headers.get("location"), "/account");
});

test("a copy that arrives while the first is still running gets the same session", async () => {
  fakeOrcid(300);
  const t = await setup();
  const { callback, oauth } = await startOrcid(t);
  const [a, b] = await Promise.all([
    t.get(callback, undefined, { cookie: oauth }),
    new Promise((r) => setTimeout(r, 50)).then(() => t.get(callback, undefined, { cookie: oauth })),
  ]);
  assert.equal(a.status, 303);
  assert.equal(b.status, 303, await b.clone().text());
  assert.equal(sessionOf(a), sessionOf(b));
  await t.settle();
});

test("the callback URL alone doesn't sign anyone in", async () => {
  fakeOrcid();
  const t = await setup();
  const { callback, oauth } = await startOrcid(t);
  assert.equal((await t.get(callback, undefined, { cookie: oauth })).status, 303);
  await t.settle();

  // Someone with the URL but not the browser's cookie: none at all, or one made up for the state.
  const none = await t.get(callback);
  assert.equal(none.status, 400);
  assert.equal(sessionOf(none), undefined);
  const state = new URL(`http://x${callback}`).searchParams.get("state")!;
  const forged = Buffer.from(JSON.stringify({ s: state, v: "x".repeat(43), k: "y".repeat(43), n: "/", m: "login" })).toString("base64url");
  const r = await t.get(callback, undefined, { cookie: `__Host-oc_oauth=${forged}` });
  assert.equal(r.status, 502);
  assert.equal(sessionOf(r), undefined);
  assert.equal(t.d1.rows("SELECT * FROM sessions").length, 1);
});

test("a sign-in may take a while at the provider, and a failed one goes back to where it started", async () => {
  fakeOrcid();
  const t = await setup();
  const r = await t.form("/auth/orcid", { next: "/2026/1779/authors/claim" });
  const set = r.headers.getSetCookie().find((c) => c.startsWith("__Host-oc_oauth="))!;
  assert.match(set, /Max-Age=86400/);
  const oauth = set.split(";")[0];

  // A callback that doesn't match this browser's sign-in (an older one, say): back to the claim.
  const stale = await t.get("/auth/orcid/callback?code=Ab12Cd&state=old", undefined, { cookie: oauth });
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /href="\/2026\/1779\/authors\/claim"/);

  // No cookie at all (another browser): back to the homepage.
  const none = await t.get("/auth/orcid/callback?code=Ab12Cd&state=old");
  assert.equal(none.status, 400);
  assert.match(await none.text(), /href="\/"/);
});

test("the page's form-action lets every log-in button through to its provider", async () => {
  // The buttons POST to us and we redirect. Chrome and Safari check form-action on that redirect
  // too: a provider missing from it makes its button do nothing, with only 303s in our logs.
  const t = await testWorker({
    GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "s",
    GOOGLE_CLIENT_ID: "goog", GOOGLE_CLIENT_SECRET: "s",
    ORCID_CLIENT_ID: "APP-TEST", ORCID_CLIENT_SECRET: "s",
  });
  const page = await t.get("/account");
  const allowed = /(?:^|;)\s*form-action ([^;]*)/.exec(page.headers.get("content-security-policy")!)![1]!.split(/\s+/);
  const actions = [...new Set([...(await page.text()).matchAll(/action="(\/auth\/(?:github|google|orcid))"/g)].map((m) => m[1]!))];
  assert.equal(actions.length, 3);
  for (const a of actions) {
    const r = await t.form(a, { next: "/" });
    assert.equal(r.status, 303);
    const to = new URL(r.headers.get("location")!).origin;
    assert.ok(allowed.includes(to), `${a} redirects to ${to}, which form-action doesn't allow`);
  }
});
