// Reads (reads.ts): people's and AI assistants' reads in one number, counted per day by the cron
// (bulk downloads left out), shown as a wave on paper pages and /popular, and in the paper JSON.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { clearRankCache, countReads, DAY_MS, daysBetween, hourOf, niceMax, readsChart, shortDay, windows, windowsEnd } from "../src/reads";
import { paperRead } from "../src/popular";

test("windows end at the top of the hour, never before SINCE; scales", () => {
  assert.deepEqual(daysBetween("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  const now = Date.parse("2027-01-10T12:34:00Z");
  const end = Date.parse("2027-01-10T12:00:00Z");
  assert.equal(windowsEnd(now), end);
  assert.deepEqual(windows(3, now), [end - 2 * DAY_MS, end - DAY_MS, end]);
  // Nov 27 00:00 to Jan 10 12:00 holds 44 whole windows
  const all = windows(90, now);
  assert.equal(all.length, 44);
  assert.equal(new Date(all[0]).toISOString(), "2026-11-28T12:00:00.000Z");
  assert.deepEqual([0, 1, 3, 10, 11, 129, 257, 775].map(niceMax), [1, 1, 3, 10, 15, 150, 300, 800]);
});

test("the chart labels its scale and days, and each window's count is in its tooltip", () => {
  const ends = [Date.parse("2026-12-03T17:00:00Z"), Date.parse("2026-12-04T17:00:00Z")];
  const svg = readsChart({ ends, counts: [100, 129], first: 0, total: 229, ai: 200 }, { width: 260, height: 78, axes: true, label: "x" }).value;
  assert.match(svg, />150<\/text>/);
  assert.match(svg, />0<\/text>/);
  assert.match(svg, />Dec 3<\/text>.*>Dec 4<\/text>/);
  assert.match(svg, /<title>24 h to Dec 4, 17:00 UTC: 129 reads<\/title>/);
  // a window ending at midnight is the day before's
  const midnight = readsChart({ ends: [Date.parse("2026-12-05T00:00:00Z")], counts: [1], first: 0, total: 1, ai: 1 }, { width: 260, height: 78, axes: true, label: "x" }).value;
  assert.match(midnight, />Dec 4<\/text>/);
  const spark = readsChart({ ends: [ends[0]], counts: [1], first: 0, total: 1, ai: 1 }, { width: 96, height: 24, label: "x" }).value;
  assert.doesNotMatch(spark, /<text/);
  // a small chart has its own scale: a quiet paper's busiest day reaches the top too
  const quiet = readsChart({ ends, counts: [10, 21], first: 0, total: 31, ai: 31 }, { width: 96, height: 24, label: "x" }).value;
  assert.match(quiet, /<circle cx="94\.0" cy="2\.0"/);
  assert.match(spark, /<title>24 h to Dec 3, 17:00 UTC: 1 read<\/title>/);
});

test("a faked assistant doesn't count: ChatGPT must be verified, others must be off hosting networks", () => {
  const line = (o: Record<string, unknown>) => ({ method: "GET", status: 200, path: "/2025/100.pdf", ip: "203.0.113.9", client: "agent", ...o });
  assert.ok(paperRead(line({ agent: "chatgpt", botCategory: "AI Assistant", asOrg: "Microsoft Limited" })));
  assert.equal(paperRead(line({ agent: "chatgpt", botCategory: "", asOrg: "Comcast" })), null);
  assert.ok(paperRead(line({ agent: "claude", botCategory: "", asOrg: "Comcast" })));
  assert.ok(paperRead(line({ agent: "claude", botCategory: "", asOrg: "Anthropic, PBC" })));
  assert.equal(paperRead(line({ agent: "claude", botCategory: "", asOrg: "Alibaba Cloud LLC" })), null);
  assert.equal(paperRead(line({ agent: "meta", botCategory: "AI Crawler", asOrg: "Meta Platforms" })), null);
});

const add = (t: Awaited<ReturnType<typeof testWorker>>, paper: string, at: string, n: number, client = "chatgpt", reader = client) => {
  for (let i = 0; i < n; i++) t.d1.run("INSERT INTO read_events (paper_id, reader, at, client) VALUES (?1, ?2, ?3, ?4)", paper, `${reader}-${i}`, `${at}:00.000Z`, client);
};

test("the cron counts reads by hour, people and AI, leaves bulk downloads out, and redoes today and yesterday", async () => {
  const t = await testWorker();
  const now = Date.parse("2026-12-20T05:30:00Z");
  add(t, "2025/100", "2026-12-10T08:15", 3);
  add(t, "2025/100", "2026-12-10T08:15", 1, "claude");
  add(t, "2025/100", "2026-12-10T08:40", 5, "person");
  add(t, "2025/100", "2026-12-19T23:10", 2);
  add(t, "2025/100", "2026-12-20T04:05", 7);
  // a sandbox address downloading 25 papers on the 19th is left out; ChatGPT's busy shared address
  // and a person reading as many are not
  for (let i = 1; i <= 25; i++) {
    t.d1.run("INSERT INTO read_events (paper_id, reader, at, client) VALUES (?1, 'bulk', '2026-12-19T10:00:00.000Z', 'openai-sandbox'), (?1, 'pool', '2026-12-19T10:00:00.000Z', 'chatgpt'), (?1, 'reader', '2026-12-19T10:00:00.000Z', 'person')", `2025/${200 + i}`);
  }
  assert.deepEqual(await countReads(t.env, now), ["2026-12-10", "2026-12-19", "2026-12-20"]);
  const rows = (ids = "'2025/100', '2025/201'") => t.d1.rows<{ paper_id: string; hour: string; people: number; ai: number }>(`SELECT paper_id, hour, people, ai FROM paper_hourly_reads WHERE paper_id IN (${ids}) ORDER BY paper_id, hour`).map((r) => `${r.paper_id} ${r.hour} ${r.people} ${r.ai}`);
  assert.deepEqual(rows(), ["2025/100 2026-12-10T08 5 4", "2025/100 2026-12-19T23 0 2", "2025/100 2026-12-20T04 0 7", "2025/201 2026-12-19T10 1 1"]);
  // a late read of yesterday is picked up on the next run; days already counted stay as they are
  add(t, "2025/100", "2026-12-19T23:50", 1, "person", "late");
  t.d1.run("DELETE FROM read_events WHERE at < '2026-12-11'");
  assert.deepEqual(await countReads(t.env, now), ["2026-12-19", "2026-12-20"]);
  assert.deepEqual(rows(), ["2025/100 2026-12-10T08 5 4", "2025/100 2026-12-19T23 1 2", "2025/100 2026-12-20T04 0 7", "2025/201 2026-12-19T10 1 1"]);
  // an assistant address that turns out to bulk-download later in its day drops out of what it read before
  for (let i = 1; i <= 5; i++) add(t, `2025/${300 + i}`, "2026-12-20T01:00", 1, "claude", "slow");
  await countReads(t.env, now);
  assert.deepEqual(rows("'2025/301'"), ["2025/301 2026-12-20T01 0 1"]);
  for (let i = 6; i <= 21; i++) add(t, `2025/${300 + i}`, "2026-12-20T05:00", 1, "claude", "slow");
  await countReads(t.env, now);
  assert.deepEqual(rows("'2025/301'"), []);
});

test("paper pages, the paper JSON and /popular show reads in 24-hour windows up to the top of the hour", async () => {
  const t = await testWorker();
  t.paper("2025/100", ["Ada Lovelace"]);
  t.paper("2025/200", ["Alan Turing"]);
  t.paper("2025/300", ["Grace Hopper"]);
  t.d1.run("UPDATE papers SET submitted = '2025-01-01'");
  // the hour starting k hours before the windows' end: k = 1..24 is the last window, 25..48 the one before
  const end = windowsEnd();
  const h = (k: number) => hourOf(end - k * 3600e3);
  t.d1.run(
    "INSERT INTO paper_hourly_reads (paper_id, hour, people, ai) VALUES ('2025/200', ?1, 2, 40), ('2025/200', ?2, 0, 10), ('2025/200', ?3, 3, 0), ('2025/100', ?2, 1, 3), ('2025/300', ?4, 0, 30)",
    h(60), h(30), h(2), h(0),
  );

  const p200 = await t.text("/2025/200");
  // all its reads and the last week's (all three days here), keyed to the chart's fills
  assert.match(p200, /<a class="paper-reads-head" href="\/popular" title="AI 91% · people 9% · best effort"><span class="rs"><strong>55<\/strong><span class="rs-label"><i class="rs-key all"><\/i>full-paper reads<\/span><\/span><span class="rs"><strong>55<\/strong><span class="rs-label"><i class="rs-key week"><\/i>this week<\/span><\/span><\/a>/);
  assert.match(p200, /<path class="rc-area rc-recent" d="[^"]+" clip-path="url\(#rc-recent\)"\/>/);
  const iso = new Date(end).toISOString();
  assert.ok(p200.includes(`<title>24 h to ${shortDay(iso)}, ${iso.slice(11, 16)} UTC: 3 reads</title>`));
  assert.doesNotMatch(await t.text("/2025/300"), /paper-reads/, "the hour under way isn't counted yet");

  const json = (await (await t.get("/api/papers/2025/100")).json()) as { reads: { total: number; ai: number; to: string; per_24h: number[] } };
  assert.deepEqual(json.reads.per_24h.slice(-2), [4, 0]);
  assert.equal(json.reads.per_24h.reduce((a, b) => a + b), 4);
  assert.equal(json.reads.total, 4);
  assert.equal(json.reads.ai, 3);
  assert.equal(json.reads.to, iso);
  assert.equal(((await (await t.get("/api/papers/2025/300")).json()) as { reads: unknown }).reads, null);

  clearRankCache();
  const pop = await t.text("/popular");
  assert.deepEqual([...pop.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200", "2025/100"]);
  assert.match(pop, /<span class="reads-n" title="55 full-paper reads, last 7 days · AI 91% · people 9%">55<\/span>/);
  assert.match(pop, /<a href="\/popular\?days=1">Day<\/a>/);
  assert.match(pop, /<a href="\/popular" aria-current="page">Week<\/a>/);
  // the last 24 hours: only 2025/200 was read; its wave still covers the week
  const day = await t.text("/popular?days=1");
  assert.match(day, /aria-current="page">Day/);
  assert.deepEqual([...day.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200"]);
  // the split is over the wave's week, not the day: left out
  assert.match(day, /<span class="reads-n" title="3 full-paper reads, last 24 h">3<\/span>/);
  assert.equal([...day.matchAll(/<g class="rc-day">/g)].length, windows(7).length);
});

test("a new paper's chart covers the week, grey until the paper arrived", async () => {
  const t = await testWorker();
  const end = windowsEnd();
  const iso = (ms: number) => new Date(ms).toISOString();
  // submitted, then (days later) our first copy
  const add = (id: string, submitted: number, arrived: number) => {
    t.paper(id, ["Ada Lovelace"]);
    t.d1.run("UPDATE papers SET submitted = ?2 WHERE id = ?1", id, iso(submitted));
    t.d1.run("INSERT INTO versions (paper_id, stamp, r2_key, source, captured_at, added_at) VALUES (?1, ?2, ?1 || ?2, 'upload', ?2, ?2)", id, iso(arrived));
    t.d1.run("INSERT INTO paper_hourly_reads (paper_id, hour, people, ai) VALUES (?1, ?2, 0, 5)", id, hourOf(end - 3600e3));
  };
  const chart = async (id: string) => (await t.text(`/${id}`)).match(/<svg class="reads-chart"[\s\S]*?<\/svg>/)![0];
  const days = (svg: string) => [...svg.matchAll(/<g class="rc-day">/g)].length;
  const reads = async (id: string) => ((await (await t.get(`/api/papers/${id}`)).json()) as { reads: { from: string; per_24h: number[] } }).reads;

  // arrived in the last window: the week's other six are a grey line, and the API leaves them out
  add("2026/901", end - 6 * DAY_MS, end - 2 * 3600e3);
  const today = await chart("2026/901");
  assert.match(today, /<path class="rc-line rc-before"/);
  assert.equal(days(today), 1);
  assert.ok(today.includes(`>${shortDay(iso(end - 6 * DAY_MS - 1))}</text>`), "the axis starts a week back");
  assert.deepEqual(await reads("2026/901"), { total: 5, ai: 5, from: iso(end - DAY_MS), to: iso(end), per_24h: [5] });

  // arrived three windows back
  add("2026/902", end - 6 * DAY_MS, end - 2.5 * DAY_MS);
  const recent = await chart("2026/902");
  assert.match(recent, /<path class="rc-line rc-before"/);
  assert.equal(days(recent), 3);
  assert.deepEqual((await reads("2026/902")).per_24h, [0, 0, 5]);

  // arrived over a week ago: from then on, nothing grey
  add("2026/903", end - 15 * DAY_MS, end - 9.5 * DAY_MS);
  const older = await chart("2026/903");
  assert.doesNotMatch(older, /rc-before/);
  assert.equal(days(older), Math.min(10, windows(90).length));
});
