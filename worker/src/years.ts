// Papers by year: the homepage card and the year pages (/YYYY). Each year page shows how much of
// the year we have as squares, then lists every paper of the year; it is also how crawlers reach
// the paper pages (search is noindex).
//
// A paper counts as missing while it has no mirrored PDF and no upload waiting for review.
// Withdrawn papers count too: ePrint no longer offers them, but a saved copy can be uploaded.
//
// Coverage is shown as squares: one tile per year, filled in green up to the share of its papers we
// have up to date, then yellow for those that may be outdated, and its percentage counts the green
// ones only; and one small square per paper of a year (green = PDF here, grey = missing, yellow =
// may be outdated (ePrint changed the paper after our copy was captured), blue = upload in review;
// grey and yellow ones link to the upload box).
import { listCounts } from "./counts";
import { canonicalId, parseAuthors, search, toFtsQuery, type Env } from "./db";
import { esc, html, raw, type Html } from "./html";
import { pageTitle, pager, paperRow, pills, rows as rowsList, type PaperCounts } from "./ui";
import { card, hasTex, messagePage, page } from "./layout";
import { fmtInt } from "./pages";
import { ogImage, siteOrigin } from "./seo";

export const PENDING = `EXISTS (SELECT 1 FROM uploads u WHERE u.paper_id = papers.id AND u.status = 'pending')`;
/** We have a PDF, but ePrint changed the paper after it was captured (papers.pdf_maybe_stale, set
 *  by the harvest): a newer version may exist. Withdrawn papers are never "outdated". */
export const STALE = `(pdf_key IS NOT NULL AND pdf_maybe_stale = 1 AND withdrawn = 0)`;

// ---------------------------------------------------------------------------- data

/** All papers of one year: how many have a PDF here, how many wait for review, how many of the
 *  missing ones were withdrawn (ePrint no longer offers those; only a saved copy fills them), and
 *  how many we have but may be outdated (counted in `have` too; none with an upload in review). */
export interface YearStat {
  year: number;
  total: number;
  have: number;
  pending: number;
  gone: number;
  outdated: number;
}
const missingOf = (y: YearStat) => y.total - y.have - y.pending;

/** One paper of a year's grid. `title` is only selected for the papers that ask for an upload
 *  (the tooltip). `pending`: an upload waits for review (for a missing or an outdated PDF). */
interface Cell {
  num: number;
  have: number;
  pending: number;
  outdated: number;
  withdrawn: number;
  title: string | null;
  /** visible comments, counted as the Discussion heading counts them */
  comments: number;
}

/** Small JSON results kept in the colo's cache for a few minutes, so the homepage doesn't scan
 *  every paper on each view. Falls back to computing when the Cache API isn't there. */
export async function cached<T>(origin: string, key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const req = new Request(`${origin}/__cache/missing/${key}`);
  try {
    const hit = await caches.default.match(req);
    if (hit) return (await hit.json()) as T;
  } catch {
    /* no cache: compute */
  }
  const v = await fn();
  try {
    await caches.default.put(
      req,
      new Response(JSON.stringify(v), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttl}` } }),
    );
  } catch {
    /* ignore */
  }
  return v;
}

/** Drop the cached counts after a paper's PDF or upload state changes, so this colo's homepage and
 *  year pages show it on the next view (other colos catch up within the 5-minute TTL). */
export async function coverageChanged(origin: string, paperId: string): Promise<void> {
  const year = paperId.slice(0, 4);
  try {
    await Promise.all(
      [YEARS_KEY, `${CELLS_KEY}-${year}`].map((k) => caches.default.delete(new Request(`${origin}/__cache/missing/${k}`))),
    );
  } catch {
    /* no cache */
  }
}
const YEARS_KEY = "years-v5";
const CELLS_KEY = "cells-v6";

/** A year's counts from its (fresh) cells, the same way yearStats counts them. */
function statOf(year: number, cells: Cell[]): YearStat {
  const s = { year, total: cells.length, have: 0, pending: 0, gone: 0, outdated: 0 };
  for (const c of cells) {
    if (c.have) {
      s.have++;
      if (c.outdated) s.outdated++;
    } else if (c.pending) s.pending++;
    else if (c.withdrawn) s.gone++;
  }
  return s;
}

export async function yearStats(env: Env, origin: string): Promise<YearStat[]> {
  return cached(origin, YEARS_KEY, 300, async () => {
    const r = await env.DB.prepare(
      `SELECT year, count(*) AS total, sum(pdf_key IS NOT NULL) AS have,
         sum(pdf_key IS NULL AND ${PENDING}) AS pending,
         sum(pdf_key IS NULL AND withdrawn = 1 AND NOT ${PENDING}) AS gone,
         sum(${STALE} AND NOT ${PENDING}) AS outdated
       FROM papers GROUP BY year ORDER BY year DESC`,
    ).all<YearStat>();
    return (r.results ?? []).map((y) => ({
      year: y.year,
      total: Number(y.total),
      have: Number(y.have),
      pending: Number(y.pending),
      gone: Number(y.gone),
      outdated: Number(y.outdated),
    }));
  });
}

/** Comment counts of one year's papers (?2 to ?3 bounds its ids), for a LEFT JOIN as `c`. */
const COMMENTS = `(SELECT target, count(*) AS n FROM comments
  WHERE target >= ?2 AND target < ?3 AND state = 'visible' AND (event IS NULL OR body != '') GROUP BY target) c ON c.target = papers.id`;
const idBounds = (year: number) => [`${year}/`, `${year}0`] as const;

async function yearCells(env: Env, year: number): Promise<Cell[]> {
  const r = await env.DB.prepare(
    `SELECT num, pdf_key IS NOT NULL AS have, withdrawn,
       ((pdf_key IS NULL OR ${STALE}) AND ${PENDING}) AS pending,
       (${STALE} AND NOT ${PENDING}) AS outdated,
       CASE WHEN pdf_key IS NULL OR ${STALE} THEN title END AS title, coalesce(c.n, 0) AS comments
     FROM papers LEFT JOIN ${COMMENTS} WHERE year = ?1 ORDER BY num`,
  )
    .bind(year, ...idBounds(year))
    .all<Cell>();
  return r.results ?? [];
}

/** The year to show first: the most recent one with papers still missing (`years` is newest first). */
const focusYear = (years: YearStat[]): YearStat | undefined => years.find((y) => missingOf(y) > 0);

// ---------------------------------------------------------------------------- rendering

export const papersWord = (n: number) => `${fmtInt(n)} paper${n === 1 ? "" : "s"}`;
const pct = (have: number, total: number) => (total ? Math.floor((100 * have) / total) : 100);

/** Share of a year's papers as a CSS length for the tile gradient (unrounded, so a sliver still shows). */
const share = (n: number, total: number) => `${total ? ((100 * n) / total).toFixed(2) : 100}%`;

/** A year's tile: of its `total` papers, `cur` fill it in green from the bottom and `fill` (those
 *  included) in green then yellow; the rest stays sand. The label is the green share. `swap` tiles
 *  put their year's grid in the card (app.js) instead of following `href`. */
export interface Tile {
  year: number;
  total: number;
  cur: number;
  fill: number;
  href: string;
  tip: string;
  swap?: boolean;
}

/** `selected` gets the .sel outline; `aria` is its aria-current ("page" on its own year page,
 *  "true" for a card's shown grid). */
export function tiles(ts: Tile[], selected: number | null = null, aria = "page"): Html {
  return html`<div class="year-tiles">${ts.map((t) => {
    const p = pct(t.cur, t.total);
    return html`<a class="year-tile${p === 100 ? " full" : ""}${t.year === selected ? " sel" : ""}" href="${t.href}" data-year="${t.year}"${t.swap ? html` data-grid-year="${t.year}"` : ""} style="--cur:${share(t.cur, t.total)};--fill:${share(t.fill, t.total)}" title="${t.tip}"${t.year === selected ? html` aria-current="${aria}"` : ""}><span class="yt-year">${t.year}</span>${p < 100 ? html`<span class="yt-pct">${t.cur > 0 && p === 0 ? "<1" : p}%</span>` : ""}</a>`;
  })}</div>`;
}

/** One tile per year, filled from the bottom: green for papers with an up-to-date PDF here, then
 *  yellow for those whose PDF may be outdated, sand for the rest. */
function yearTiles(years: YearStat[], selected: number | null = null, aria = "page"): Html {
  return tiles(
    years.map((y) => {
      const m = missingOf(y);
      const tip = `${y.year}: ${fmtInt(y.have)} of ${papersWord(y.total)} have a PDF here${m ? ` · ${fmtInt(m)} missing` : ""}${y.gone ? ` (${fmtInt(y.gone)} withdrawn)` : ""}${y.outdated ? ` · ${fmtInt(y.outdated)} may be outdated` : ""}${y.pending ? ` · ${fmtInt(y.pending)} in review` : ""}`;
      return { year: y.year, total: y.total, cur: y.have - y.outdated, fill: y.have, href: `/${y.year}`, tip };
    }),
    selected,
    aria,
  );
}

/** How deep a square's colour is: none, 1, 2, or 3 and more comments (style.css .paper-grid.talk). */
const level = (comments: number) => Math.min(comments, 3);

/** One square per paper of a year, in number order, each a link to its paper; its colour is deeper
 *  the more comments the paper has. Missing and outdated
 *  papers link to their upload box and are the only ones in the tab order; the rest are hidden from
 *  assistive tech. Built as one string: a year has thousands of cells. The small (homepage) grid keeps
 *  the markup light: no titles in the tooltips. */
function paperGrid(year: number, cells: Cell[], small = false): Html {
  let out = `<div class="paper-grid talk${small ? " small" : ""}">`;
  const hidden = ` tabindex="-1" aria-hidden="true"`;
  for (const c of cells) {
    const id = canonicalId(year, c.num);
    const n = level(c.comments);
    let state = "";
    let href = `/${id}`;
    let what = "";
    let attrs = "";
    let title = "";
    if (c.pending) {
      state = "p";
      what = " · upload in review";
      title = c.title ?? "";
      if (small) attrs = hidden;
    } else if (c.outdated) {
      state = "o";
      href += "#upload";
      what = small ? " · may be outdated" : " · may be outdated: ePrint changed it after our copy";
      title = c.title ?? "";
    } else if (c.have) {
      what = !small && c.withdrawn ? " · withdrawn" : "";
      attrs = hidden;
    } else {
      state = "m";
      href += "#upload";
      what = ` · ${c.withdrawn ? "withdrawn, " : ""}no PDF yet`;
      title = c.title || (c.withdrawn ? "title unknown" : "Untitled");
    }
    if (c.comments) what += ` · ${c.comments} comment${c.comments === 1 ? "" : "s"}`;
    const cls = [state, n ? `c${n}` : ""].filter(Boolean).join(" ");
    const tip = `${id}${what}${!small && title ? ` · ${title}` : ""}`;
    out += `<a${cls ? ` class="${cls}"` : ""} href="${href}" title="${esc(tip)}"${attrs}></a>`;
  }
  return raw(out + "</div>");
}

const legend = (cells: Cell[]) => {
  const any = (f: (c: Cell) => unknown) => cells.some(f);
  return html`<ul class="grid-legend talk small">
  <li><i></i>PDF here</li>
  <li><i class="m"></i>missing</li>
  ${any((c) => c.outdated) && html`<li><i class="o"></i>may be outdated</li>`}
  ${any((c) => c.pending) && html`<li><i class="p"></i>in review</li>`}
  ${any((c) => c.comments) && html`<li class="scale">fewer <i></i><i class="c1"></i><i class="c2"></i><i class="c3"></i> more comments</li>`}
</ul>`;
};

/** ‹ or › beside what a page or card shows (a year, a paper); hidden, but keeping its place, when
 *  there is nowhere to go. */
export function navArrow(dir: "prev" | "next", to: { href: string; label: string; title: string; attrs?: Html } | null | undefined): Html {
  const svg = html`<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="${dir === "prev" ? "M10 3.5 5.5 8l4.5 4.5" : "M6 3.5 10.5 8 6 12.5"}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return to
    ? html`<a class="grid-nav ${dir}" href="${to.href}"${to.attrs ?? ""} aria-label="${to.label}" title="${to.title}">${svg}</a>`
    : html`<span class="grid-nav ${dir} off" aria-hidden="true">${svg}</span>`;
}

/** A card's year, with arrows to the years beside it, in the tiles' order (`years` is newest
 *  first): ‹ goes to the newer year, › to the older one. Without JS the arrows follow `href`;
 *  app.js swaps in that year's grid instead (the card's .home-grid names where it comes from). */
export function gridHead(years: number[], shown: number, href: (year: number) => string): Html {
  const i = years.indexOf(shown);
  const older = years[i + 1];
  const newer = i > 0 ? years[i - 1] : undefined;
  const to = (y: number | undefined, label: string) => (y ? { href: href(y), label: `${label} (${y})`, title: String(y), attrs: html` data-grid-year="${y}"` } : null);
  return html`<p class="grid-head small mt-3 mb-0">${navArrow("prev", to(newer, "Newer year"))}<strong>${shown}</strong>${navArrow("next", to(older, "Older year"))}</p>`;
}

/** The homepage card's grid of one year (/__grid/YYYY: gridFragment). */
function homeGrid(years: YearStat[], shown: YearStat, cells: Cell[]): Html {
  // The three add up to the year's total: green squares, papers with no PDF yet (an upload in
  // review included), yellow squares.
  const counts = `${fmtInt(shown.have - shown.outdated)} available, ${fmtInt(shown.total - shown.have)} missing, ${fmtInt(shown.outdated)} outdated`;
  return html`<div class="home-grid" data-year="${shown.year}" data-src="/__grid/">
  ${gridHead(years.map((y) => y.year), shown.year, (y) => `/${y}`)}
  <p class="grid-counts small mb-1">${counts}</p>
  ${paperGrid(shown.year, cells, true)}
  ${legend(cells)}
  <p class="mt-2 mb-0"><a href="/${shown.year}">See all papers from ${shown.year} →</a><br><a href="/missing">List of papers that need a PDF →</a></p>
</div>`;
}

const yearCellsCached = (env: Env, origin: string, year: number) =>
  cached(origin, `${CELLS_KEY}-${year}`, 300, () => yearCells(env, year));

/** Homepage side card (its grid starts at the newest year), and the year page to send people who
 *  want to fill gaps to. */
export async function missingCard(env: Env, origin: string): Promise<{ card: Html; tex: boolean; gapsYear: number }> {
  const years = await yearStats(env, origin);
  const total = years.reduce((s, y) => s + y.total, 0);
  const have = years.reduce((s, y) => s + y.have, 0);
  const focus = focusYear(years);
  const shown = years[0];
  const cells = shown ? await yearCellsCached(env, origin, shown.year) : [];
  const content = html`<p class="small mb-2"><strong>${fmtInt(have)} of ${papersWord(total)}</strong> have a PDF here.
    ${focus ? "Can you upload a missing one?" : "No paper is waiting for an upload now. Thank you for helping!"}</p>
  ${yearTiles(years, shown?.year ?? null, "true")}
  ${shown && homeGrid(years, shown, cells)}`;
  return { card: card("ePrint papers by year", content, "home-missing"), tex: false, gapsYear: (focus ?? shown)?.year ?? new Date().getUTCFullYear() };
}

/** /__grid/YYYY: the homepage card's grid for another year (HTML fragment, fetched by app.js). */
export async function gridFragment(env: Env, origin: string, year: number): Promise<Response> {
  const years = await yearStats(env, origin);
  const shown = years.find((y) => y.year === year);
  const headers = { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex" };
  if (!shown) return new Response("No papers from that year\n", { status: 404, headers: { ...headers, "cache-control": "no-store" } });
  const cells = await yearCellsCached(env, origin, year);
  return new Response(homeGrid(years, shown, cells).toString(), { headers: { ...headers, "cache-control": "public, max-age=300" } });
}

/** A year's papers, with what the grid needs. */
interface YearRow extends Cell {
  id: string;
  authors: string;
  submitted: string | null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** Years up to this many papers list them all; bigger ones list a month at a time. */
const LIST_ALL = 300;
const FOUND_PAGE = 100;

/** Each paper's month (1-12). ePrint numbers papers in order of submission, so a paper whose date
 *  is missing or from another year takes the month of the papers before it. */
function monthsOf(year: number, rows: YearRow[]): Map<number, number> {
  const out = new Map<number, number>();
  let m = 1;
  for (const r of rows) {
    if (r.submitted?.startsWith(`${year}-`)) m = Math.max(m, Number(r.submitted.slice(5, 7)) || m);
    out.set(r.num, m);
  }
  return out;
}

/** One paper of the list: title, a few authors, and its id and PDF on the side. */
function yearRow(p: YearRow, counts?: PaperCounts): Html {
  const status = p.pending
    ? "in review"
    : p.outdated
      ? html`<a href="/${p.id}#upload">may be outdated</a>`
      : p.have
        ? html`<a href="/${p.id}.pdf">PDF</a>`
        : html`<a href="/${p.id}#upload">upload a PDF</a>`;
  return paperRow({ id: p.id, title: p.title || "Withdrawn paper", authors: parseAuthors(p.authors), withdrawn: !!p.withdrawn, counts }, status);
}

/** /YYYY: coverage of the year (tiles, squares, each a link to its paper), then its papers: all of
 *  them in a small year, a month at a time (?month=) in a big one, or those matching ?q=. */
export async function yearPage(env: Env, url: URL, year: number): Promise<Response> {
  const [cachedYears, r] = await Promise.all([
    yearStats(env, url.origin),
    env.DB.prepare(
      `SELECT id, num, title, authors, submitted, pdf_key IS NOT NULL AS have, withdrawn,
         ((pdf_key IS NULL OR ${STALE}) AND ${PENDING}) AS pending,
         (${STALE} AND NOT ${PENDING}) AS outdated, coalesce(c.n, 0) AS comments
       FROM papers LEFT JOIN ${COMMENTS} WHERE year = ?1 ORDER BY num`,
    )
      .bind(year, ...idBounds(year))
      .all<YearRow>(),
  ]);
  const rows = r.results ?? [];
  if (!rows.length) {
    return messagePage(env, 404, `No papers from ${year}`, html`<p>The mirror has no papers from ${year}. Pick a year:</p>${yearTiles(cachedYears)}`);
  }
  // The selected year is read fresh; its tile and heading come from the same read, so they agree
  // right after an upload even while the other years come from the cache.
  const sel = statOf(year, rows);
  const years = cachedYears.map((y) => (y.year === year ? sel : y));
  const missing = missingOf(sel);
  // Withdrawn papers we know nothing about have no page worth listing (still a square in the grid).
  const listed = rows.filter((p) => !p.withdrawn || p.title);
  const origin = siteOrigin(env, url);

  // Which papers to list.
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
  const fts = q ? toFtsQuery(q) : "";
  const byMonth = monthsOf(year, rows);
  const counts = new Map<number, number>();
  for (const p of listed) counts.set(byMonth.get(p.num)!, (counts.get(byMonth.get(p.num)!) ?? 0) + 1);
  const monthly = listed.length > LIST_ALL;
  const asked = Number(url.searchParams.get("month"));
  const month = monthly ? (counts.has(asked) ? asked : Math.max(...counts.keys())) : 0;

  let shown: YearRow[];
  let heading: Html | string;
  let more: Html | "" = "";
  if (q) {
    const pg = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
    const { total, hits } = fts ? await search(env, fts, pg, FOUND_PAGE, "new", year) : { total: 0, hits: [] };
    const byId = new Map(rows.map((p) => [p.id, p]));
    shown = hits.map((h) => byId.get(h.id)).filter((p): p is YearRow => !!p);
    heading = `${fmtInt(total)} matching “${q}”`;
    const link = (n: number) => `/${year}?${new URLSearchParams({ q, ...(n > 1 ? { page: String(n) } : {}) })}#papers`;
    more = pager({ prev: pg > 1 ? link(pg - 1) : null, next: pg * FOUND_PAGE < total ? link(pg + 1) : null, label: "Results pages" });
  } else if (monthly) {
    shown = listed.filter((p) => byMonth.get(p.num) === month).reverse();
    heading = `${MONTHS[month - 1]} ${year}`;
  } else {
    shown = [...listed].reverse();
    heading = `All ${papersWord(listed.length)}, newest first`;
  }

  const rowCounts = await listCounts(env, shown.map((p) => p.id));
  const title = q ? `Papers from ${year}: ${q}` : monthly && url.searchParams.has("month") ? `Papers from ${MONTHS[month - 1]} ${year}` : `Papers from ${year}`;
  // The list part: search box, months, one month's (or the search's) papers.
  const papers = html`<div id="papers" class="year-papers mt-4" data-title="${title}">
  <form class="year-filter" method="get" action="/${year}#papers" role="search">
    <input type="search" name="q" class="form-control form-control-sm" value="${q}" placeholder="Search ${year}" aria-label="Search papers from ${year}">
  </form>
  ${monthly && pills("Months", [...counts.keys()].sort((a, b) => a - b).map(
    (m) => ({ href: `/${year}?month=${m}#papers`, label: MONTHS[m - 1].slice(0, 3), count: counts.get(m)!, current: !q && m === month }),
  ))}
  <h5 class="mt-3">${heading}</h5>
  ${q && !shown.length ? html`<p class="text-muted">No papers from ${year} match that.</p>` : ""}
  ${rowsList(shown.map((p) => yearRow(p, rowCounts(p.id))))}
  ${more}
</div>`;
  // ?part=papers: just that part, for app.js to swap in when another month is picked.
  if (url.searchParams.get("part") === "papers") {
    return new Response(papers.toString(), {
      headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "cache-control": "public, max-age=300" },
    });
  }
  const body = html`<section class="year-page">
  ${pageTitle(`Papers from ${year}`)}
  ${yearTiles(years, year)}
  <h5 class="mt-4">${papersWord(sel.total)}${missing ? html` · ${fmtInt(missing)} missing` : ""}${sel.outdated ? html` · ${fmtInt(sel.outdated)} may be outdated` : ""}</h5>
  ${!!(missing || sel.outdated) && html`<p class="small mb-2 grid-hint">Click a missing or yellow square to upload, or see <a href="/missing?year=${year}">the list</a>.</p>`}
  ${paperGrid(year, rows)}
  ${legend(rows)}
  ${papers}
</section>`;
  return page(env, {
    title,
    description: `All ${fmtInt(listed.length)} papers from the Cryptology ePrint Archive in ${year}, with abstracts and PDFs, on Open Cryptology.`,
    body,
    canonical: `${origin}/${year}${monthly && url.searchParams.has("month") ? `?month=${month}` : ""}`,
    noindex: !!q,
    ogImage: ogImage(origin),
    katex: hasTex(...shown.map((p) => p.title)),
    texPreview: true, // another month's titles may need KaTeX (app.js loads it then)
    cache: "public, max-age=300",
    width: "list",
  });
}
