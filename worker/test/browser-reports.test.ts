// What visitors' browsers report as broken, and the errors logged about it (browserreports.ts).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker, type TestWorker } from "./harness";
import { raiseBrowserReports, pruneBrowserReports, readReport } from "../src/browserreports";
import worker from "../src/index";

const csp = (o: Record<string, string>) => ({
  "csp-report": { "document-uri": `${ORIGIN}/2026/1229?x=1`, "effective-directive": "form-action", "blocked-uri": `${ORIGIN}/auth/github`, ...o },
});
const crash = { message: "TypeError: x is null", file: `${ORIGIN}/static/app.js?v=1`, line: 7, page: "/2026/1229" };
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) Version/27.3 Mobile/15E148 Safari/604.1";

const post = (t: TestWorker, body: unknown, ip = "192.0.2.1", ua = IPHONE) =>
  worker.fetch(
    new Request(`${ORIGIN}/api/browser-report`, { method: "POST", headers: { "cf-connecting-ip": ip, "user-agent": ua }, body: typeof body === "string" ? body : JSON.stringify(body) }) as never,
    t.env,
    { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
  );
const rows = (t: TestWorker) => t.d1.rows<{ problem: string; page: string }>("SELECT problem, page FROM browser_reports ORDER BY problem");

/** Runs the five-minute job; what it logged as errors, which is how the agent hears of it. */
async function raised(c: TestContext, t: TestWorker, now = Date.now()): Promise<string[]> {
  const error = c.mock.method(console, "error", () => {});
  const log = c.mock.method(console, "log", () => {});
  const n = await raiseBrowserReports(t.env, now);
  const said = error.mock.calls.map((x) => String(x.arguments[0]));
  assert.equal(said.length, n);
  assert.deepEqual(log.mock.calls.map((x) => `browser report: ${(x.arguments[1] as { problem: string }).problem}`), said);
  error.mock.restore();
  log.mock.restore();
  assert.equal(t.mail.length, 0); // the agent decides whether the maintainer hears of it
  return said;
}

test("the policy blocking our own address is raised after one visitor, then not again for a week", async (c) => {
  const t = await testWorker();
  assert.equal((await post(t, csp({}))).status, 204);
  assert.deepEqual(rows(t), [{ problem: "blocked form-action /auth/github", page: "/2026/1229" }]);
  const now = Date.now();
  assert.deepEqual(await raised(c, t, now), ["browser report: blocked form-action /auth/github"]);

  await post(t, csp({}), "192.0.2.2");
  assert.deepEqual(await raised(c, t, now + 2 * 3600_000), []);
  // Still there a week later (someone reports it again): said again.
  t.d1.run("UPDATE browser_reports SET at = ?1", new Date(now + 8 * 86400_000 - 1000).toISOString());
  assert.equal((await raised(c, t, now + 8 * 86400_000)).length, 1);
});

test("a crash in our script waits for three visitors", async (c) => {
  const t = await testWorker();
  await post(t, crash, "192.0.2.1");
  await post(t, crash, "192.0.2.1"); // the same visitor again
  await post(t, crash, "192.0.2.2");
  assert.deepEqual(await raised(c, t), []);
  await post(t, { ...crash, message: "Uncaught TypeError: Cannot read properties of null" }, "192.0.2.3"); // another browser's words
  assert.deepEqual(await raised(c, t), ["browser report: script /static/app.js:7"]);
});

test("raised at most once an hour", async (c) => {
  const t = await testWorker();
  const now = Date.now();
  await post(t, csp({}));
  assert.equal((await raised(c, t, now)).length, 1);
  await post(t, csp({ "blocked-uri": `${ORIGIN}/auth/google` }));
  assert.equal((await raised(c, t, now + 60_000)).length, 0);
  assert.equal((await raised(c, t, now + 3601_000)).length, 1);
});

test("only what can be ours is kept", async () => {
  const r = (o: Record<string, string>) => readReport(csp(o), ORIGIN)?.problem;
  assert.equal(r({ "blocked-uri": `${ORIGIN}/2026/1229/upload?token=s` }), "blocked form-action /N/N/upload");
  assert.equal(r({ "effective-directive": "script-src-elem", "blocked-uri": "https://cdnjs.cloudflare.com/x.js" }), "blocked script-src-elem cdnjs.cloudflare.com");
  assert.equal(r({ "effective-directive": "img-src", "blocked-uri": "https://lh3.googleusercontent.com/a" }), "blocked img-src lh3.googleusercontent.com");
  // Extensions and translators: inline code, their own files, hosts we never use.
  for (const b of ["inline", "eval", "data", "chrome-extension", "chrome-extension://abc/x.js", "https://fonts.gstatic.com/f.woff2", ""]) assert.equal(r({ "blocked-uri": b }), undefined, b);
  assert.equal(r({ "source-file": "moz-extension://abc/content.js" }), undefined);
  assert.equal(r({ "source-file": "safari-web-extension" }), undefined);
  assert.equal(r({ "effective-directive": "base-uri", "blocked-uri": `${ORIGIN}/2025/1435/text` }), undefined);
  assert.equal(r({ "effective-directive": "", "violated-directive": "base-uri 'none'", "blocked-uri": `${ORIGIN}/2025/1435/text` }), undefined);
  assert.equal(r({ "effective-directive": "font-src", "blocked-uri": `${ORIGIN}/2026/res/Soleil.woff2` }), undefined);
  assert.equal(r({ "document-uri": "https://proxy.example/2026/1229" }), undefined);

  const js = (o: object) => readReport({ ...crash, ...o }, ORIGIN);
  assert.ok(js({}));
  assert.equal(js({ file: "https://cdnjs.cloudflare.com/x.js" }), null);
  assert.equal(js({ file: `${ORIGIN}/2026/1229` }), null); // injected into the page
  assert.equal(js({ message: "TypeError: Failed to fetch" }), null);
  assert.equal(js({ page: "/search?q=private" })!.page, "/search");
  for (const x of [null, 1, "x", [], {}, { "csp-report": null }, { "csp-report": "x" }]) assert.equal(readReport(x, ORIGIN), null);
});

test("crawlers, junk and oversized bodies leave nothing", async () => {
  const t = await testWorker();
  assert.equal((await post(t, csp({}), "192.0.2.1", "Mozilla/5.0 (compatible; examplebot/1.0)")).status, 204);
  assert.equal((await post(t, csp({}), "192.0.2.1", `${IPHONE} open-cryptology-browser-check/1.0`)).status, 204); // our own check
  assert.equal((await post(t, "not json")).status, 400);
  assert.equal((await post(t, "x".repeat(20_000))).status, 413);
  assert.equal((await t.get("/api/browser-report")).status, 405);
  assert.equal(rows(t).length, 0);
});

test("reports go after 30 days", async () => {
  const t = await testWorker();
  await post(t, csp({}));
  assert.equal(await pruneBrowserReports(t.env), 0);
  assert.equal(await pruneBrowserReports(t.env, Date.now() + 31 * 86400_000), 1);
});

test("pages name the report address in their policy and load the error reporter before app.js", async () => {
  const t = await testWorker();
  const res = await t.get("/privacy");
  assert.match(res.headers.get("content-security-policy")!, /report-uri \/api\/browser-report(;|$)/);
  assert.match(await res.text(), /static\/errors\.js[^]*static\/app\.js/);
});
