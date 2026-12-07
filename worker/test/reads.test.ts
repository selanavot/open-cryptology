// Reads (reads.ts): people's and AI assistants' reads in one number, counted per day by the cron
// (bulk downloads left out), shown as a wave on paper pages and /popular, and in the paper JSON.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { clearRankCache, countReads, daysBetween, isoDay, niceMax, readsChart, shortDay, SINCE, span } from "../src/reads";
import { paperRead } from "../src/popular";

test("days, spans and scales", () => {
  assert.deepEqual(daysBetween("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  const now = Date.parse("2027-01-10T12:00:00Z");
  assert.deepEqual(span(7, now), { from: "2027-01-03", to: "2027-01-09" });
  assert.deepEqual(span(90, now), { from: SINCE, to: "2027-01-09" });
  assert.deepEqual([0, 1, 3, 10, 11, 129, 775].map(niceMax), [1, 1, 5, 10, 20, 200, 1000]);
});

test("the chart labels its scale and days, and each day's count is in its tooltip", () => {
  const svg = readsChart({ days: ["2026-12-03", "2026-12-04"], counts: [100, 129], total: 229, ai: 200 }, { width: 260, height: 78, axes: true, label: "x" }).value;
  assert.match(svg, />200<\/text>/);
  assert.match(svg, />0<\/text>/);
  assert.match(svg, />Dec 3<\/text>.*>Dec 4<\/text>/);
  assert.match(svg, /<title>Dec 4: 129 reads<\/title>/);
  const spark = readsChart({ days: ["2026-12-03"], counts: [1], total: 1, ai: 1 }, { width: 96, height: 24, label: "x" }).value;
  assert.doesNotMatch(spark, /<text/);
  assert.match(spark, /<title>Dec 3: 1 read<\/title>/);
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

const add = (t: Awaited<ReturnType<typeof testWorker>>, paper: string, day: string, n: number, client = "chatgpt", reader = client) => {
  for (let i = 0; i < n; i++) t.d1.run("INSERT INTO paper_reads (paper_id, day, reader, client) VALUES (?1, ?2, ?3, ?4)", paper, day, `${reader}-${i}`, client);
};

test("the cron counts finished days, people and AI, leaves bulk downloads out, and redoes yesterday", async () => {
  const t = await testWorker();
  const now = Date.parse("2026-12-20T05:00:00Z");
  add(t, "2025/100", "2026-12-10", 3);
  add(t, "2025/100", "2026-12-10", 1, "claude");
  add(t, "2025/100", "2026-12-10", 5, "person");
  add(t, "2025/100", "2026-12-19", 2);
  add(t, "2025/100", "2026-12-20", 7); // today: not over yet
  // a sandbox address downloading 25 papers on the 19th is left out; ChatGPT's busy shared address
  // and a person reading as many are not
  for (let i = 1; i <= 25; i++) t.d1.run("INSERT INTO paper_reads (paper_id, day, reader, client) VALUES (?1, '2026-12-19', 'bulk', 'openai-sandbox'), (?1, '2026-12-19', 'pool', 'chatgpt'), (?1, '2026-12-19', 'reader', 'person')", `2025/${200 + i}`);
  const counted = await countReads(t.env, now);
  assert.ok(counted.includes("2026-12-10") && counted.includes("2026-12-19") && !counted.includes("2026-12-20"));
  const rows = () => t.d1.rows<{ paper_id: string; day: string; people: number; ai: number }>("SELECT paper_id, day, people, ai FROM paper_daily_reads WHERE paper_id IN ('2025/100', '2025/201') ORDER BY paper_id, day").map((r) => `${r.paper_id} ${r.day} ${r.people} ${r.ai}`);
  assert.deepEqual(rows(), ["2025/100 2026-12-10 5 4", "2025/100 2026-12-19 0 2", "2025/201 2026-12-19 1 1"]);
  // a late read of yesterday is picked up on the next run; days already counted stay as they are
  add(t, "2025/100", "2026-12-19", 1, "person", "late");
  t.d1.run("DELETE FROM paper_reads WHERE day = '2026-12-10'");
  assert.deepEqual(await countReads(t.env, now), ["2026-12-19"]);
  assert.deepEqual(rows(), ["2025/100 2026-12-10 5 4", "2025/100 2026-12-19 1 2", "2025/201 2026-12-19 1 1"]);
});

test("paper pages, the paper JSON and /popular show reads up to yesterday", async () => {
  const t = await testWorker();
  t.paper("2025/100", ["Ada Lovelace"]);
  t.paper("2025/200", ["Alan Turing"]);
  t.paper("2025/300", ["Grace Hopper"]);
  const [d3, d2, d1, today] = [isoDay(-3), isoDay(-2), isoDay(-1), isoDay(0)];
  t.d1.run(
    "INSERT INTO paper_daily_reads (paper_id, day, people, ai) VALUES ('2025/200', ?1, 2, 40), ('2025/200', ?2, 0, 10), ('2025/200', ?3, 3, 0), ('2025/100', ?2, 1, 3), ('2025/300', ?4, 0, 30)",
    d3, d2, d1, today,
  );

  const p200 = await t.text("/2025/200");
  // all its reads and the last week's (all three days here), keyed to the chart's fills
  assert.match(p200, /<a class="paper-reads-head" href="\/popular" title="AI 91% · people 9% · best effort"><span class="rs"><strong>55<\/strong><span class="rs-label"><i class="rs-key all"><\/i>full-paper reads<\/span><\/span><span class="rs"><strong>55<\/strong><span class="rs-label"><i class="rs-key week"><\/i>this week<\/span><\/span><\/a>/);
  assert.match(p200, /<path class="rc-area rc-recent" d="[^"]+" clip-path="url\(#rc-recent\)"\/>/);
  assert.ok(p200.includes(`<title>${shortDay(d1)}: 3 reads</title>`));
  assert.doesNotMatch(await t.text("/2025/300"), /paper-reads/, "no block without reads before today");

  const json = (await (await t.get("/api/papers/2025/100")).json()) as { reads: { total: number; ai: number; to: string; by_day: Record<string, number> } };
  assert.deepEqual(json.reads.by_day, { [d2]: 4 });
  assert.equal(json.reads.total, 4);
  assert.equal(json.reads.ai, 3);
  assert.equal(json.reads.to, d1);
  assert.equal(((await (await t.get("/api/papers/2025/300")).json()) as { reads: unknown }).reads, null);

  clearRankCache();
  const pop = await t.text("/popular");
  assert.deepEqual([...pop.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200", "2025/100"]);
  assert.match(pop, /<span class="reads-n" title="55 full-paper reads, [A-Z][a-z]{2} \d+ – [A-Z][a-z]{2} \d+ · AI 91% · people 9%">55<\/span>/);
  assert.match(pop, /<a href="\/popular\?days=1">Day<\/a>/);
  assert.match(pop, /<a href="\/popular" aria-current="page">Week<\/a>/);
  // yesterday alone: only 2025/200 was read; its wave still covers the week
  const day = await t.text("/popular?days=1");
  assert.match(day, /aria-current="page">Day/);
  assert.deepEqual([...day.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200"]);
  // the split is over the wave's week, not the day: left out
  assert.match(day, /<span class="reads-n" title="3 full-paper reads, [A-Z][a-z]{2} \d+">3<\/span>/);
  assert.equal([...day.matchAll(/<g class="rc-day">/g)].length, Math.min(7, daysBetween(SINCE, d1).length));
});
