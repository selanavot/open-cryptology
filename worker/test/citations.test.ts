import assert from "node:assert/strict";
import { test } from "node:test";
import { citationBlock, paperCitations, type Citations } from "../src/citations";
import { DAY_MS, hourOf, windowsEnd } from "../src/reads";
import { testWorker, type TestWorker } from "./harness";

const id = "2024/120";
const sid = "a".repeat(40);
const url = `https://www.semanticscholar.org/paper/${sid}`;
const citationChart = (page: string) => page.split('id="chart-citations">')[1].split("</svg>")[0];
const readChart = (page: string) => page.split('id="chart-reads">')[1].split("</svg>")[0];
const ticks = (chart: string) => chart.match(/<text [^>]+>[A-Z][a-z]+ \d+<\/text>/g);
const points = (chart: string) => [...chart.matchAll(/<circle cx="([\d.]+)"/g)].map((m) => Number(m[1]));

function add(t: TestWorker, week: string, count: number, source = sid) {
  t.d1.run(
    "INSERT INTO citation_snapshots (paper_id, week, s2_id, citation_count, matched_by, fetched_at) VALUES (?1, ?2, ?3, ?4, 'doi', ?5)",
    id, week, source, count, `${week}T05:14:00Z`,
  );
}

async function metadata(t: TestWorker) {
  return (await t.get(`/api/papers/${id}`)).json() as Promise<{ citations: Citations | null; publications: unknown[] }>;
}

test("paper and API distinguish zero citations from unknown, even with no reads", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  assert.equal((await metadata(t)).citations, null);
  assert.doesNotMatch(await t.text(`/${id}`), /Semantic Scholar/);
  add(t, "2026-12-21", 0);
  const page = await t.text(`/${id}`);
  assert.match(page, /<strong>0<\/strong><span class="rs-label">Citations/);
  assert.ok(page.includes(`href="${url}"`));
  assert.doesNotMatch(page, /metric-switch/);
  assert.match(page, /aria-label="0 citations on 2026-12-21"/);
  const chart = citationChart(page);
  const baseline = chart.match(/<line class="rc-base" [^>]*y1="([\d.]+)"/)?.[1];
  const zero = chart.match(/<circle [^>]*cy="([\d.]+)"/)?.[1];
  assert.ok(baseline && zero && Number(zero) === Number(baseline));
  const dateX = chart.match(/<text x="([\d.]+)" [^>]*text-anchor="middle">Dec 21<\/text>/)?.[1];
  assert.ok(dateX && chart.includes(`<circle cx="${dateX}"`));
  assert.equal((await metadata(t)).citations?.total, 0);
  t.d1.run("UPDATE papers SET withdrawn = 1");
  assert.equal((await metadata(t)).citations, null);
  assert.doesNotMatch(await t.text(`/${id}`), /Semantic Scholar/);
});

test("one citation snapshot shows a dated point without a change or trend", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  t.d1.run("UPDATE papers SET submitted = '2024-01-27'");
  t.d1.run("INSERT INTO paper_hourly_reads VALUES (?1, ?2, 5, 2)", id, hourOf(windowsEnd() - DAY_MS));
  add(t, "2026-12-21", 18);
  const page = await t.text(`/${id}`);
  const chart = citationChart(page);
  assert.match(chart, /aria-label="18 citations on 2026-12-21"/);
  assert.match(chart, /<title>2026-12-21: 18 citations<\/title>/);
  assert.equal(chart.match(/<circle /g)?.length, 1);
  assert.deepEqual(ticks(chart), ticks(readChart(page)));
  assert.doesNotMatch(chart, /<path|since |No weekly comparison/);
  add(t, "2026-12-28", 18);
  const second = await t.text(`/${id}`);
  assert.match(second, /<strong>0<\/strong> since Dec 21/);
  assert.match(second, /class="rc-line" d="M[\d.,]+H[\d.]+V[\d.]+"/);
});

test("tabs share UTC dates and plot width without extending either series into unobserved days", () => {
  const weekly = Array.from({ length: 13 }, (_, i) => ({
    week: new Date(Date.parse("2026-09-28") + 7 * i * DAY_MS).toISOString().slice(0, 10),
    fetched_at: new Date(Date.parse("2026-09-29") + (7 * i - Number(i === 12)) * DAY_MS).toISOString(),
    total: 990 + i,
  }));
  const latest = weekly[12];
  const citations = { ...latest, source: "Semantic Scholar", url, citing_papers_url: url, weekly };
  const ends = Array.from({ length: 26 }, (_, i) => Date.parse("2026-11-29") + i * DAY_MS);
  const reads = { ends, counts: ends.map(() => 1), total: ends.length, ai: 0, first: 0 };
  const page = citationBlock(citations, reads).value;
  const r = readChart(page), c = citationChart(page);
  assert.deepEqual(ticks(r), ticks(c));
  assert.equal(ticks(c)?.length, 4);
  assert.match(c, />Sep 29<\/text>.*>Dec 23<\/text>/);
  assert.match(r, />1<\/text>.*>0<\/text>/);
  assert.match(c, />1,002<\/text>.*>990<\/text>/);
  const daily = points(r), totals = points(c);
  assert.equal(totals.length, 13);
  assert.equal(daily.length, 26);
  assert.ok(totals[8] < daily[0]);
  assert.equal(totals[9], daily[3]); // Dec 1 release and the window ending Dec 2 at midnight
  assert.equal(totals[12], daily[23]); // Monday's sync was six days after Tuesday's release
  assert.ok(totals[12] < daily[25]);
  assert.ok(r.includes(`class="rc-line" d="M${daily[0]},`));
  const single = citationBlock({ ...citations, weekly: [latest] }, reads).value;
  assert.deepEqual(points(citationChart(single)), [points(readChart(single))[23]]);
  assert.doesNotMatch(citationChart(single), /<path|since /);
});

test("reads and weekly totals share the chart controls with distinct SVG clips and source links", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  t.d1.run("UPDATE papers SET submitted = '2024-01-27'");
  t.d1.run("INSERT INTO paper_hourly_reads VALUES (?1, ?2, 5, 2)", id, hourOf(windowsEnd() - DAY_MS));
  add(t, "2026-12-07", 12);
  add(t, "2026-12-14", 14);
  add(t, "2026-12-21", 13);
  const page = await t.text(`/${id}`);
  assert.match(page, /id="metric-reads"[^>]* checked/);
  assert.match(page, /for="metric-citations"><span class="rs"><strong>13<\/strong>/);
  assert.match(page, /<strong>-1<\/strong> since Dec 14/);
  assert.match(page, /<title>2026-12-21: 13 citations<\/title>/);
  assert.match(page, /<path class="rc-line" d="M[\d.,]+H[\d.]+V[\d.]+H[\d.]+V[\d.]+"/);
  assert.ok(page.includes(`href="${url}#citing-papers"`));
  assert.ok(page.includes('href="/popular"'));
  assert.equal(page.match(/id="rc-recent"/g)?.length, 1);
  assert.equal(page.match(/id="rc-citations-recent"/g)?.length, 1);
  const { citations } = await metadata(t);
  assert.equal(citations?.citing_papers_url, `${url}#citing-papers`);
  assert.equal(citations?.fetched_at, "2026-12-21T05:14:00Z");
  assert.deepEqual(citations?.weekly.map((w) => w.total), [12, 14, 13]);
});

test("citation history is bounded and does not bridge missing weeks or different records", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  for (let i = 0; i < 16; i++) add(t, new Date(Date.parse("2026-12-21") - 7 * DAY_MS * i).toISOString().slice(0, 10), 10);
  const series = async () => (await paperCitations(t.env, id))!.weekly;
  assert.equal((await series()).length, 13);
  t.d1.run("DELETE FROM citation_snapshots WHERE week='2026-12-07'");
  assert.equal((await series()).length, 2);
  add(t, "2026-12-28", 500, "b".repeat(40));
  assert.equal((await series()).length, 1);
  const page = await t.text(`/${id}`);
  assert.match(page, /aria-label="500 citations on 2026-12-28"/);
  assert.doesNotMatch(page, /\+490|class="rc-line"/);
});

test("linked published versions have DOI links independently of Semantic Scholar coverage", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  t.d1.run("INSERT INTO venue_papers VALUES ('crypto-2025', '10.123/test', 'Published', '[]', ?1)", id);
  const page = await t.text(`/${id}`);
  assert.match(page, /href="https:\/\/doi.org\/10.123\/test"[^>]+>CRYPTO 2025 ↗/);
  assert.deepEqual((await metadata(t)).publications, [{ venue: "CRYPTO 2025", doi: "10.123/test", url: "https://doi.org/10.123/test" }]);
});
