// Conference coverage on bot profiles: how much of each conference's papers a bot has scanned.
// The lists are venue_papers (pipeline/venues.py: the proceedings, each paper matched to ePrint).
// Percentages are of the papers found on ePrint, the only ones a bot can read.
//   card on /u/<bot>                 a bar per conference year (venuesCard)
//   GET /u/<bot>/venues/<venue>      that conference's papers, the unscanned ones first
import { publicUsers } from "./auth";
import { APPROVED, listCounts } from "./counts";
import { parseAuthors, type Env } from "./db";
import { html, type Html } from "./html";
import { card, hasTex, messagePage, page } from "./layout";
import { fmtInt } from "./pages";
import { pageTitle, pager, paperRow, rows } from "./ui";
import { cached } from "./years";

/** In the order a year's conferences are listed. */
const SERIES: Record<string, string> = { crypto: "CRYPTO", eurocrypt: "Eurocrypt", asiacrypt: "Asiacrypt", tcc: "TCC", pkc: "PKC" };
/** Years listed openly on the card; earlier ones are folded. */
const OPEN_YEARS = 2;
const PER_PAGE = 50;
const PAGE_RE = /^\/u\/(bot-[a-z0-9][a-z0-9-]{0,39})\/venues\/([a-z]{2,12})-(\d{4})$/;
export const isVenuePath = (path: string): boolean => PAGE_RE.test(path);

const venueName = (series: string, year: number) => `${SERIES[series]} ${year}`;

interface Venue {
  venue: string;
  /** papers in the proceedings */
  total: number;
  /** of those, found on ePrint */
  here: number;
  /** of those, scanned by the bot (any copy) */
  done: number;
}

const percent = (v: Venue) => (v.done && v.done * 100 < v.here ? "<1%" : `${v.here ? Math.floor((100 * v.done) / v.here) : 0}%`);
const bar = (v: Venue) => html`<span class="venue-bar" aria-hidden="true"><i style="width:${v.here ? ((100 * v.done) / v.here).toFixed(2) : 0}%"></i></span>`;

const DONE = "EXISTS (SELECT 1 FROM scans s WHERE s.bot_id = ?1 AND s.target = v.paper_id AND +s.state = 'done')";

const venueCounts = (env: Env, origin: string, botId: string): Promise<Venue[]> =>
  cached(origin, `venues-v1-${botId}`, 300, async () => {
    const r = await env.DB.prepare(`SELECT v.venue, count(*) AS total, count(v.paper_id) AS here, sum(${DONE}) AS done FROM venue_papers v GROUP BY v.venue`)
      .bind(botId)
      .all<Venue>();
    return r.results.map((v) => ({ venue: v.venue, total: Number(v.total), here: Number(v.here), done: Number(v.done) }));
  });

/** The card on a bot's profile; "" when no conference list is loaded. */
export async function venuesCard(env: Env, origin: string, botId: string): Promise<Html | ""> {
  const order = Object.keys(SERIES);
  const all = (await venueCounts(env, origin, botId))
    .map((v) => ({ ...v, series: v.venue.slice(0, -5), year: Number(v.venue.slice(-4)) }))
    .filter((v) => v.series in SERIES && v.here > 0)
    .sort((a, b) => b.year - a.year || order.indexOf(a.series) - order.indexOf(b.series));
  if (!all.length) return "";
  const years = [...new Set(all.map((v) => v.year))];
  const list = (ys: number[]) =>
    html`<ul class="venues">${all.filter((v) => ys.includes(v.year)).map(
      (v) =>
        html`<li><a href="/u/${botId}/venues/${v.venue}" title="${fmtInt(v.done)} of ${fmtInt(v.here)} on ePrint scanned"><span>${venueName(v.series, v.year)}</span>${bar(v)}<span class="venue-pct">${percent(v)}</span></a></li>`,
    )}</ul>`;
  const older = years.slice(OPEN_YEARS);
  const content = html`${list(years.slice(0, OPEN_YEARS))}
  ${older.length > 0 && html`<details class="meta-more"><summary>Earlier years</summary>${list(older)}</details>`}`;
  return card("Conferences scanned", content, "bot-venues", "conferences");
}

interface VenueRow {
  id: string;
  title: string;
  authors: string;
  read: number; // 2: the copy we serve, 1: an older one, 0: not scanned
}

/** GET /u/<bot>/venues/<venue>. */
export async function venuePage(env: Env, url: URL): Promise<Response> {
  const [, botId, series, y] = PAGE_RE.exec(url.pathname)!;
  const year = Number(y);
  const venue = `${series}-${year}`;
  const [approved, users, counts] = await Promise.all([
    env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ?1 AND ${APPROVED}`).bind(botId).first(),
    publicUsers(env, [botId]),
    venueCounts(env, url.origin, botId),
  ]);
  const bot = users.get(botId);
  const v = counts.find((c) => c.venue === venue);
  if (!approved || !bot || !v || !(series in SERIES))
    return messagePage(env, 404, "No such page", html`<p>There's no such conference list.</p>`);
  const pages = Math.max(1, Math.ceil(v.here / PER_PAGE));
  const at = Math.min(pages, Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)));
  const r = await env.DB.prepare(
    `SELECT p.id, p.title, p.authors, COALESCE((SELECT max(CASE WHEN ver.r2_key = p.pdf_key OR lower(ver.sha256) = lower(p.pdf_sha256) THEN 2 ELSE 1 END)
              FROM scans s LEFT JOIN versions ver ON ver.paper_id = s.target AND ver.stamp = s.version
             WHERE s.bot_id = ?1 AND s.target = p.id AND +s.state = 'done'), 0) AS read
       FROM venue_papers v JOIN papers p ON p.id = v.paper_id WHERE v.venue = ?2
      ORDER BY read > 0, p.title COLLATE NOCASE LIMIT ?3 OFFSET ?4`,
  )
    .bind(botId, venue, PER_PAGE, (at - 1) * PER_PAGE)
    .all<VenueRow>();
  const counted = await listCounts(env, r.results.map((p) => p.id));
  const status = (p: VenueRow) => (p.read === 2 ? "scanned" : p.read ? "older version scanned" : html`<a href="/${p.id}#bot-scans">not scanned</a>`);
  const name = venueName(series, year);
  const link = (n: number) => `/u/${botId}/venues/${venue}${n > 1 ? `?page=${n}` : ""}`;
  const missing = v.total - v.here;
  return page(env, {
    title: `${name}: scanned by ${bot.displayName}`,
    noindex: true,
    cache: "public, max-age=60",
    width: "list",
    katex: hasTex(...r.results.map((p) => p.title)),
    body: html`<section class="venue-page">
  ${pageTitle(name)}
  <p class="mb-2"><a href="/u/${botId}">${bot.displayName}</a> scanned <strong>${fmtInt(v.done)} of ${fmtInt(v.here)}</strong> (${percent(v)}).${missing ? ` ${fmtInt(missing)} more not found on ePrint.` : ""}</p>
  ${bar(v)}
  ${rows(r.results.map((p) => paperRow({ id: p.id, title: p.title, authors: parseAuthors(p.authors), counts: counted(p.id) }, status(p))))}
  ${pager({ prev: at > 1 ? link(at - 1) : null, next: at < pages ? link(at + 1) : null, at: { page: at, pages } })}
</section>`,
  });
}
