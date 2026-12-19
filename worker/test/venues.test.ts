// Conference coverage (venues.ts): a bot's profile says how much of each conference it scanned.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";

async function setup() {
  const t = await testWorker();
  const bot = await t.bot("Future Work");
  t.d1.run("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1", bot.id, new Date().toISOString());
  for (const id of ["2025/101", "2025/102", "2025/103"]) t.paper(id, ["Ada"]);
  const list = (venue: string, doi: string, id: string | null) =>
    t.d1.run("INSERT INTO venue_papers (venue, doi, title, authors, paper_id) VALUES (?1, ?2, ?2, '[\"Ada\"]', ?3)", venue, doi, id);
  list("crypto-2025", "a", "2025/101");
  list("crypto-2025", "b", "2025/102");
  list("crypto-2025", "c", "2025/103");
  list("crypto-2025", "d", null);
  list("tcc-2023", "e", "2025/101");
  return { t, bot };
}
const scan = (t: TestWorker, botId: string, id: string) =>
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, updated_at) VALUES (?1, ?2, '20250101T000000Z', 'done', '2026-01-01T00:00:00Z')", botId, id);

test("the profile's card: a percentage of all of a conference's papers, most scanned first", async () => {
  const { t, bot } = await setup();
  scan(t, bot.id, "2025/102");
  const body = await t.text(`/u/${bot.id}`);
  assert.match(body, /Conferences scanned/);
  assert.match(body, /title="1 of 4 scanned, 1 not on ePrint"><span>CRYPTO 2025<\/span>[\s\S]*?<span class="venue-pct">25%<\/span>/);
  assert.ok(body.indexOf("TCC 2023") > body.indexOf("CRYPTO 2025"), "0% comes after 25%");
});

test("a conference's page lists all its papers: unscanned, scanned, not on ePrint", async () => {
  const { t, bot } = await setup();
  scan(t, bot.id, "2025/101");
  const body = await t.text(`/u/${bot.id}/venues/crypto-2025`);
  assert.match(body, /scanned <strong>1 of 4<\/strong> papers \(25%\)\. 1 not found on ePrint\./);
  assert.match(body, /href="\/2025\/102#bot-scans">not scanned/);
  assert.ok(body.indexOf('href="/2025/103"') < body.indexOf('href="/2025/101"'));
  assert.ok(body.indexOf('href="https://doi.org/d"') > body.indexOf('href="/2025/101"'));
  assert.match(body, /class="venue-missing"[\s\S]*not on ePrint/);
  assert.equal((await t.get(`/u/${bot.id}/venues/crypto-2019`)).status, 404);
  assert.equal((await t.get(`/u/bot-nobody/venues/crypto-2025`)).status, 404);
});

test("a paper's page says where it was published", async () => {
  const { t } = await setup();
  const body = await t.text("/2025/101");
  assert.match(body, /<p class="paper-published">Published at <a href="https:\/\/doi\.org\/e"[^>]*>TCC 2023<\/a>, <a href="https:\/\/doi\.org\/a"[^>]*>CRYPTO 2025<\/a><\/p>/);
  t.paper("2025/109", ["Ada"]);
  assert.doesNotMatch(await t.text("/2025/109"), /paper-published/);
});
