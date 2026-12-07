// Reads: how often each ePrint paper's PDF or text is opened, by people and by AI assistants reading
// for someone, as one number. Best effort. popular.ts records one paper_reads row per paper, day and
// address (people only when they came by a link; no crawlers, no unverified "assistants" from
// hosting networks). Once a day is over, the cron counts its rows into paper_daily_reads, kept for
// good (paper_reads keeps 35 days), leaving out assistants that read more than BULK papers from one
// address that day: scripts bulk-downloading (in OpenAI's sandboxes, say). People aren't capped, nor
// is ChatGPT, whose verified addresses are shared by many people. Charts, /popular and the
// homepage read paper_daily_reads, so they run up to yesterday.
import { parseAuthors, type Env } from "./db";
import { html, raw, type Html } from "./html";
import { hasTex, page } from "./layout";
import { siteOrigin } from "./seo";
import { pageTitle, pager, pills, row, rows, shortAuthors } from "./ui";

/** The first day reads were recorded. */
export const SINCE = "2026-11-27";
/** Days a chart covers at most. */
export const CHART_DAYS = 90;
/** More papers than this from one assistant address in a day is bulk downloading. */
export const BULK = 20;

const DAY_MS = 86400e3;
export const isoDay = (offset = 0, now = Date.now()): string => new Date(now + offset * DAY_MS).toISOString().slice(0, 10);

/** The days from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** Days from..to, both included (YYYY-MM-DD). */
export interface Period {
  from: string;
  to: string;
}

/** The days a chart or ranking of the last `days` days covers: up to yesterday, never before SINCE. */
export function span(days: number, now = Date.now()): Period {
  const from = isoDay(-days, now);
  return { from: from < SINCE ? SINCE : from, to: isoDay(-1, now) };
}

// ---------------------------------------------------------------------------- counting (cron)

/** Counts finished days of paper_reads into paper_daily_reads: yesterday again (late writes) and
 *  any day of the last 35 not counted yet. Returns the days counted. */
export async function countReads(env: Env, now = Date.now()): Promise<string[]> {
  const yesterday = isoDay(-1, now);
  if (yesterday < SINCE) return [];
  const first = isoDay(-35, now) < SINCE ? SINCE : isoDay(-35, now);
  const candidates = daysBetween(first, isoDay(-2, now));
  // days with reads and no counts yet (one indexed lookup each)
  const state = candidates.length
    ? await env.DB.batch(candidates.map((d) => env.DB.prepare(
        "SELECT EXISTS (SELECT 1 FROM paper_daily_reads WHERE day = ?1) AS done, EXISTS (SELECT 1 FROM paper_reads WHERE day = ?1) AS reads",
      ).bind(d)))
    : [];
  const days = [...candidates.filter((_, i) => {
    const s = state[i].results[0] as { done: number; reads: number };
    return !s.done && s.reads;
  }), yesterday];
  await env.DB.batch(days.flatMap((d) => [
    env.DB.prepare("DELETE FROM paper_daily_reads WHERE day = ?1").bind(d),
    env.DB.prepare(
      `INSERT INTO paper_daily_reads (paper_id, day, people, ai)
       SELECT paper_id, day, SUM(client = 'person'), SUM(client != 'person') FROM paper_reads
       WHERE day = ?1 AND (client IN ('person', 'chatgpt') OR reader NOT IN (SELECT reader FROM paper_reads WHERE day = ?1 AND client NOT IN ('person', 'chatgpt') GROUP BY reader HAVING COUNT(*) > ?2))
       GROUP BY paper_id`,
    ).bind(d, BULK),
  ]));
  return days;
}

// ---------------------------------------------------------------------------- reading

export interface Reads {
  /** One count per day. */
  days: string[];
  counts: number[];
  total: number;
  /** Of the total, by AI assistants. */
  ai: number;
}

/** Daily reads of each paper in `ids` over the last `days` days (see span). */
export async function readsOf(env: Env, ids: string[], days = CHART_DAYS, now = Date.now()): Promise<Map<string, Reads>> {
  const out = new Map<string, Reads>();
  if (!ids.length) return out;
  const { from, to } = span(days, now);
  const all = from <= to ? daysBetween(from, to) : [];
  const at = new Map(all.map((d, i) => [d, i]));
  for (const id of ids) out.set(id, { days: all, counts: all.map(() => 0), total: 0, ai: 0 });
  if (!all.length) return out;
  const { results } = await env.DB.prepare(
    `SELECT paper_id, day, people, ai FROM paper_daily_reads WHERE paper_id IN (${ids.map((_, i) => `?${i + 3}`).join(",")}) AND day >= ?1 AND day <= ?2`,
  )
    .bind(from, to, ...ids)
    .all<{ paper_id: string; day: string; people: number; ai: number }>();
  for (const r of results) {
    const o = out.get(r.paper_id);
    const i = at.get(r.day);
    if (!o || i === undefined) continue;
    o.counts[i] += r.people + r.ai;
    o.total += r.people + r.ai;
    o.ai += r.ai;
  }
  return out;
}

/** One paper's reads, or null when there are none (or the table isn't there yet). */
export async function paperReads(env: Env, id: string): Promise<Reads | null> {
  try {
    const r = (await readsOf(env, [id])).get(id)!;
    return r.total > 0 ? r : null;
  } catch (e) {
    console.error("reads", e instanceof Error ? e.message : String(e));
    return null;
  }
}

// The ranking for /popular, per period, kept a few minutes per isolate.
const RANK_MAX = 500;
const rankCache = new Map<number, { at: number; rows: Array<{ id: string; n: number }> }>();
export function clearRankCache(): void {
  rankCache.clear();
}

/** The papers read most over the last `days` days, most first (up to 500). */
export async function ranking(env: Env, days: number, now = Date.now()): Promise<Array<{ id: string; n: number }>> {
  const c = rankCache.get(days);
  if (c && now - c.at < 10 * 60e3) return c.rows;
  const { from, to } = span(days, now);
  if (from > to) return [];
  const { results } = await env.DB.prepare(
    `SELECT paper_id AS id, SUM(people + ai) AS n FROM paper_daily_reads WHERE day >= ?1 AND day <= ?2
     GROUP BY paper_id ORDER BY n DESC, paper_id DESC LIMIT ?3`,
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

/** "AI 96% · people 4%" */
export function split(r: Reads): string {
  const ai = Math.round((100 * r.ai) / r.total);
  return ai === 100 ? "all AI" : ai === 0 ? "all people" : `AI ${ai}% · people ${100 - ai}%`;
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
  /** Fill the last this many days darker (the paper page's "this week"). */
  recent?: number;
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
  // the recent days: the same area, darker, from the first of them on
  const recent = o.recent && n > o.recent
    ? `<clipPath id="rc-recent"><rect x="${x(n - o.recent).toFixed(1)}" y="0" width="${(left + w - x(n - o.recent)).toFixed(1)}" height="${base}"/></clipPath><path class="rc-area rc-recent" d="${area}" clip-path="url(#rc-recent)"/>`
    : "";
  const axes = o.axes
    ? `<line class="rc-grid" x1="${left}" x2="${left + w}" y1="${topPad}" y2="${topPad}"/><line class="rc-base" x1="${left}" x2="${left + w}" y1="${base}" y2="${base}"/>` +
      `<text x="${left - 4}" y="${topPad + 3.5}" text-anchor="end">${fmtInt(top)}</text><text x="${left - 4}" y="${base + 3.5}" text-anchor="end">0</text>` +
      `<text x="${left}" y="${o.height - 2}">${shortDay(r.days[0])}</text>` +
      (n > 1 ? `<text x="${left + w}" y="${o.height - 2}" text-anchor="end">${shortDay(r.days[n - 1])}</text>` : "")
    : "";
  return html`<svg class="reads-chart${o.axes ? "" : " spark"}" viewBox="0 0 ${o.width} ${o.height}" width="${o.width}" height="${o.height}" role="img" aria-label="${o.label}">${raw(
    `${axes}<path class="rc-area" d="${area}"/>${recent}<path class="rc-line" d="${line}"/>${days.join("")}`,
  )}</svg>`;
}


const WEEK = 7;

/** The paper page's block: all its reads and this week's, keyed to the chart's light and dark fill
 *  (the AI/people split on hover), then the chart. */
export function readsBlock(r: Reads): Html {
  const week = r.days.length > WEEK ? r.counts.slice(-WEEK).reduce((a, b) => a + b, 0) : null;
  const stat = (n: number, label: string, key: string) =>
    html`<span class="rs"><strong>${fmtInt(n)}</strong><span class="rs-label"><i class="rs-key ${key}"></i>${label}</span></span>`;
  return html`<div class="paper-reads">
      <a class="paper-reads-head" href="/popular" title="${split(r)} · best effort">${stat(r.total, `full-paper read${r.total === 1 ? "" : "s"}`, "all")}${week !== null && stat(week, "this week", "week")}</a>
      ${readsChart(r, { width: 260, height: 78, axes: true, recent: week !== null ? WEEK : undefined, label: `Full-paper reads per day: ${fmtInt(r.total)} since ${shortDay(r.days[0])}${week !== null ? `, ${fmtInt(week)} in the last ${WEEK} days` : ""}` })}
    </div>`;
}

// ---------------------------------------------------------------------------- most read (/popular, homepage)

export interface ReadPaper {
  id: string;
  n: number;
  title: string;
  authors: string[];
  reads: Reads;
}

/** The papers read most over the last `days` days, `limit` from `offset`, each with its daily
 *  reads over at least a week (for the row's wave), and how many are ranked in all. */
export async function mostRead(env: Env, days: number, offset: number, limit: number): Promise<{ count: number; papers: ReadPaper[]; max: number; period: Period }> {
  const period = span(days);
  let ranked: Array<{ id: string; n: number }> = [];
  try {
    ranked = await ranking(env, days);
  } catch (e) {
    console.error("reads ranking", e instanceof Error ? e.message : String(e));
    return { count: 0, papers: [], max: 1, period };
  }
  const shown = ranked.slice(offset, offset + limit);
  if (!shown.length) return { count: ranked.length, papers: [], max: 1, period };
  const ids = shown.map((r) => r.id);
  const [meta, reads] = await Promise.all([
    env.DB.prepare(`SELECT id, title, authors FROM papers WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) AND withdrawn = 0 AND title IS NOT NULL`)
      .bind(...ids)
      .all<{ id: string; title: string; authors: string }>()
      .then((r) => new Map(r.results.map((p) => [p.id, p]))),
    readsOf(env, ids, Math.max(days, ROW_CHART_DAYS)),
  ]);
  const papers = shown.flatMap((s) => {
    const p = meta.get(s.id);
    return p ? [{ id: s.id, n: s.n, title: p.title, authors: parseAuthors(p.authors), reads: reads.get(s.id)! }] : [];
  });
  return { count: ranked.length, papers, max: Math.max(1, ...papers.flatMap((p) => p.reads.counts)), period };
}

/** A list row for a read paper: title and authors, then its id, its wave and its reads. */
export function readRow(p: ReadPaper, max: number, period: Period, o: { hidden?: boolean } = {}): Html {
  const when = period.from === period.to ? shortDay(period.to) : `${shortDay(period.from)} – ${shortDay(period.to)}`;
  // the AI/people split is over the wave's days: say it only when those are the period's
  const ai = p.reads.total && p.reads.days[0] === period.from ? ` · ${split(p.reads)}` : "";
  return row(
    html`<a class="result-title tex" href="/${p.id}">${p.title}</a>`,
    p.authors.length ? shortAuthors(p.authors) : "",
    html`<a class="paperlink" href="/${p.id}">${p.id}</a>${readsChart(p.reads, { width: 96, height: 24, max, label: `Reads per day of ${p.id}` })}<span class="reads-n" title="${fmtInt(p.n)} full-paper read${p.n === 1 ? "" : "s"}, ${when}${ai}">${fmtInt(p.n)}</span>`,
    o,
  );
}

const PER_PAGE = 20;
// Reads were first recorded on Nov 27, 2026: add Month (30) and longer once there is that much.
const PERIODS: Array<[number, string]> = [[1, "Day"], [7, "Week"]];
const DEFAULT_PERIOD = 7;
/** Each row's wave covers at least this many days, so a one-day ranking still shows a trend. */
const ROW_CHART_DAYS = 7;

/** /popular: the papers read most, each with its wave on one shared scale. */
export async function popularPage(env: Env, url: URL): Promise<Response> {
  const asked = Number(url.searchParams.get("days"));
  const days = PERIODS.some(([d]) => d === asked) ? asked : DEFAULT_PERIOD;
  const pageNo = Math.max(1, Math.min(1000, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
  const { count, papers, max, period } = await mostRead(env, days, (pageNo - 1) * PER_PAGE, PER_PAGE);
  const pages = Math.max(1, Math.ceil(count / PER_PAGE));
  const href = (o: { days?: number; page?: number }) => {
    const q = new URLSearchParams();
    const d = o.days ?? days;
    if (d !== DEFAULT_PERIOD) q.set("days", String(d));
    if ((o.page ?? 1) > 1) q.set("page", String(o.page));
    const s = q.toString();
    return s ? `/popular?${s}` : "/popular";
  };
  const body = html`<section class="popular-page">
  ${pageTitle("Most read")}
  ${pills("Period", PERIODS.map(([d, label]) => ({ href: href({ days: d }), label, current: d === days })))}
  ${!papers.length && html`<p class="mt-3">No reads yet.</p>`}
  ${papers.length > 0 && html`<div class="mt-3">${rows(papers.map((p) => readRow(p, max, period)))}</div>`}
  ${pager({
    prev: pageNo > 1 ? href({ page: pageNo - 1 }) : null,
    next: pageNo < pages ? href({ page: pageNo + 1 }) : null,
    at: { page: pageNo, pages },
    label: "Results pages",
  })}
</section>`;
  return page(env, {
    title: "Most read",
    description: "The cryptology papers read most on Open Cryptology, by people and by AI assistants.",
    body,
    canonical: `${siteOrigin(env, url)}/popular`,
    katex: hasTex(...papers.map((p) => p.title)),
    cache: "public, max-age=600",
    width: "list",
  });
}
