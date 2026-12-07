// AI reads: how often AI assistants read each ePrint paper for someone (a ChatGPT or Claude answer
// fetching it), best effort. popular.ts records one paper_reads row per paper, day and address; an
// AI read is such a row whose client is an assistant, so one busy assistant address counts once a
// day and crawlers (training bots, search engines) don't count at all. paper_reads keeps 35 days,
// so the cron rolls each finished day up into ai_reads (counts per paper, day and assistant), kept
// for good. Charts and /popular read ai_reads up to the day before yesterday and paper_reads for
// yesterday (the cron may not have rolled it up yet). Today isn't shown: it isn't over.
import { parseAuthors, type Env } from "./db";
import { html, raw, type Html } from "./html";
import { hasTex, page } from "./layout";
import { siteOrigin } from "./seo";
import { pageTitle, pager, pills, row, rows, shortAuthors } from "./ui";

/** The first day reads were recorded. */
export const SINCE = "2026-11-27";
/** Days a chart covers at most. */
export const CHART_DAYS = 90;

const DAY_MS = 86400e3;
export const isoDay = (offset = 0, now = Date.now()): string => new Date(now + offset * DAY_MS).toISOString().slice(0, 10);

/** The days from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** The days a chart or ranking of the last `days` days covers: up to yesterday, never before SINCE. */
export function span(days: number, now = Date.now()): { from: string; to: string } {
  const from = isoDay(-days, now);
  return { from: from < SINCE ? SINCE : from, to: isoDay(-1, now) };
}

// ---------------------------------------------------------------------------- rollup (cron)

/** Rolls finished days of paper_reads up into ai_reads: yesterday again (late writes) and any day
 *  of the last 35 not rolled up yet. Returns the days rolled. */
export async function rollUpAiReads(env: Env, now = Date.now()): Promise<string[]> {
  const yesterday = isoDay(-1, now);
  if (yesterday < SINCE) return [];
  const candidates = daysBetween(isoDay(-35, now) < SINCE ? SINCE : isoDay(-35, now), isoDay(-2, now));
  // days with reads to roll up and none rolled up yet (one indexed lookup each)
  const state = candidates.length
    ? await env.DB.batch(candidates.map((d) => env.DB.prepare(
        "SELECT EXISTS (SELECT 1 FROM ai_reads WHERE day = ?1) AS done, EXISTS (SELECT 1 FROM paper_reads WHERE day = ?1) AS reads",
      ).bind(d)))
    : [];
  const days = [...candidates.filter((_, i) => {
    const s = state[i].results[0] as { done: number; reads: number };
    return !s.done && s.reads;
  }), yesterday];
  await env.DB.batch(days.flatMap((d) => [
    env.DB.prepare("DELETE FROM ai_reads WHERE day = ?1").bind(d),
    env.DB.prepare(
      `INSERT INTO ai_reads (paper_id, day, agent, n)
       SELECT paper_id, day, client, COUNT(*) FROM paper_reads WHERE day = ?1 AND client != 'person' GROUP BY paper_id, client`,
    ).bind(d),
  ]));
  return days;
}

// ---------------------------------------------------------------------------- reading

export interface Reads {
  /** One count per day, from `from` to `to`. */
  days: string[];
  counts: number[];
  total: number;
  /** Reads per assistant (chatgpt, claude, ...), most first. */
  agents: Array<[string, number]>;
}

/** Daily AI reads of each paper in `ids` over the last `days` days (see span). */
export async function readsOf(env: Env, ids: string[], days = CHART_DAYS, now = Date.now()): Promise<Map<string, Reads>> {
  const out = new Map<string, Reads>();
  if (!ids.length) return out;
  const { from, to } = span(days, now);
  const all = from <= to ? daysBetween(from, to) : [];
  const at = new Map(all.map((d, i) => [d, i]));
  for (const id of ids) out.set(id, { days: all, counts: all.map(() => 0), total: 0, agents: [] });
  if (!all.length) return out;
  const marks = ids.map((_, i) => `?${i + 3}`).join(",");
  const { results } = await env.DB.prepare(
    `SELECT paper_id, day, agent, n FROM ai_reads WHERE paper_id IN (${marks}) AND day >= ?1 AND day < ?2
     UNION ALL
     SELECT paper_id, day, client, COUNT(*) FROM paper_reads WHERE paper_id IN (${marks}) AND day = ?2 AND client != 'person' GROUP BY paper_id, client`,
  )
    .bind(from, to, ...ids)
    .all<{ paper_id: string; day: string; agent: string; n: number }>();
  const agents = new Map<string, Map<string, number>>();
  for (const r of results) {
    const o = out.get(r.paper_id);
    const i = at.get(r.day);
    if (!o || i === undefined) continue;
    o.counts[i] += r.n;
    o.total += r.n;
    const a = agents.get(r.paper_id) ?? new Map<string, number>();
    a.set(r.agent, (a.get(r.agent) ?? 0) + r.n);
    agents.set(r.paper_id, a);
  }
  for (const [id, a] of agents) out.get(id)!.agents = [...a].sort((x, y) => y[1] - x[1]);
  return out;
}

/** One paper's reads, or null when there are none (or the tables aren't there yet). */
export async function paperReads(env: Env, id: string): Promise<Reads | null> {
  try {
    const r = (await readsOf(env, [id])).get(id)!;
    return r.total > 0 ? r : null;
  } catch (e) {
    console.error("ai reads", e instanceof Error ? e.message : String(e));
    return null;
  }
}

// The ranking for /popular, per window, kept a few minutes per isolate.
const RANK_MAX = 500;
const rankCache = new Map<number, { at: number; rows: Array<{ id: string; n: number }> }>();
export function clearRankCache(): void {
  rankCache.clear();
}

/** Papers most read by AI over the last `days` days, most first (up to 500). */
export async function ranking(env: Env, days: number, now = Date.now()): Promise<Array<{ id: string; n: number }>> {
  const c = rankCache.get(days);
  if (c && now - c.at < 10 * 60e3) return c.rows;
  const { from, to } = span(days, now);
  if (from > to) return [];
  const { results } = await env.DB.prepare(
    `SELECT paper_id AS id, SUM(n) AS n FROM (
       SELECT paper_id, SUM(n) AS n FROM ai_reads WHERE day >= ?1 AND day < ?2 GROUP BY paper_id
       UNION ALL
       SELECT paper_id, COUNT(*) FROM paper_reads WHERE day = ?2 AND client != 'person' GROUP BY paper_id
     ) GROUP BY paper_id ORDER BY n DESC, paper_id DESC LIMIT ?3`,
  )
    .bind(from, to, RANK_MAX)
    .all<{ id: string; n: number }>();
  rankCache.set(days, { at: now, rows: results });
  return results;
}

// ---------------------------------------------------------------------------- charts

const fmtInt = (n: number): string => n.toLocaleString("en-US");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-04" → "Dec 4" */
export const shortDay = (d: string): string => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;

const AGENT_NAMES: Record<string, string> = {
  chatgpt: "ChatGPT",
  "openai-sandbox": "ChatGPT",
  claude: "Claude",
  "claude-app": "Claude",
  perplexity: "Perplexity",
  gemini: "Gemini",
  mistral: "Mistral",
  duckassist: "DuckDuckGo",
  meta: "Meta AI",
};

/** "ChatGPT 92% · Claude 5% · other 3%" */
export function agentSplit(r: Reads): string {
  const by = new Map<string, number>();
  for (const [a, n] of r.agents) {
    const name = AGENT_NAMES[a] ?? "other";
    by.set(name, (by.get(name) ?? 0) + n);
  }
  // the two biggest by name, the rest as "other"
  const named = [...by].filter(([a]) => a !== "other").sort((x, y) => y[1] - x[1]);
  const rest = r.total - named.slice(0, 2).reduce((s, [, n]) => s + n, 0);
  const parts: Array<[string, number]> = [...named.slice(0, 2), ...(rest > 0 ? [["other", rest] as [string, number]] : [])];
  return parts.map(([a, n]) => `${a} ${Math.max(1, Math.round((100 * n) / r.total))}%`).join(" · ");
}

/** The smallest of 1, 2, 5, 10, 20, 50... that is at least n. */
export function niceMax(n: number): number {
  if (n <= 1) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return ([1, 2, 5, 10].find((m) => m * p >= n) ?? 10) * p;
}

/** A smooth path through the points that never overshoots them (monotone cubic). */
function wave(pts: Array<[number, number]>): string {
  const f = (v: number) => Math.round(v * 10) / 10;
  if (pts.length === 1) return `M${f(pts[0][0])},${f(pts[0][1])}`;
  const n = pts.length;
  const d = pts.slice(1).map((p, i) => (p[1] - pts[i][1]) / (p[0] - pts[i][0]));
  const m = pts.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2));
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) {
      const t = 3 / Math.sqrt(s);
      m[i] = t * a * d[i];
      m[i + 1] = t * b * d[i];
    }
  }
  let out = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], h = (x1 - x0) / 3;
    out += `C${f(x0 + h)},${f(y0 + m[i] * h)} ${f(x1 - h)},${f(y1 - m[i + 1] * h)} ${f(x1)},${f(y1)}`;
  }
  return out;
}

export interface ChartOpts {
  width: number;
  height: number;
  /** The top of the y scale (to share one scale between charts); default: from the counts. */
  max?: number;
  /** Axes: a labelled top gridline, the baseline and the first and last days. */
  axes?: boolean;
  label: string;
}

/** Reads per day as a wave, each day's count in its tooltip. Static SVG; hover is CSS. */
export function readsChart(r: Reads, o: ChartOpts): Html {
  const top = niceMax(o.max ?? Math.max(1, ...r.counts));
  const left = o.axes ? 4 + 6.2 * String(fmtInt(top)).length : 2;
  const right = o.axes ? 4 : 2;
  const bottom = o.axes ? 16 : 2;
  const topPad = o.axes ? 6 : 2;
  const w = o.width - left - right, h = o.height - topPad - bottom;
  const n = r.counts.length;
  const step = n > 1 ? w / (n - 1) : w;
  const x = (i: number) => left + (n > 1 ? i * step : w / 2);
  const y = (v: number) => topPad + h - (v / top) * h;
  const pts = r.counts.map((v, i) => [x(i), y(v)] as [number, number]);
  const line = wave(pts);
  const base = topPad + h;
  const area = `${line}L${x(n - 1).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z`;
  const days = r.days.map((d, i) => {
    const x0 = Math.max(left, x(i) - step / 2), x1 = Math.min(left + w, x(i) + step / 2);
    const v = r.counts[i];
    return `<g class="rc-day"><title>${shortDay(d)}: ${fmtInt(v)} read${v === 1 ? "" : "s"}</title><rect x="${x0.toFixed(1)}" y="0" width="${Math.max(1, x1 - x0).toFixed(1)}" height="${base}" fill="transparent"/><line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${topPad}" y2="${base}"/><circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${o.axes ? 2.8 : 2}"/></g>`;
  });
  const axes = o.axes
    ? `<line class="rc-grid" x1="${left}" x2="${left + w}" y1="${topPad}" y2="${topPad}"/><line class="rc-base" x1="${left}" x2="${left + w}" y1="${base}" y2="${base}"/>` +
      `<text x="${left - 4}" y="${topPad + 3.5}" text-anchor="end">${fmtInt(top)}</text><text x="${left - 4}" y="${base + 3.5}" text-anchor="end">0</text>` +
      `<text x="${left}" y="${o.height - 2}">${shortDay(r.days[0])}</text>` +
      (n > 1 ? `<text x="${left + w}" y="${o.height - 2}" text-anchor="end">${shortDay(r.days[n - 1])}</text>` : "")
    : "";
  return html`<svg class="reads-chart${o.axes ? "" : " spark"}" viewBox="0 0 ${o.width} ${o.height}" width="${o.width}" height="${o.height}" role="img" aria-label="${o.label}">${raw(
    `${axes}<path class="rc-area" d="${area}"/><path class="rc-line" d="${line}"/>${days.join("")}`,
  )}</svg>`;
}

/** The paper page's block: the total, then the chart; what it counts is in the tooltip. */
export function readsBlock(r: Reads): Html {
  const tip = `AI assistants reading for someone, ${shortDay(r.days[0])} to ${shortDay(r.days[r.days.length - 1])}: ${agentSplit(r)}. ` +
    "Each address once a day. Best effort: crawlers left out.";
  return html`<div class="ai-reads">
      <a class="ai-reads-head" href="/popular"><strong>${fmtInt(r.total)}</strong> AI reads</a><span class="help-q" tabindex="0" role="note" aria-label="${tip}" data-tip="${tip}">?</span>
      ${readsChart(r, { width: 260, height: 78, axes: true, label: `AI reads per day: ${fmtInt(r.total)} in all` })}
    </div>`;
}

// ---------------------------------------------------------------------------- /popular

const PER_PAGE = 20;
const WINDOWS: Array<[number, string]> = [[7, "Week"], [30, "Month"], [CHART_DAYS, "3 months"]];

/** /popular: papers most read by AI assistants, each with its wave on one shared scale. */
export async function popularPage(env: Env, url: URL): Promise<Response> {
  const asked = Number(url.searchParams.get("days"));
  const days = WINDOWS.some(([d]) => d === asked) ? asked : 30;
  const pageNo = Math.max(1, Math.min(1000, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
  let ranked: Array<{ id: string; n: number }> = [];
  try {
    ranked = await ranking(env, days);
  } catch (e) {
    console.error("ai reads ranking", e instanceof Error ? e.message : String(e));
  }
  const pages = Math.max(1, Math.ceil(ranked.length / PER_PAGE));
  const shown = ranked.slice((pageNo - 1) * PER_PAGE, pageNo * PER_PAGE);
  const ids = shown.map((r) => r.id);
  const [papers, reads] = ids.length
    ? await Promise.all([
        env.DB.prepare(`SELECT id, title, authors, withdrawn FROM papers WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`)
          .bind(...ids)
          .all<{ id: string; title: string | null; authors: string; withdrawn: number }>()
          .then((r) => new Map(r.results.map((p) => [p.id, p]))),
        readsOf(env, ids, days),
      ])
    : [new Map<string, { id: string; title: string | null; authors: string; withdrawn: number }>(), new Map<string, Reads>()];
  const max = Math.max(1, ...[...reads.values()].flatMap((r) => r.counts));
  const href = (o: { days?: number; page?: number }) => {
    const q = new URLSearchParams();
    const d = o.days ?? days;
    if (d !== 30) q.set("days", String(d));
    if ((o.page ?? 1) > 1) q.set("page", String(o.page));
    const s = q.toString();
    return s ? `/popular?${s}` : "/popular";
  };
  const tip = "Reads by AI assistants (ChatGPT, Claude...) for someone, up to yesterday. Each address counts once a day. Best effort: crawlers are left out, but some may get through.";
  const body = html`<section class="popular-page">
  ${pageTitle(html`Most read by AI<span class="help-q" tabindex="0" role="note" aria-label="${tip}" data-tip="${tip}">?</span>`)}
  ${pills("Period", WINDOWS.map(([d, label]) => ({ href: href({ days: d }), label, current: d === days })))}
  ${!shown.length && html`<p class="mt-3">No reads yet.</p>`}
  ${shown.length > 0 &&
  html`<div class="mt-3">${rows(shown.map((s) => {
    const p = papers.get(s.id);
    const r = reads.get(s.id)!;
    const authors = p ? parseAuthors(p.authors) : [];
    return row(
      html`<a class="result-title tex" href="/${s.id}">${p?.title || "Untitled"}</a>`,
      authors.length ? shortAuthors(authors) : "",
      html`<a class="paperlink" href="/${s.id}">${s.id}</a>${readsChart(r, { width: 96, height: 24, max, label: `AI reads per day of ${s.id}` })}<span class="reads-n" title="${agentSplit(r)}">${fmtInt(s.n)}</span>`,
    );
  }))}</div>`}
  ${pager({
    prev: pageNo > 1 ? href({ page: pageNo - 1 }) : null,
    next: pageNo < pages ? href({ page: pageNo + 1 }) : null,
    at: { page: pageNo, pages },
    label: "Results pages",
  })}
</section>`;
  return page(env, {
    title: "Most read by AI",
    description: "Cryptology papers that AI assistants read most often on Open Cryptology.",
    body,
    canonical: `${siteOrigin(env, url)}/popular`,
    katex: hasTex(...[...papers.values()].map((p) => p.title ?? "")),
    cache: "public, max-age=600",
    width: "list",
  });
}
