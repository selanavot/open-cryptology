// The alarms about what stops running outside the site (staleness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker, type TestWorker } from "./harness";
import { checkHarvestStaleness, checkTools } from "../src/staleness";
import worker from "../src/index";

const HOUR = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const meta = (t: TestWorker, key: string) => t.d1.rows<{ value: string }>(`SELECT value FROM meta WHERE key = '${key}'`)[0]?.value;
async function visit(t: TestWorker, ua: string, path = "/") {
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waiting.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  await worker.fetch(new Request(ORIGIN + path, { headers: { "user-agent": ua } }) as never, t.env, ctx);
  await Promise.all(waiting);
}

test("a check that stops is emailed about once a week, and not before it was due", async () => {
  const t = await testWorker();
  const now = Date.now();
  assert.deepEqual(await checkTools(t.env, now), []); // never seen: starts counting
  assert.deepEqual(await checkTools(t.env, now + 11 * HOUR), []);
  assert.deepEqual(await checkTools(t.env, now + 13 * HOUR), ["site_check_seen"]);
  assert.deepEqual(await checkTools(t.env, now + 17 * HOUR), ["site_check_seen"]);
  assert.equal(t.mail.length, 1);
  assert.match(t.mail[0]!.subject, /hourly site check has stopped/);
  assert.match(t.mail[0]!.text, /last ran 13 hours ago/);
  assert.deepEqual(await checkTools(t.env, now + 51 * HOUR), ["site_check_seen", "health_check_seen"]);
  assert.equal(t.mail.length, 2);
  assert.match(t.mail[1]!.subject, /agent that watches the site has stopped/);
  await checkTools(t.env, now + 190 * HOUR);
  assert.equal(t.mail.length, 3);
});

test("our checks are seen when they open the homepage; the browsers they drive and visitors are not", async () => {
  const t = await testWorker();
  await visit(t, "Mozilla/5.0 Chrome/143.0 open-cryptology-browser-check/1.0");
  await visit(t, "open-cryptology-site-check/1.0", "/privacy");
  await visit(t, "Mozilla/5.0 Chrome/143.0");
  assert.equal(meta(t, "site_check_seen"), undefined);
  await visit(t, "open-cryptology-site-check/1.0");
  assert.ok(meta(t, "site_check_seen"));
  assert.equal(meta(t, "health_check_seen"), undefined);
  t.d1.run("INSERT INTO meta (key, value) VALUES ('health_check_seen', ?1)", iso(Date.now() - 60 * HOUR));
  await visit(t, "open-cryptology-health/1.0");
  assert.deepEqual(await checkTools(t.env), []);
});

test("a stale harvest is emailed about once a day, and again after a failed send", async () => {
  const t = await testWorker();
  const now = Date.now();
  t.d1.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('harvest_last_ok', ?1)", iso(now));
  assert.equal((await checkHarvestStaleness(t.env, now + 25 * HOUR)).stale, false);
  const send = t.env.MAILER!.send;
  t.env.MAILER!.send = async () => { throw new Error("down"); };
  await assert.rejects(checkHarvestStaleness(t.env, now + 27 * HOUR));
  t.env.MAILER!.send = send;
  assert.deepEqual(await checkHarvestStaleness(t.env, now + 27 * HOUR), { stale: true, alerted: true });
  assert.deepEqual(await checkHarvestStaleness(t.env, now + 31 * HOUR), { stale: true, alerted: false });
  assert.deepEqual(await checkHarvestStaleness(t.env, now + 52 * HOUR), { stale: true, alerted: true });
  assert.match(t.mail[0]!.text, /27 hours ago/);
});
