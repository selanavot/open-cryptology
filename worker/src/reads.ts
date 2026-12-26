// Reads: how often the PDF or text of each ePrint paper and original manuscript is opened, by people and by AI assistants reading
// for someone, as one number. Best effort. popular.ts records a read_events row each time an
// address reads a paper, once per 24 hours (people only when they came by a link; no crawlers, no
// unverified "assistants" from hosting networks). Every hour the cron counts the rows into
// paper_hourly_reads, kept for good (read_events keeps 35 days), leaving out assistants that read
// more than BULK papers from one address in a day (UTC): scripts bulk-downloading (in OpenAI's
// sandboxes, say). People aren't capped, nor is ChatGPT, whose verified addresses are shared by many
// people. Charts, /popular and the homepage count in 24-hour windows ending at the top of the
// current hour, so they are never more than an hour behind and never show a partial day.
import { listCounts } from "./counts";
import { parseAuthors, type Env } from "./db";
import { html, raw, type Html } from "./html";
import { hasTex, page } from "./layout";
import { siteOrigin } from "./seo";
import { pageTitle, pager, paperCounts, pills, row, rows, shortAuthors, type PaperCounts } from "./ui";

/** The first day reads were recorded. */
export const SINCE = "2026-11-27";
/** 24-hour windows a chart covers at most. */
export const CHART_WINDOWS = 90;
const WEEK = 7;
/** The cron that counts reads, as in wrangler.jsonc: every hour, just after it ends. */
export const READS_CRON = "2 * * * *";
/** More papers than this from one assistant address in a day is bulk downloading. */
export const BULK = 20;

const HOUR_MS = 3600e3;
export const DAY_MS = 86400e3;
export const isoDay = (offset = 0, now = Date.now()): string => new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
/** An hour's bucket: "2026-12-07T17" (UTC). */
export const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13);

/** The days from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** Where windows end: the top of the current hour (the hour under way isn't counted yet). */
export const windowsEnd = (now = Date.now()): number => Math.floor(now / HOUR_MS) * HOUR_MS;

/** The 24-hour windows of the last `n` that start on or after SINCE, oldest first, by their end. */
export function windows(n: number, now = Date.now()): number[] {
  const end = windowsEnd(now);
  const k = Math.min(n, Math.floor((end - Date.parse(`${SINCE}T00:00:00Z`)) / DAY_MS));
  return Array.from({ length: Math.max(0, k) }, (_, i) => end - (k - 1 - i) * DAY_MS);
}

// ---------------------------------------------------------------------------- counting (cron)

const ALWAYS = "client IN ('person', 'chatgpt')";
/** A day's reads that count (?1 the day, ?2 the next, ?3 BULK), by paper and hour. */
const COUNTED = `FROM read_events WHERE at >= ?1 AND at < ?2 AND (${ALWAYS} OR reader NOT IN (
    SELECT reader FROM read_events WHERE at >= ?1 AND at < ?2 AND NOT ${ALWAYS} GROUP BY reader HAVING COUNT(*) > ?3))`;
/** Counts one day of read_events into paper_hourly_reads, writing only what changed. */
export const COUNT_DAY = [
  `DELETE FROM paper_hourly_reads WHERE hour >= ?1 AND hour < ?2 AND (paper_id, hour) NOT IN (SELECT paper_id, substr(at, 1, 13) ${COUNTED})`,
  `INSERT INTO paper_hourly_reads (paper_id, hour, people, ai)
   SELECT paper_id, substr(at, 1, 13) AS h, SUM(client = 'person'), SUM(client != 'person') ${COUNTED}
   GROUP BY paper_id, h
   ON CONFLICT (paper_id, hour) DO UPDATE SET people = excluded.people, ai = excluded.ai
   WHERE people != excluded.people OR ai != excluded.ai`,
];

/** Counts read_events into paper_hourly_reads: today and yesterday again (a busy address can turn
 *  out to be bulk downloading later in its day), and any day of the last 35 not counted yet.
 *  Returns the days counted. */
export async function countReads(env: Env, now = Date.now()): Promise<string[]> {
  const today = isoDay(0, now);
  if (today < SINCE) return [];
  const first = isoDay(-35, now) < SINCE ? SINCE : isoDay(-35, now);
  const candidates = isoDay(-2, now) >= first ? daysBetween(first, isoDay(-2, now)) : [];
  // days with reads and no counts yet (indexed lookups)
  const state = candidates.length
    ? await env.DB.batch(candidates.map((d) => env.DB.prepare(
        "SELECT EXISTS (SELECT 1 FROM paper_hourly_reads WHERE hour >= ?1 AND hour < ?2) AS done, EXISTS (SELECT 1 FROM read_events WHERE at >= ?1 AND at < ?2) AS reads",
      ).bind(d, isoDay(1, Date.parse(d)))))
    : [];
  const days = [...candidates.filter((_, i) => {
    const s = state[i].results[0] as { done: number; reads: number };
    return !s.done && s.reads;
  }), ...(isoDay(-1, now) >= SINCE ? [isoDay(-1, now)] : []), today];
  await env.DB.batch(days.flatMap((d) => COUNT_DAY.map((q) => env.DB.prepare(q).bind(d, isoDay(1, Date.parse(d)), BULK))));
  return days;
}

// ---------------------------------------------------------------------------- reading

export interface Reads {
  /** Each 24-hour window by its end (ms), oldest first, and its count. */
  ends: number[];
  counts: number[];
  /** The window the paper arrived in: those before it couldn't hold reads. 0 when it was here already. */
  first: number;
  total: number;
  /** Of the total, by AI assistants. */
  ai: number;
}

/** Reads of each paper in `ids` in the last `n` 24-hour windows (see windows), from the one it
 *  arrived in (our first copy of its PDF, often days after it was submitted), but at least a week. */
export async function readsOf(env: Env, ids: string[], n = CHART_WINDOWS, now = Date.now()): Promise<Map<string, Reads>> {
  const out = new Map<string, Reads>();
  if (!ids.length) return out;
  const ends = windows(n, now);
  for (const id of ids) out.set(id, { ends, counts: ends.map(() => 0), first: 0, total: 0, ai: 0 });
  if (!ends.length) return out;
  const end = ends[ends.length - 1];
  const [{ results }, arrived] = await Promise.all([
    env.DB.prepare(
      `SELECT paper_id, hour, people, ai FROM paper_hourly_reads WHERE paper_id IN (${ids.map((_, i) => `?${i + 3}`).join(",")}) AND hour >= ?1 AND hour < ?2`,
    )
      .bind(hourOf(ends[0] - DAY_MS), hourOf(end), ...ids)
      .all<{ paper_id: string; hour: string; people: number; ai: number }>(),
    env.DB.prepare(
      `SELECT id, COALESCE((SELECT min(added_at) FROM versions WHERE paper_id = papers.id), submitted) AS at FROM papers WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})
       UNION ALL SELECT id, created_at FROM manuscripts WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`,
    )
      .bind(...ids)
      .all<{ id: string; at: string | null }>(),
  ]);
  for (const r of results) {
    const o = out.get(r.paper_id);
    // the window holding this hour, counted back from the last
    const back = Math.floor((end - Date.parse(`${r.hour}:00:00Z`) - 1) / DAY_MS);
    const i = ends.length - 1 - back;
    if (!o || i < 0) continue;
    o.counts[i] += r.people + r.ai;
    o.total += r.people + r.ai;
    o.ai += r.ai;
  }
  for (const { id, at } of arrived.results) {
    const o = out.get(id), start = Date.parse(at ?? "");
    if (!o || !(start > ends[0] - DAY_MS)) continue;
    const i = ends.findIndex((e) => e > start);
    const first = i < 0 ? ends.length - 1 : i;
    const k = Math.max(0, Math.min(first, ends.length - WEEK));
    o.ends = ends.slice(k);
    o.counts = o.counts.slice(k);
    o.first = first - k;
  }
  return out;
}

/** Reads as the API gives them: oldest first, per 24 hours, from the window the paper arrived in;
 *  null when there are none. */
export const readsJson = (r: Reads | null) =>
  r && { total: r.total, ai: r.ai, from: new Date(r.ends[r.first] - DAY_MS).toISOString(), to: new Date(r.ends[r.ends.length - 1]).toISOString(), per_24h: r.counts.slice(r.first) };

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

/** The papers read most in the last `days` 24-hour windows, most first (up to 500). */
export async function ranking(env: Env, days: number, now = Date.now()): Promise<Array<{ id: string; n: number }>> {
  const c = rankCache.get(days);
  if (c && now - c.at < 10 * 60e3) return c.rows;
  const end = windowsEnd(now);
  const { results } = await env.DB.prepare(
    `SELECT paper_id AS id, SUM(people + ai) AS n FROM paper_hourly_reads WHERE hour >= ?1 AND hour < ?2
     GROUP BY paper_id ORDER BY n DESC, paper_id DESC LIMIT ?3`,
  )
    .bind(hourOf(end - days * DAY_MS), hourOf(end), RANK_MAX)
    .all<{ id: string; n: number }>();
  rankCache.set(days, { at: now, rows: results });
  return results;
}

// ---------------------------------------------------------------------------- charts

const fmtInt = (n: number): string => n.toLocaleString("en-US");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-04" → "Dec 4" */
export const shortDay = (d: string): string => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** The day a window ending at `end` mostly covers: "Dec 7" for one ending Dec 7, 17:00 or Dec 8, 00:00. */
const endDay = (end: number): string => shortDay(new Date(end - 1).toISOString());
/** "24 h to Dec 7, 17:00 UTC" */
const windowName = (end: number): string => `24 h to ${shortDay(new Date(end).toISOString())}, ${new Date(end).toISOString().slice(11, 16)} UTC`;

/** "AI 96% · people 4%" */
export function split(r: Reads): string {
  const ai = Math.round((100 * r.ai) / r.total);
  return ai === 100 ? "all AI" : ai === 0 ? "all people" : `AI ${ai}% · people ${100 - ai}%`;
}

/** The top of a labelled axis: the smallest round number that is at least n, close enough above it
 *  that the tallest day fills at least two thirds of the chart. */
export function niceMax(n: number): number {
  if (n <= 1) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => m * p >= n) ?? 10) * p;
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
  /** Axes: a labelled top gridline, the baseline and the first and last windows' days. */
  axes?: boolean;
  /** Fill the last this many windows darker (the paper page's "this week"). */
  recent?: number;
  /** Calendar week indices preserve the distance between observations. */
  weeks?: number[];
  label: string;
}

/** Reads per 24 hours as a wave, each window's count in its tooltip; before the paper arrived
 *  the line is grey, at zero. Static SVG; hover is CSS. */
export function readsChart(r: Reads, o: ChartOpts): Html {
  return activityChart(r, o, "reads");
}

/** Daily reads and weekly citation totals share the axes, hover targets and recent-period fill.
 *  Use steps for consecutive citation snapshots and a straight line over missing weeks. */
export function activityChart(r: Pick<Reads, "ends" | "counts" | "first">, o: ChartOpts, kind: "reads" | "citations"): Html {
  const citations = kind === "citations";
  const weeks = o.weeks;
  const firstYear = new Date(r.ends[0]).getUTCFullYear();
  const showYear = citations && firstYear !== new Date(r.ends.at(-1)!).getUTCFullYear();
  const day = (end: number) => {
    if (!citations) return endDay(end);
    const iso = new Date(end).toISOString();
    return shortDay(iso) + (showYear ? ", " + iso.slice(0, 4) : "");
  };
  const peak = Math.max(1, ...r.counts);
  // each chart has its own scale: on one shared by a list, a single busy paper flattens all the others
  const top = o.axes ? niceMax(peak) : peak;
  const left = o.axes ? 4 + 6.2 * String(fmtInt(top)).length : 2;
  const right = o.axes ? 4 : 2;
  const bottom = o.axes ? 16 : 2;
  const topPad = o.axes ? 6 : 2;
  const w = o.width - left - right, h = o.height - topPad - bottom;
  const n = r.counts.length;
  const offset = (i: number) => weeks ? weeks[i] - weeks[0] : i;
  const span = offset(n - 1);
  const step = span ? w / span : w;
  const x = (i: number) => left + (span ? offset(i) * step : w / 2);
  const y = (v: number) => topPad + h - (v / top) * h;
  const pts = r.counts.map((v, i) => [x(i), y(v)] as [number, number]);
  // the wave rises from the end of the last window before the paper arrived
  const from = Math.max(0, r.first - 1);
  const base = topPad + h;
  const line = citations
    ? pts.map(([px, py], i) => {
        const point = `${px.toFixed(1)},${py.toFixed(1)}`;
        if (!i) return `M${point}`;
        if (offset(i) - offset(i - 1) > 1) return `L${point}`;
        return `H${px.toFixed(1)}V${py.toFixed(1)}`;
      }).join("")
    : wave(pts.slice(from));
  const area = `${line}L${x(n - 1).toFixed(1)},${base}L${x(from).toFixed(1)},${base}Z`;
  const before = r.first > 0
    ? `<path class="rc-line rc-before" d="M${x(0).toFixed(1)},${base}H${x(from).toFixed(1)}"/>`
    : "";
  // List sparklines can cover hundreds of weeks. One tooltip and an endpoint
  // keep them small, including the single-observation case.
  const compact = citations && !o.axes;
  const days = compact ? [] : r.ends.map((end, i) => {
    if (i < r.first) return "";
    const x0 = Math.max(left, x(i) - step / 2), x1 = Math.min(left + w, x(i) + step / 2);
    const v = r.counts[i];
    const when = citations ? new Date(end).toISOString().slice(0, 10) : windowName(end);
    const unit = citations ? "citation" : "read";
    // A dense series needs one hover target per real observation, with no marks in the gaps.
    if (citations && span > 25 && i > 0 && i < n - 1) {
      return `<rect class="rc-hit" x="${x0.toFixed(1)}" width="${(x1 - x0).toFixed(1)}" height="${base}"><title>${when}: ${fmtInt(v)} ${unit}${v === 1 ? "" : "s"}</title></rect>`;
    }
    return `<g class="rc-day"><title>${when}: ${fmtInt(v)} ${unit}${v === 1 ? "" : "s"}</title><rect x="${x0.toFixed(1)}" y="0" width="${Math.max(1, x1 - x0).toFixed(1)}" height="${base}" fill="transparent"/><line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${topPad}" y2="${base}"/><circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${o.axes ? 2.8 : 2}"/></g>`;
  });
  // the recent days: the same area, darker, from the first of them on
  const clipId = citations ? "rc-citations-recent" : "rc-recent";
  const recent = o.recent && n > o.recent
    ? `<clipPath id="${clipId}"><rect x="${x(n - o.recent).toFixed(1)}" y="0" width="${(left + w - x(n - o.recent)).toFixed(1)}" height="${base}"/></clipPath><path class="rc-area rc-recent" d="${area}" clip-path="url(#${clipId})"/>`
    : "";
  const axes = o.axes
    ? `<line class="rc-grid" x1="${left}" x2="${left + w}" y1="${topPad}" y2="${topPad}"/><line class="rc-base" x1="${left}" x2="${left + w}" y1="${base}" y2="${base}"/>` +
      `<text x="${left - 4}" y="${topPad + 3.5}" text-anchor="end">${fmtInt(top)}</text><text x="${left - 4}" y="${base + 3.5}" text-anchor="end">0</text>` +
      `<text x="${x(0).toFixed(1)}" y="${o.height - 2}" text-anchor="${n === 1 ? "middle" : "start"}">${day(r.ends[0])}</text>` +
      (n > 1 ? `<text x="${left + w}" y="${o.height - 2}" text-anchor="end">${day(r.ends[n - 1])}</text>` : "")
    : "";
  // A lone citation snapshot has a date and a total, but no trend or area.
  const paths = citations && n === 1 ? "" : `${before}<path class="rc-area" d="${area}"/>${recent}<path class="rc-line" d="${line}"/>`;
  return html`<svg class="reads-chart${o.axes ? "" : " spark"}${citations && span > 25 ? " rc-dense" : ""}" viewBox="0 0 ${o.width} ${o.height}" width="${o.width}" height="${o.height}" role="img" aria-label="${o.label}">${raw(
    `${axes}${paths}${days.join("")}`,
  )}${compact && html`<title>${o.label}</title><circle cx="${x(n - 1).toFixed(1)}" cy="${y(r.counts[n - 1]).toFixed(1)}" r="1.8" fill="var(--link)"/>`}</svg>`;
}

/** The paper page's block: all its reads and the last 7 × 24 hours', keyed to the chart's light and
 *  dark fill (the AI/people split on hover), then the chart. */
export function readsBlock(r: Reads, withCitations = false): Html {
  const week = r.ends.length > WEEK ? r.counts.slice(-WEEK).reduce((a, b) => a + b, 0) : null;
  const stat = (n: number, label: string, key: string) =>
    html`<span class="rs"><strong>${fmtInt(n)}</strong><span class="rs-label"><i class="rs-key ${key}"></i>${label}</span></span>`;
  return html`<div class="paper-reads">
      ${withCitations
        ? html`<div class="metric-key"><a href="/popular" title="${split(r)} · best effort">Daily reads</a>${week !== null && html`<span><i class="rs-key week"></i><strong>${fmtInt(week)}</strong> this week</span>`}</div>`
        : html`<a class="paper-reads-head" href="/popular" title="${split(r)} · best effort">${stat(r.total, `full-paper read${r.total === 1 ? "" : "s"}`, "all")}${week !== null && stat(week, "this week", "week")}</a>`}
      ${readsChart(r, { width: 260, height: 78, axes: true, recent: week !== null ? WEEK : undefined, label: `Full-paper reads per 24 hours: ${fmtInt(r.total)} since ${endDay(r.ends[r.first] - DAY_MS)}${week !== null ? `, ${fmtInt(week)} in the last ${WEEK} days` : ""}` })}
    </div>`;
}

// ---------------------------------------------------------------------------- most read (/popular, homepage)

export interface ReadPaper {
  id: string;
  n: number;
  title: string;
  authors: string[];
  reads: Reads;
  counts?: PaperCounts;
}

/** The papers read most in the last `days` × 24 hours, `limit` from `offset`, each with its reads
 *  per 24 hours over at least a week (for the row's wave), and how many are ranked in all. */
export async function mostRead(env: Env, days: number, offset: number, limit: number): Promise<{ count: number; papers: ReadPaper[]; period: number }> {
  const period = days;
  let ranked: Array<{ id: string; n: number }> = [];
  try {
    ranked = await ranking(env, days);
  } catch (e) {
    console.error("reads ranking", e instanceof Error ? e.message : String(e));
    return { count: 0, papers: [], period };
  }
  const shown = ranked.slice(offset, offset + limit);
  if (!shown.length) return { count: ranked.length, papers: [], period };
  const ids = shown.map((r) => r.id);
  const [meta, reads, counts] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, authors FROM papers WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) AND withdrawn = 0 AND title IS NOT NULL
       UNION ALL SELECT m.id, v.title, v.authors FROM manuscripts m
         JOIN manuscript_versions v ON v.manuscript_id = m.id AND v.v = (SELECT MAX(v) FROM manuscript_versions WHERE manuscript_id = m.id)
        WHERE m.id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) AND m.withdrawn_at IS NULL AND m.removed_at IS NULL`,
    )
      .bind(...ids)
      .all<{ id: string; title: string; authors: string }>()
      .then((r) => new Map(r.results.map((p) => [p.id, p]))),
    readsOf(env, ids, Math.max(days, ROW_CHART_DAYS)),
    listCounts(env, ids),
  ]);
  const papers = shown.flatMap((s) => {
    const p = meta.get(s.id);
    return p ? [{ id: s.id, n: s.n, title: p.title, authors: parseAuthors(p.authors), reads: reads.get(s.id)!, counts: counts(s.id) }] : [];
  });
  return { count: ranked.length, papers, period };
}

/** A list row for a read paper: title and authors, then its id, its wave (scaled to its own peak)
 *  and its reads. */
export function readRow(p: ReadPaper, days: number, o: { hidden?: boolean } = {}): Html {
  const when = days === 1 ? "last 24 h" : `last ${days} days`;
  // the AI/people split is over the wave's windows: say it only when those are the period's
  const ai = p.reads.total && p.reads.ends.length <= days ? ` · ${split(p.reads)}` : "";
  const chart = readsChart(p.reads, { width: 96, height: 24, label: `Reads per 24 hours of ${p.id}` });
  return metricRow(p, chart, fmtInt(p.n), `${fmtInt(p.n)} full-paper read${p.n === 1 ? "" : "s"}, ${when}${ai}`, o);
}

/** Shared by read and citation rankings. */
export function metricRow(p: Pick<ReadPaper, "id" | "title" | "authors" | "counts">, chart: Html, value: string, label: string, o: { hidden?: boolean }): Html {
  return row(
    html`<a class="result-title tex" href="/${p.id}">${p.title}</a>`,
    p.authors.length ? shortAuthors(p.authors) : "",
    html`<a class="paperlink" href="/${p.id}">${p.id}</a>${chart}<span class="reads-n" title="${label}">${value}</span>`,
    { ...o, corner: paperCounts(p.id, p.counts), cls: "read-row" },
  );
}

const PER_PAGE = 20;
// In 24-hour windows. Reads were first recorded on Nov 27, 2026: add Month (30) and longer once there is that much.
export const PERIODS: Array<[number, string]> = [[1, "Day"], [7, "Week"]];
export const DEFAULT_PERIOD = 7;
/** The period ?days= asks for, else `fallback`. */
export function periodOf(url: URL, fallback = DEFAULT_PERIOD): number {
  const asked = Number(url.searchParams.get("days"));
  return PERIODS.some(([d]) => d === asked) ? asked : fallback;
}
/** Each row's wave covers at least this many windows, so a one-day ranking still shows a trend. */
const ROW_CHART_DAYS = 7;

/** /popular: the papers read most, each with its wave. */
export async function popularPage(env: Env, url: URL): Promise<Response> {
  const days = periodOf(url);
  const pageNo = Math.max(1, Math.min(1000, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
  const { count, papers, period } = await mostRead(env, days, (pageNo - 1) * PER_PAGE, PER_PAGE);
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
  ${papers.length > 0 && html`<div class="mt-3">${rows(papers.map((p) => readRow(p, period)))}</div>`}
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
