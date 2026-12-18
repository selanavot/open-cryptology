// Reading public ORCID records with the site's own token (auth.ts, orcidRead): asked for once, kept,
// renewed when ORCID no longer takes it; without one, anonymous. ORCID is faked (fetch is replaced).
// Run: npm --prefix worker test
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { orcidRead } from "../src/auth";
import { testWorker } from "./harness";

const ADA = "0000-0002-1825-0097";
const realFetch = globalThis.fetch;
const realError = console.error;
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

/** ORCID: gives tokens "t1", "t2", … (or none), and takes only the last; anonymous reads are over quota. */
function fakeOrcid(o: { noTokens?: boolean } = {}) {
  const f = { given: 0, reads: [] as (string | null)[], asked: "", errors: [] as string[], missing: false, revoked: false };
  console.error = (...a: unknown[]) => void f.errors.push(a.join(" "));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    if (u === "https://orcid.org/oauth/token") {
      f.asked = String(init?.body);
      if (o.noTokens) return new Response("no", { status: 500 });
      f.revoked = false;
      return Response.json({ access_token: `t${++f.given}`, token_type: "bearer", expires_in: 631138518, scope: "/read-public" });
    }
    assert.equal(u, `https://pub.orcid.org/v3.0/${ADA}/person`);
    const auth = new Headers(init?.headers).get("authorization");
    f.reads.push(auth);
    if (!auth) return new Response("Too Many Requests", { status: 429 });
    if (f.revoked || auth !== `Bearer t${f.given}`) return new Response("{}", { status: 401 });
    return f.missing ? new Response("{}", { status: 404 }) : Response.json({ ok: 1 });
  }) as typeof fetch;
  return f;
}
const client = { ORCID_CLIENT_ID: "APP-TEST", ORCID_CLIENT_SECRET: "hush" };

test("one token, asked for once and kept, reads every record", async () => {
  const t = await testWorker(client);
  const f = fakeOrcid();
  for (let i = 0; i < 3; i++) assert.deepEqual(await orcidRead(t.env, ADA, "person"), { ok: 1 });
  assert.equal(f.given, 1);
  assert.deepEqual(f.reads, ["Bearer t1", "Bearer t1", "Bearer t1"]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.asked)), { client_id: "APP-TEST", client_secret: "hush", grant_type: "client_credentials", scope: "/read-public" });
  assert.deepEqual(f.errors, []);
});

test("a token ORCID no longer takes is replaced", async () => {
  const t = await testWorker(client);
  const f = fakeOrcid();
  await orcidRead(t.env, ADA, "person");
  f.revoked = true;
  assert.deepEqual(await orcidRead(t.env, ADA, "person"), { ok: 1 });
  assert.deepEqual(await orcidRead(t.env, ADA, "person"), { ok: 1 });
  assert.deepEqual(f.reads, ["Bearer t1", "Bearer t1", "Bearer t2", "Bearer t2"]);
});

test("without a token it reads as anyone; a refusal is logged, without the iD or the secret, and is no record", async () => {
  const none = await testWorker();
  const f = fakeOrcid();
  assert.equal(await orcidRead(none.env, ADA, "person"), null);
  assert.equal(f.given, 0, "no client: no token asked for");
  const t = await testWorker(client);
  const g = fakeOrcid({ noTokens: true });
  assert.equal(await orcidRead(t.env, ADA, "person"), null);
  assert.deepEqual(g.reads, [null]);
  assert.deepEqual([...f.errors, ...g.errors], ["ORCID refused a read person 429", "ORCID gave no read token 500", "ORCID refused a read person 429"]);
});

test("a record ORCID doesn't have is not an error", async () => {
  const t = await testWorker(client);
  const f = fakeOrcid();
  f.missing = true;
  assert.equal(await orcidRead(t.env, ADA, "person"), null);
  assert.deepEqual(f.errors, []);
});
