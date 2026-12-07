// AI reads (aireads.ts): assistants' rows of paper_reads, rolled up per day, shown as a wave on
// paper pages and /popular, and in the paper JSON. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { clearRankCache, daysBetween, isoDay, niceMax, readsChart, rollUpAiReads, shortDay, SINCE, span } from "../src/aireads";

test("days, spans and scales", () => {
  assert.deepEqual(daysBetween("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  const now = Date.parse("2027-01-10T12:00:00Z");
  assert.deepEqual(span(7, now), { from: "2027-01-03", to: "2027-01-09" });
  assert.deepEqual(span(90, now), { from: SINCE, to: "2027-01-09" });
  assert.deepEqual([0, 1, 3, 10, 11, 129, 775].map(niceMax), [1, 1, 5, 10, 20, 200, 1000]);
});

test("the chart labels its scale and days, and each day's count is in its tooltip", () => {
  const svg = readsChart({ days: ["2026-12-03", "2026-12-04"], counts: [100, 129], total: 229, agents: [] }, { width: 260, height: 78, axes: true, label: "x" }).value;
  assert.match(svg, />200<\/text>/);
  assert.match(svg, />0<\/text>/);
  assert.match(svg, />Dec 3<\/text>.*>Dec 4<\/text>/);
  assert.match(svg, /<title>Dec 4: 129 reads<\/title>/);
  const spark = readsChart({ days: ["2026-12-03"], counts: [1], total: 1, agents: [] }, { width: 96, height: 24, label: "x" }).value;
  assert.doesNotMatch(spark, /<text/);
  assert.match(spark, /<title>Dec 3: 1 read<\/title>/);
});

const add = (t: Awaited<ReturnType<typeof testWorker>>, paper: string, day: string, n: number, client = "chatgpt") => {
  for (let i = 0; i < n; i++) t.d1.run("INSERT INTO paper_reads (paper_id, day, reader, client) VALUES (?1, ?2, ?3, ?4)", paper, day, `${client}-${i}`, client);
};

test("the cron rolls finished days up, assistants only, and redoes yesterday", async () => {
  const t = await testWorker();
  const now = Date.parse("2026-12-20T05:00:00Z");
  add(t, "2025/100", "2026-12-10", 3);
  add(t, "2025/100", "2026-12-10", 1, "claude");
  add(t, "2025/100", "2026-12-10", 5, "person");
  add(t, "2025/100", "2026-12-19", 2);
  add(t, "2025/100", "2026-12-20", 7); // today: not over yet
  const rolled = await rollUpAiReads(t.env, now);
  assert.ok(rolled.includes("2026-12-10") && rolled.includes("2026-12-19") && !rolled.includes("2026-12-20"));
  const rows = () => t.d1.rows<{ day: string; agent: string; n: number }>("SELECT day, agent, n FROM ai_reads ORDER BY day, agent").map((r) => `${r.day} ${r.agent} ${r.n}`);
  assert.deepEqual(rows(), ["2026-12-10 chatgpt 3", "2026-12-10 claude 1", "2026-12-19 chatgpt 2"]);
  // a late read of yesterday is picked up on the next run; days already rolled up stay as they are
  add(t, "2025/100", "2026-12-19", 1, "claude");
  t.d1.run("DELETE FROM paper_reads WHERE day = '2026-12-10'");
  assert.deepEqual(await rollUpAiReads(t.env, now), ["2026-12-19"]);
  assert.deepEqual(rows(), ["2026-12-10 chatgpt 3", "2026-12-10 claude 1", "2026-12-19 chatgpt 2", "2026-12-19 claude 1"]);
});

test("paper pages, the paper JSON and /popular show AI reads; people's reads and today's don't count", async () => {
  const t = await testWorker();
  t.paper("2025/100", ["Ada Lovelace"]);
  t.paper("2025/200", ["Alan Turing"]);
  t.paper("2025/300", ["Grace Hopper"]);
  const [d3, d2, d1, today] = [isoDay(-3), isoDay(-2), isoDay(-1), isoDay(0)];
  // older days come from ai_reads, yesterday from paper_reads
  t.d1.run("INSERT INTO ai_reads (paper_id, day, agent, n) VALUES ('2025/200', ?1, 'chatgpt', 40), ('2025/200', ?2, 'claude', 10), ('2025/100', ?2, 'chatgpt', 3)", d3, d2);
  add(t, "2025/200", d1, 5);
  add(t, "2025/100", d1, 2, "claude");
  add(t, "2025/100", d1, 9, "person");
  add(t, "2025/300", d1, 4, "person");
  add(t, "2025/300", today, 30);

  const p200 = await t.text("/2025/200");
  assert.match(p200, /<a class="ai-reads-head" href="\/popular"><strong>55<\/strong> AI reads<\/a>/);
  assert.match(p200, /data-tip="AI assistants reading for someone, [A-Z][a-z]{2} \d+ to [A-Z][a-z]{2} \d+: ChatGPT 82% · Claude 18%\. [^"]*Best effort/);
  assert.ok(p200.includes(`<title>${shortDay(d1)}: 5 reads</title>`));
  assert.doesNotMatch(await t.text("/2025/300"), /ai-reads/, "no block without AI reads before today");

  const json = (await (await t.get("/api/papers/2025/100")).json()) as { ai_reads: { total: number; to: string; by_day: Record<string, number> } };
  assert.equal(json.ai_reads.total, 5);
  assert.equal(json.ai_reads.to, d1);
  assert.deepEqual(json.ai_reads.by_day, { [d2]: 3, [d1]: 2 });
  assert.equal(((await (await t.get("/api/papers/2025/300")).json()) as { ai_reads: unknown }).ai_reads, null);

  clearRankCache();
  const pop = await t.text("/popular");
  assert.deepEqual([...pop.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200", "2025/100"]);
  assert.match(pop, /<span class="reads-n" title="ChatGPT 82% · Claude 18%">55<\/span>/);
  assert.match(pop, /<a href="\/popular\?days=7">Week<\/a>/);
  assert.match(pop, /<a href="\/popular" aria-current="page">Month<\/a>/);
  assert.match(await t.text("/popular?days=7"), /aria-current="page">Week/);
});
