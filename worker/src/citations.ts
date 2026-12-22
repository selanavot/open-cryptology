// Counts come from the weekly bulk import. Opening a paper never contacts Semantic Scholar.
import type { Env } from "./db";
import { html, type Html } from "./html";
import { fmtInt } from "./pages";
import { activityChart, DAY_MS, readsBlock, shortDay, split, type Reads } from "./reads";

interface Snapshot {
  s2_id: string;
  week: string;
  fetched_at: string;
  citation_count: number;
}

const WEEK_MS = 7 * DAY_MS;
const observation = (s: Snapshot) => ({ week: s.week, fetched_at: s.fetched_at, total: s.citation_count });

/** Keep the API's consecutive weeks bounded. Only the paper page needs the full history. */
export async function paperCitations(env: Env, id: string, includeHistory = false) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT s2_id, week, fetched_at, citation_count FROM citation_snapshots WHERE paper_id = ?1 ORDER BY week DESC" + (includeHistory ? "" : " LIMIT 13"),
    ).bind(id).all<Snapshot>();
    const latest = results[0];
    if (!latest) return null;
    const weekly = [];
    for (const row of results.slice(0, 13)) {
      if (row.s2_id !== latest.s2_id || Date.parse(latest.week) - Date.parse(row.week) !== weekly.length * WEEK_MS) break;
      weekly.push(observation(row));
    }
    const url = `https://www.semanticscholar.org/paper/${encodeURIComponent(latest.s2_id)}`;
    return {
      source: "Semantic Scholar", url, citing_papers_url: `${url}#citing-papers`,
      total: latest.citation_count, fetched_at: latest.fetched_at, weekly: weekly.reverse(),
      ...(includeHistory && results.length > weekly.length
        ? { history: results.filter((r) => r.s2_id === latest.s2_id).reverse().map(observation) }
        : {}),
    };
  } catch (e) {
    // Like reads, a missing table or failed lookup shouldn't take down the paper page.
    console.error("paper citations", e instanceof Error ? e.message : e);
    return null;
  }
}

export type Citations = NonNullable<Awaited<ReturnType<typeof paperCitations>>>;

type Series = Citations["weekly"];

/** Offer each distinct date range once. Older records with a different ID are never compared. */
function ranges(c: Citations) {
  const series = c.history ?? c.weekly;
  const latest = Date.parse(series.at(-1)!.week);
  const recent = (weeks: number) => series.filter((s) => latest - Date.parse(s.week) < weeks * WEEK_MS);
  const options = [
    { id: "quarter", name: "13 weeks", data: recent(13) },
    { id: "half", name: "6 months", data: recent(26) },
    { id: "year", name: "1 year", data: recent(52) },
    { id: "all", name: "All", data: series },
  ];
  const distinct = [options[0]];
  for (const opt of options.slice(1)) {
    if (opt.data.length === distinct.at(-1)!.data.length) continue;
    if (opt.id === "all" || opt.data.length < series.length) distinct.push(opt);
  }
  return distinct;
}

function citationPlot(series: Series, id: string): Html {
  const counts = series.map((s) => s.total);
  const ends = series.map((s) => Date.parse(s.fetched_at));
  const weeks = series.map((s) => Math.floor(Date.parse(s.week) / WEEK_MS));
  const first = series[0].fetched_at.slice(0, 10);
  const last = series.at(-1)!;
  const gaps = weeks.some((w, i) => i > 0 && w - weeks[i - 1] > 1);
  const label = series.length === 1
    ? `${fmtInt(last.total)} ${last.total === 1 ? "citation" : "citations"} on ${first}`
    : `Weekly citation totals from ${first} to ${last.fetched_at.slice(0, 10)}: ${counts.join(", ")}${gaps ? ". Gaps indicate missing weeks." : ""}`;
  const compare = id === "quarter" && weeks.length > 1 && weeks.at(-1)! - weeks.at(-2)! === 1;
  const chart = activityChart({ counts, ends, first: 0 }, {
    width: 260, height: 78, axes: true, label, weeks, recent: compare ? 2 : undefined,
  }, "citations");
  return html`<div class="citation-plot" id="plot-${id}">${chart}</div>
    ${gaps && html`<small class="citation-gaps">Gaps indicate missing weeks</small>`}`;
}

function citationHistory(c: Citations): Html {
  const previous = c.weekly.at(-2);
  let comparison: Html | undefined;
  if (previous) {
    const change = c.total - previous.total;
    comparison = html`<span><i class="rs-key week"></i><strong>${change > 0 ? "+" : ""}${fmtInt(change)}</strong> since ${shortDay(previous.fetched_at)}</span>`;
  }
  const options = ranges(c);
  const key = html`<div class="metric-key">Total citations ${comparison}</div>`;
  if (options.length === 1) return html`${key}${citationPlot(options[0].data, options[0].id)}`;
  return html`${key}<div class="citation-ranges" role="group" aria-label="Citation history">
    ${options.map(({ id, name, data }, i) => html`
      <input type="radio" name="citation-range" id="range-${id}" aria-controls="plot-${id}" ${i === 0 ? "checked" : ""}>
      <label for="range-${id}">${name}</label>
      ${citationPlot(data, id)}`)}
  </div>`;
}

/** Native radio controls keep the charts switchable by keyboard and without JavaScript. */
export function citationBlock(c: Citations, reads?: Reads | null): Html {
  const count = html`<span class="rs"><strong>${fmtInt(c.total)}</strong><span class="rs-label">${c.total === 1 ? "Citation" : "Citations"}</span></span>`;
  const date = c.fetched_at.slice(0, 10);
  const href = c.total ? c.citing_papers_url : c.url;
  return html`<div class="paper-metrics">
    ${reads ? html`<div class="metric-switch" role="group" aria-label="Chart to show">
      <input type="radio" id="metric-reads" name="paper-metric" aria-controls="chart-reads" checked>
      <label for="metric-reads" title="${split(reads)} · best effort"><span class="rs"><strong>${fmtInt(reads.total)}</strong><span class="rs-label">Full-paper reads</span></span></label>
      <input type="radio" id="metric-citations" name="paper-metric" aria-controls="chart-citations">
      <label for="metric-citations">${count}</label>
    </div>
    <div id="chart-reads">${readsBlock(reads, true)}</div>` : count}
    <div id="chart-citations">${citationHistory(c)}</div>
    <div class="metric-source">
      <a href="${href}" rel="noopener" title="${c.total ? "See citing papers on Semantic Scholar" : "View paper on Semantic Scholar"}">Semantic Scholar citations ↗</a>
      <time datetime="${c.fetched_at}" title="Citation count last checked">${date}</time>
    </div>
  </div>`;
}
