// Maintainers by email (auth.ts, maintainer_emails): a maintainer adds an address on
// /account/maintainer, and whoever signs in with it verified is a maintainer until it is removed.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, MAINTAINER_ID, type Who } from "./harness";

const dev = () => testWorker({ AUTH_DEV_LOGIN: "1", AUTH_ORIGIN: "http://localhost:8788" });
type T = Awaited<ReturnType<typeof dev>>;

async function signIn(t: T, path: string): Promise<Who> {
  const r = await t.get(path);
  assert.equal(r.status, 303, await r.clone().text());
  const c = r.headers.getSetCookie().find((x) => x.startsWith("__Host-oc_session="))!;
  return { id: "", cookie: c.split(";")[0] };
}

const role = async (t: T, who: Who) => (JSON.parse(await t.text("/api/me", who)) as { user: { role: string } }).user.role;
const location = (r: Response) => r.headers.get("location");

test("a maintainer adds an address; its owner is a maintainer from their next request until removed", async () => {
  const t = await dev();
  const mod = await t.person({ name: "Mod", maintainer: true });
  const graeme = await signIn(t, "/auth/dev-google?sub=9&email=Graeme%40Artemis.test&name=Graeme");
  assert.equal(await role(t, graeme), "member");

  // Someone with no account yet, and someone signed in already.
  assert.equal(location(await t.form("/account/maintainer", { action: "maintainer-add", email: " Peter@Artemis.test " }, mod)), "/account/maintainer?saved=maintainer-added");
  assert.equal(location(await t.form("/account/maintainer", { action: "maintainer-add", email: "graeme@artemis.test" }, mod)), "/account/maintainer?saved=maintainer-added");
  assert.equal(await role(t, graeme), "maintainer");

  const page = await t.text("/account/maintainer", mod);
  assert.match(page, /peter@artemis\.test/);
  assert.match(page, /No account yet/);
  assert.match(page, />Graeme<\/a>/);
  assert.match(page, />Mod<\/a>/, "the config's maintainers are listed too");

  // Peter signs up later with that address (any verified sign-in counts, here GitHub).
  const peter = await signIn(t, "/auth/dev-login?login=peter&ghid=77&email=peter%40artemis.test");
  assert.equal(await role(t, peter), "maintainer");
  assert.equal((await t.get("/account/maintainer", peter)).status, 200);

  await t.form("/account/maintainer", { action: "maintainer-remove", email: "graeme@artemis.test" }, mod);
  assert.equal(await role(t, graeme), "member");
  assert.equal(location(await t.get("/account/maintainer", graeme)), "/account");
});

test("only maintainers can add or remove, and only real addresses", async () => {
  const t = await dev();
  const mod = await t.person({ name: "Mod", maintainer: true });
  const someone = await signIn(t, "/auth/dev-google?sub=5&email=x%40lab.test&name=X");
  assert.equal((await t.form("/account/maintainer", { action: "maintainer-add", email: "x@lab.test" }, someone)).status, 403);
  assert.equal(await role(t, someone), "member");
  assert.equal((await t.form("/account/maintainer", { action: "maintainer-add", email: "not an address" }, mod)).status, 400);
  assert.deepEqual(t.d1.db.prepare("SELECT email FROM maintainer_emails").all(), []);
  assert.equal(MAINTAINER_ID, mod.id);
});
