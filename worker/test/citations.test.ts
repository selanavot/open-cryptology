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

function add(t: TestWorker, week: string, count: number, source = sid) {
  t.d1.run(
    "INSERT INTO citation_snapshots (paper_id, week, s2_id, citation_count, matched_by, fetched_at) VALUES (?1, ?2, ?3, ?4, 'doi', ?5)",
    id, week, source, count, `${week}T05:14:00Z`,
  );
}

async function metadata(t: TestWorker) {
  return (await t.get(`/api/papers/${id}`)).json() as Promise<{ citations: Citations | null; publications: unknown[] }>;
}

test("the paper page leaves out zero citations, while the API tells zero from unknown", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  t.d1.run("UPDATE papers SET submitted = '2024-01-27'");
  assert.equal((await metadata(t)).citations, null);
  add(t, "2026-12-14", 0);
  assert.equal((await metadata(t)).citations?.total, 0);
  assert.doesNotMatch(await t.text(`/${id}`), /Semantic Scholar|paper-metrics/);
  // With reads, only the reads block shows.
  t.d1.run("INSERT INTO paper_hourly_reads VALUES (?1, ?2, 5, 2)", id, hourOf(windowsEnd() - DAY_MS));
  const page = await t.text(`/${id}`);
  assert.match(page, /class="paper-reads-head"/);
  assert.doesNotMatch(page, /Semantic Scholar|metric-switch/);
  // The first citation brings the block, without a chart switch when there are no reads.
  t.d1.run("DELETE FROM paper_hourly_reads");
  add(t, "2026-12-21", 1);
  const cited = await t.text(`/${id}`);
  assert.match(cited, /<strong>1<\/strong><span class="rs-label">Citation</);
  assert.doesNotMatch(cited, /metric-switch/);
  t.d1.run("UPDATE papers SET withdrawn = 1");
  assert.equal((await metadata(t)).citations, null);
  assert.doesNotMatch(await t.text(`/${id}`), /Semantic Scholar/);
});

test("Connected Papers links use the latest valid match even with zero citations", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  t.d1.run("UPDATE papers SET title = 'A / B: a #test?'");
  const page = () => t.text(`/${id}`);
  assert.doesNotMatch(await page(), /connectedpapers/);
  add(t, "2026-12-07", 0);
  assert.ok((await page()).includes(`href="https://www.connectedpapers.com/main/${sid}/A-B-a-test/graph" target="_blank" rel="noopener noreferrer"`));
  assert.ok(!("s2_id" in (await metadata(t)).citations!));
  t.d1.run("UPDATE papers SET withdrawn = 1");
  assert.doesNotMatch(await page(), /connectedpapers/);
  t.d1.run("UPDATE papers SET withdrawn = 0");
  add(t, "2026-12-14", 2, "invalid");
  assert.doesNotMatch(await page(), /connectedpapers/);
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
  assert.match(chart, />20<\/text>.*>0<\/text>.*text-anchor="middle">Dec 21<\/text>/);
  assert.doesNotMatch(chart, /<path|since |No weekly comparison/);
  add(t, "2026-12-28", 18);
  const second = await t.text(`/${id}`);
  assert.match(second, /<strong>0<\/strong> since Dec 21/);
  assert.match(second, /class="rc-line" d="M[\d.,]+H[\d.]+V[\d.]+"/);
});

test("reads and citations each fill their own date range and start at zero", () => {
  const weekly = Array.from({ length: 13 }, (_, i) => ({
    week: new Date(Date.parse("2026-09-28") + 7 * i * DAY_MS).toISOString().slice(0, 10),
    fetched_at: new Date(Date.parse("2026-09-29") + (i === 12 ? 83 : 7 * i) * DAY_MS).toISOString(),
    total: 31 + i,
  }));
  const latest = weekly[12];
  const citations = { ...latest, source: "Semantic Scholar", url, citing_papers_url: url, weekly };
  const ends = Array.from({ length: 26 }, (_, i) => Date.parse("2026-11-29") + i * DAY_MS);
  const reads = { ends, counts: ends.map(() => 1), total: ends.length, ai: 0, first: 0 };
  const page = citationBlock(citations, reads).value;
  const r = readChart(page), c = citationChart(page);
  assert.match(r, />1<\/text>.*>0<\/text>.*>Nov 28<\/text>.*>Dec 23<\/text>/);
  assert.match(c, />50<\/text>.*>0<\/text>.*>Sep 29<\/text>.*>Dec 21<\/text>/);
  assert.equal(c.match(/<circle /g)?.length, 13);
  assert.equal(r.match(/<circle /g)?.length, 26);
  // Both series reach the right edge. A nonzero first total must be above the baseline.
  for (const chart of [r, c]) {
    const baseline = chart.match(/<line class="rc-base" [^>]*x2="([\d.]+)" y1="([\d.]+)"/)!;
    const points = [...chart.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)"/g)];
    assert.equal(Number(points.at(-1)![1]), Number(baseline[1]));
    assert.ok(Number(points[0][2]) < Number(baseline[2]));
  }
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

const plot = (page: string, range: string) => page.split(`id="plot-${range}">`)[1].split("</svg>")[0];
const weekAgo = (i: number) => new Date(Date.parse("2026-12-21") - i * 7 * DAY_MS).toISOString().slice(0, 10);

test("paper offers distinct longer ranges without expanding the JSON weekly series", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  for (let i = 0; i < 75; i++) add(t, weekAgo(i), 100 - i);
  const page = await t.text(`/${id}`);
  assert.match(page, /id="range-quarter" aria-controls="plot-quarter" checked/);
  assert.equal(page.match(/name="citation-range"/g)?.length, 4);
  for (const [key, n] of [["quarter", 13], ["half", 26], ["year", 52], ["all", 75]] as const) {
    const svg = plot(page, key);
    assert.equal(svg.match(/<title>/g)?.length, n);
    assert.ok(svg.includes(`<title>${weekAgo(n - 1)}: ${101 - n} citations</title>`));
    assert.ok(svg.includes("<title>2026-12-21: 100 citations</title>"));
    assert.ok(svg.includes('>0</text>'));
  }
  assert.match(plot(page, "all"), /, 2025<\/text>.*Dec 21, 2026<\/text>/);
  assert.equal(page.match(/id="rc-citations-recent"/g)?.length, 1);
  const api = (await metadata(t)).citations!;
  assert.equal(api.weekly.length, 13);
  assert.ok(!("history" in api));
});

test("the line and area interpolate missing weeks without inventing totals or comparisons", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  for (const i of [0, 2, 3, 5, 6, 18]) add(t, weekAgo(i), 30 - i);
  add(t, weekAgo(4), 999, "b".repeat(40));
  const page = await t.text(`/${id}`);
  assert.doesNotMatch(page, /999 citations|class="rs-key week"|id="range-half"|id="range-year"/);
  const svg = plot(page, "quarter");
  assert.match(svg, /class="rc-line" d="M[\d.,]+H[\d.]+V[\d.]+L[\d.,]+H[\d.]+V[\d.]+L[\d.,]+"/);
  assert.match(svg, /class="rc-area" d="M[^"MZ]+Z"/);
  assert.equal(svg.match(/<title>/g)?.length, 5);
  assert.ok(!svg.includes(weekAgo(1)) && !svg.includes(weekAgo(4)));
  const coords = [...svg.matchAll(/<circle cx="([\d.]+)"/g)].map(m => Number(m[1]));
  assert.equal(coords.length, 5);
  assert.ok(Math.abs((coords[2] - coords[1]) - 2 * (coords[1] - coords[0])) < 0.3);
  assert.equal(plot(page, "all").match(/<title>/g)?.length, 6);
  assert.equal((await metadata(t)).citations!.weekly.length, 1);
});

test("two nonconsecutive observations connect directly from a measured zero", async () => {
  const t = await testWorker();
  t.paper(id, ["Ada"]);
  add(t, weekAgo(0), 4);
  add(t, weekAgo(7), 0);
  const page = await t.text(`/${id}`);
  assert.doesNotMatch(page, /name="citation-range"/);
  const svg = citationChart(page);
  assert.match(svg, /class="rc-line" d="M[\d.,]+L[\d.,]+"/);
  assert.equal(svg.match(/<circle /g)?.length, 2);
  assert.equal(svg.match(/<title>/g)?.length, 2);
  assert.ok(svg.includes(`${weekAgo(7)}: 0 citations`));
});
