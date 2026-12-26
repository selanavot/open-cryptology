import { coalesced } from "./burst";
import { citationRanks, RANK_LIMIT, type CitationMode, type CitationRanks } from "./citationRanks";
import { listCounts } from "./counts";
import { parseAuthors, type Env } from "./db";
import { html, type Html } from "./html";
import { activityChart, DAY_MS, DEFAULT_PERIOD, metricRow, mostRead, periodOf, PERIODS, readRow, shortDay } from "./reads";
import { pills, rows } from "./ui";

const STEP = 10;
type View = CitationMode | number; // a number is the read period in days
const fmt = (n: number) => n.toLocaleString("en-US");
const date = (day: string) => `${shortDay(day)}, ${day.slice(0, 4)}`;

function href(view: View, shown?: number) {
  const q = new URLSearchParams();
  if (typeof view === "number") q.set("days", String(view));
  else if (view !== "trending") q.set("rank", view);
  if (shown) q.set("popular", String(shown));
  return `/${q.size ? "?" + q : ""}#hm-popular`;
}

async function citedRows(env: Env, ranks: CitationRanks, trend: boolean, shown: number, limit: number) {
  const papers = ranks.papers.slice(0, limit);
  const ids = papers.map((p) => p.id);
  if (!ids.length) return [];
  // Titles, withdrawals and discussion counts can change between weekly snapshots.
  const [meta, counts] = await Promise.all([
    env.DB.prepare("SELECT id, title, authors FROM papers WHERE id IN (SELECT value FROM json_each(?1)) AND withdrawn = 0")
      .bind(JSON.stringify(ids)).all<{ id: string; title: string; authors: string }>(),
    listCounts(env, ids),
  ]);
  const byId = new Map(meta.results.map((p) => [p.id, p]));
  const items: Html[] = [];
  for (const { id, points } of papers) {
    const p = byId.get(id);
    if (!p) continue;
    const totals = points.map(([, total]) => total);
    const last = totals.at(-1)!;
    const value = trend ? "+" + fmt(last - totals[0]) : fmt(last);
    const label = trend
      ? `${value} net citation${last - totals[0] === 1 ? "" : "s"} from ${ranks.from} to ${ranks.to}`
      : `${value} citation${last === 1 ? "" : "s"} on ${ranks.to}`;
    // A trend shows the change within the window. Absolute totals start at zero.
    const floor = trend ? Math.min(...totals) : 0;
    const ends = points.map(([day]) => day * DAY_MS);
    const chart = activityChart({ counts: totals.map((n) => n - floor), ends, first: 0 }, {
      width: 96, height: 24, weeks: points.map(([day]) => Math.floor(day / 7)),
      label: `Semantic Scholar · ${label}`,
    }, "citations");
    items.push(metricRow({ id, title: p.title, authors: parseAuthors(p.authors), counts: counts(id) }, chart, value, label, { hidden: items.length >= shown }));
  }
  return items;
}

export async function homeRankings(env: Env, url: URL): Promise<Html> {
  const q = url.searchParams;
  const rank = q.get("rank");
  const view: View = q.has("days") ? periodOf(url) : rank === "cited" || rank === "year" ? rank : "trending";
  const shown = Math.min(RANK_LIMIT, Math.max(STEP, Number.parseInt(q.get("popular") ?? "", 10) || STEP));
  if (q.get("part") === "rankings") return rankingCard(env, view, shown);

  // Switching tabs or periods should never need a round trip. Only the selected
  // list includes its hidden rows. Inactive lists load the rest on Show more.
  const batched = { ...env, DB: coalesced(env.DB) };
  const views: View[] = ["trending", "cited", "year", ...PERIODS.map(([days]) => days)];
  const [active, ...others] = await Promise.all([
    rankingCard(batched, view, shown),
    ...views.filter((other) => other !== view).map(async (other) => {
      const card = await rankingCard(batched, other, STEP, true);
      return card.value && html`<template data-rank-href="${href(other)}">${card}</template>`;
    }),
  ]);
  return active.value ? html`${active}${others}` : active;
}

async function rankingCard(env: Env, requested: View, shown: number, preview = false): Promise<Html> {
  let view = requested;
  // One extra result tells us whether to include the Show more link.
  const limit = preview ? STEP + 1 : RANK_LIMIT;
  let items: Html[] = [];
  let filters: Html, caption: string, unit: string, empty: string;
  let ranks: CitationRanks | null = null;
  if (typeof view !== "number") {
    try {
      ranks = await citationRanks(env, view);
      if (ranks) items = await citedRows(env, ranks, view === "trending", shown, limit);
    } catch (e) {
      console.error("home citations", e instanceof Error ? e.message : String(e));
      ranks = null;
    }
    // Never save an unavailable list or the reads fallback as another tab's content.
    if (!ranks && preview) return html``;
    if (!ranks && view === "trending") view = 1;
  }
  if (typeof view === "number") {
    const reads = await mostRead(env, view, 0, limit);
    if (!reads.count && requested === "trending") return html``;
    items = reads.papers.map((p, i) => readRow(p, reads.period, { hidden: i >= shown }));
    filters = pills("Period", PERIODS.map(([days, label]) => ({ href: href(days), label, current: days === view })));
    caption = "Full-paper reads";
    unit = view === 1 ? "Last 24 hours" : `Last ${view} days`;
    empty = "No reads yet.";
  } else if (view === "trending") {
    filters = html`<span class="rank-times">Semantic Scholar · 13 weeks</span>`;
    const { from, to } = ranks!;
    caption = from && to ? `${from.slice(0, 4) === to.slice(0, 4) ? shortDay(from) : date(from)} – ${date(to)}` : "Last 13 weeks";
    unit = "Net citations";
    empty = "No citation gains to show for this period yet.";
  } else {
    const year = ranks?.year ?? new Date().getUTCFullYear();
    filters = pills("Publication year", [
      { href: href("cited"), label: "All time", current: view === "cited" },
      { href: href("year"), label: `Posted in ${year}`, current: view === "year" },
    ]);
    caption = ranks?.to ? `Semantic Scholar · ${date(ranks.to)}` : "Semantic Scholar";
    unit = "Total citations";
    empty = ranks ? "No citations recorded yet." : "Citation rankings are unavailable.";
  }
  const tabs = [
    { key: "trending", label: "Trending", link: href("trending"), current: view === "trending" },
    { key: "cited", label: "Most cited", link: href(view === "year" ? "year" : "cited"), current: view === "cited" || view === "year" },
    { key: "reads", label: "Most read", link: href(typeof view === "number" ? view : DEFAULT_PERIOD), current: typeof view === "number" },
  ];
  return html`<section class="eprintCard hm-popular" id="hm-popular">
    <div class="rank-nav">
      <nav class="rank-tabs" aria-label="Paper ranking">${tabs.map((t) => html`<a data-rank="${t.key}" href="${t.link}"${t.current && html` aria-current="page"`}>${t.label}</a>`)}</nav>
      ${filters}
    </div>
    <div class="rank-byline"><span>${caption}</span><span>${unit}</span></div>
    <div class="eprintCardContent">
      ${items.length ? rows(preview ? items.slice(0, STEP) : items) : html`<p class="mt-2">${empty}</p>`}
      ${items.length > shown && html`<a class="hm-more" href="${href(view, shown + STEP)}" rel="nofollow" data-step="${STEP}">Show more</a>`}
    </div>
  </section>`;
}
