// Counts come from the weekly bulk import. Opening a paper never contacts Semantic Scholar.
import type { Env } from "./db";
import { html, type Html } from "./html";
import { fmtInt } from "./pages";
import { activityAxis, activityChart, DAY_MS, readsBlock, shortDay, split, type Reads } from "./reads";

interface Snapshot {
  s2_id: string;
  week: string;
  fetched_at: string;
  citation_count: number;
}

/** Up to twelve weekly intervals. A gap or a changed paper ID starts a new series. */
export async function paperCitations(env: Env, id: string) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT s2_id, week, fetched_at, citation_count FROM citation_snapshots WHERE paper_id = ?1 ORDER BY week DESC LIMIT 13",
    ).bind(id).all<Snapshot>();
    const latest = results[0];
    if (!latest) return null;
    const weekly = [];
    for (const row of results) {
      if (row.s2_id !== latest.s2_id || Date.parse(latest.week) - Date.parse(row.week) !== weekly.length * 7 * DAY_MS) break;
      weekly.push({ week: row.week, fetched_at: row.fetched_at, total: row.citation_count });
    }
    const url = `https://www.semanticscholar.org/paper/${encodeURIComponent(latest.s2_id)}`;
    return {
      source: "Semantic Scholar", url, citing_papers_url: `${url}#citing-papers`,
      total: latest.citation_count, fetched_at: latest.fetched_at, weekly: weekly.reverse(),
    };
  } catch (e) {
    // Like reads, a missing table or failed lookup shouldn't take down the paper page.
    console.error("paper citations", e instanceof Error ? e.message : e);
    return null;
  }
}

export type Citations = NonNullable<Awaited<ReturnType<typeof paperCitations>>>;

/** Native radio controls keep the charts switchable by keyboard and without JavaScript. */
export function citationBlock(c: Citations, reads?: Reads | null): Html {
  const previous = c.weekly.at(-2);
  let comparison: Html | undefined;
  if (previous) {
    const change = c.total - previous.total;
    comparison = html`<span><i class="rs-key week"></i><strong>${change > 0 ? "+" : ""}${fmtInt(change)}</strong> since ${shortDay(previous.fetched_at)}</span>`;
  }
  const counts = c.weekly.map((s) => s.total);
  const ends = c.weekly.map((s) => Date.parse(s.fetched_at));
  const shared = reads ? activityAxis(reads, ends, counts) : undefined;
  const label = previous
    ? `Weekly citation totals from ${c.weekly[0].fetched_at.slice(0, 10)} to ${c.fetched_at.slice(0, 10)}: ${counts.join(", ")}`
    : `${fmtInt(c.total)} ${c.total === 1 ? "citation" : "citations"} on ${c.fetched_at.slice(0, 10)}`;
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
    <div id="chart-reads">${readsBlock(reads, shared)}</div>` : count}
    <div id="chart-citations">
      <div class="metric-key">Total citations ${comparison}</div>
      ${activityChart({ counts, ends, first: 0 }, { width: 260, height: 78, axes: true, shared, recent: 2, label }, "citations")}
    </div>
    <div class="metric-source">
      <a href="${href}" rel="noopener" title="${c.total ? "See citing papers on Semantic Scholar" : "View paper on Semantic Scholar"}">Semantic Scholar citations ↗</a>
      <time datetime="${c.fetched_at}" title="Citation count last checked">${date}</time>
    </div>
  </div>`;
}
