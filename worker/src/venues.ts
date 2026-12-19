// Conference coverage on bot profiles: how much of each conference's papers a bot has scanned.
// The lists are venue_papers (pipeline/venues.py: the proceedings, each paper matched to ePrint).
// Percentages are of all the conference's papers; those not found on ePrint, which a bot can't
// read, are the grey end of the bar.
//   card on /u/<bot>                 a bar per conference year, most scanned first (venuesCard)
//   GET /u/<bot>/venues/<venue>      all its papers: unscanned, then scanned, then not on ePrint
//   on a paper's page                where it was published (publishedLine)
import { publicUsers } from "./auth";
import { APPROVED, listCounts } from "./counts";
import { parseAuthors, type Env } from "./db";
import { html, type Html } from "./html";
import { card, hasTex, messagePage, page } from "./layout";
import { fmtInt } from "./pages";
import { pageTitle, pager, paperRow, row, rows, shortAuthors } from "./ui";
import { cached } from "./years";

/** In the order a year's conferences are listed. */
export const SERIES: Record<string, string> = { crypto: "CRYPTO", eurocrypt: "Eurocrypt", asiacrypt: "Asiacrypt", tcc: "TCC", pkc: "PKC", cic: "CiC" };
const PER_PAGE = 50;
const PAGE_RE = /^\/u\/(bot-[a-z0-9][a-z0-9-]{0,39})\/venues\/([a-z]{2,12})-(\d{4})$/;
export const isVenuePath = (path: string): boolean => PAGE_RE.test(path);

const venueName = (series: string, year: number) => `${SERIES[series]} ${year}`;

/** "Published at CRYPTO 2025" under a paper's authors, linking to the proceedings version; "" when
 *  it is in none of the lists. */
export async function publishedLine(env: Env, id: string): Promise<Html | ""> {
  const r = await env.DB.prepare("SELECT venue, doi FROM venue_papers WHERE paper_id = ?1 ORDER BY substr(venue, -4), venue, doi").bind(id).all<{ venue: string; doi: string }>();
  // one link per conference, its first chapter
  const found = new Map<string, string>();
  for (const v of r.results) if (v.venue.slice(0, -5) in SERIES && !found.has(v.venue)) found.set(v.venue, v.doi);
  if (!found.size) return "";
  const links = [...found].map(([venue, doi], i) => {
    const series = venue.slice(0, -5);
    return html`${i ? ", " : ""}<a href="https://doi.org/${encodeURI(doi)}" rel="noopener">${venueName(series, Number(venue.slice(-4)))}</a>`;
  });
  // CiC is a journal; the others are conferences
  const journal = [...found.keys()].every((v) => v.startsWith("cic-"));
  return html`<p class="paper-published">Published ${journal ? "in" : "at"} ${links}</p>`;
}

interface Venue {
  venue: string;
  /** papers in the proceedings */
  total: number;
  /** of those, found on ePrint */
  here: number;
  /** of those, scanned by the bot (any copy) */
  done: number;
}

const share = (v: Venue) => (v.total ? v.done / v.total : 0);
const percent = (v: Venue) => (v.done && share(v) < 0.01 ? "<1%" : `${Math.floor(100 * share(v))}%`);
const width = (n: number, v: Venue) => `${v.total ? ((100 * n) / v.total).toFixed(2) : 0}%`;
/** Green for scanned, from the left; grey for not on ePrint, from the right. */
const bar = (v: Venue) =>
  html`<span class="venue-bar" aria-hidden="true"><i style="width:${width(v.done, v)}"></i><b style="width:${width(v.total - v.here, v)}"></b></span>`;
const legend = html`<ul class="grid-legend venue-legend small"><li><i></i>scanned</li><li><i class="m"></i>not scanned</li><li><i class="x"></i>not on ePrint</li></ul>`;

const DONE = "EXISTS (SELECT 1 FROM scans s WHERE s.bot_id = ?1 AND s.target = v.paper_id AND +s.state = 'done')";

const venueCounts = (env: Env, origin: string, botId: string): Promise<Venue[]> =>
  cached(origin, `venues-v2-${botId}`, 300, async () => {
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
    .filter((v) => v.series in SERIES)
    .sort((a, b) => share(b) - share(a) || b.year - a.year || order.indexOf(a.series) - order.indexOf(b.series));
  if (!all.length) return "";
  const content = html`<ul class="venues">${all.map(
    (v) =>
      html`<li><a href="/u/${botId}/venues/${v.venue}" title="${fmtInt(v.done)} of ${fmtInt(v.total)} scanned${v.total > v.here ? `, ${fmtInt(v.total - v.here)} not on ePrint` : ""}"><span>${venueName(v.series, v.year)}</span>${bar(v)}<span class="venue-pct">${percent(v)}</span></a></li>`,
  )}</ul>
  ${legend}`;
  return card("Conferences scanned", content, "bot-venues", "conferences");
}

interface VenueRow {
  /** the ePrint paper; null when none was found, and the rest is as the proceedings have it */
  id: string | null;
  doi: string;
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
  const pages = Math.max(1, Math.ceil(v.total / PER_PAGE));
  const at = Math.min(pages, Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)));
  const r = await env.DB.prepare(
    `SELECT p.id, v.doi, COALESCE(p.title, v.title) AS title, COALESCE(p.authors, v.authors) AS authors,
            COALESCE((SELECT max(CASE WHEN ver.r2_key = p.pdf_key OR lower(ver.sha256) = lower(p.pdf_sha256) THEN 2 ELSE 1 END)
              FROM scans s LEFT JOIN versions ver ON ver.paper_id = s.target AND ver.stamp = s.version
             WHERE s.bot_id = ?1 AND s.target = p.id AND +s.state = 'done'), 0) AS read
       FROM venue_papers v LEFT JOIN papers p ON p.id = v.paper_id WHERE v.venue = ?2
      ORDER BY p.id IS NULL, read > 0, COALESCE(p.title, v.title) COLLATE NOCASE, v.doi LIMIT ?3 OFFSET ?4`,
  )
    .bind(botId, venue, PER_PAGE, (at - 1) * PER_PAGE)
    .all<VenueRow>();
  const counted = await listCounts(env, r.results.flatMap((p) => p.id ?? []));
  const line = (p: VenueRow) => {
    const authors = parseAuthors(p.authors);
    if (p.id === null) {
      const doi = `https://doi.org/${encodeURI(p.doi)}`;
      return row(html`<a class="result-title tex" href="${doi}" rel="noopener">${p.title}</a>`, shortAuthors(authors), html`<a class="paperlink" href="${doi}" rel="noopener">DOI</a> · not on ePrint`, { cls: "venue-missing" });
    }
    const status = p.read === 2 ? "scanned" : p.read ? "older version scanned" : html`<a href="/${p.id}#bot-scans">not scanned</a>`;
    return paperRow({ id: p.id, title: p.title, authors, counts: counted(p.id) }, status);
  };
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
  <p class="mb-2"><a href="/u/${botId}">${bot.displayName}</a> scanned <strong>${fmtInt(v.done)} of ${fmtInt(v.total)}</strong> papers (${percent(v)}).${missing ? ` ${fmtInt(missing)} not found on ePrint.` : ""}</p>
  ${bar(v)}
  ${legend}
  ${rows(r.results.map(line))}
  ${pager({ prev: at > 1 ? link(at - 1) : null, next: at < pages ? link(at + 1) : null, at: { page: at, pages } })}
</section>`,
  });
}
