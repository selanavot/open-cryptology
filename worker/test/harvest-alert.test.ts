// Harvest alarms (staleness.ts): one email per failed run while the harvest is fresh; the
// staleness email once it is not.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { checkHarvestStaleness } from "../src/staleness";

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

async function withMeta(meta: Record<string, string>) {
  const t = await testWorker();
  for (const [k, v] of Object.entries(meta)) t.d1.run("INSERT INTO meta (key, value) VALUES (?1, ?2)", k, v);
  return t;
}

test("a failed run while fresh sends one email, once", async () => {
  const failed = { at: hoursAgo(1), status: "error: ePrint OAI blocked or unexpected response", runner: "github-actions" };
  const t = await withMeta({ harvest_last_ok: hoursAgo(9), harvest_last_run: JSON.stringify(failed) });
  const r = await checkHarvestStaleness(t.env);
  assert.equal(r.stale, false);
  assert.equal(r.alerted, true);
  assert.equal(t.mail.length, 1);
  assert.match(t.mail[0].subject, /harvest failed/);
  assert.match(t.mail[0].text, /ePrint OAI blocked/);
  await checkHarvestStaleness(t.env);
  assert.equal(t.mail.length, 1);

  // The next run fails too: another email.
  t.d1.run("UPDATE meta SET value = ?1 WHERE key = 'harvest_last_run'", JSON.stringify({ ...failed, at: hoursAgo(0) }));
  await checkHarvestStaleness(t.env);
  assert.equal(t.mail.length, 2);
});

test("a successful last run sends nothing", async () => {
  const t = await withMeta({
    harvest_last_ok: hoursAgo(1),
    harvest_last_run: JSON.stringify({ from: hoursAgo(700), status: "ok", pages: 1 }),
  });
  const r = await checkHarvestStaleness(t.env);
  assert.equal(r.alerted, undefined);
  assert.equal(t.mail.length, 0);
});

test("once stale, only the staleness email goes out", async () => {
  const t = await withMeta({
    harvest_last_ok: hoursAgo(30),
    harvest_last_run: JSON.stringify({ at: hoursAgo(1), status: "error: blocked" }),
  });
  const r = await checkHarvestStaleness(t.env);
  assert.equal(r.stale, true);
  assert.equal(t.mail.length, 1);
  assert.match(t.mail[0].subject, /stale/);
});
