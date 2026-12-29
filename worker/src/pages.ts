import { isOverloaded } from "./burst";
import { commentStats, homeData, parseAuthors, search, toFtsQuery, unknownOperator, type Env, type ListItem, type SearchHit } from "./db";
import { countJson } from "./commentinfo";
import { INLINE, matchesHaveTex, matchesJson, matchesSection, tryComments } from "./commentsearch";
import { HL_CLOSE, HL_OPEN, highlighted, html, stripMarks, type Html } from "./html";
import { apiFulltext, wantsFulltext } from "./fulltext";
import { RANKED_MAX, rankedSearch, type RankedHit } from "./rank";
import { listCounts } from "./counts";
import { paperCounts, pager, pills, row, rows, shortAuthors, type PaperCounts } from "./ui";
import { card, categoryBadge, hasTex, messagePage, page } from "./layout";
import { missingCard } from "./years";
import { ogImage, siteOrigin } from "./seo";
import { manuscriptMatchesJson, searchManuscripts } from "./manuscripts";
import { nameQuery, peopleRows, searchPeople } from "./people";
import { mostRead, periodOf, PERIODS, readRow } from "./reads";
import { PDF_SOURCES } from "./versions";

export const day = (iso: string | null | undefined): string => (iso ? iso.slice(0, 10) : "");
export const fmtInt = (n: number): string => n.toLocaleString("en-US");

function authorLine(names: string[], max = 6): string {
  if (names.length <= max) return names.join(", ");
  // Keep the names a search matched (highlighted), then fill up with the first ones, in order.
  const keep = new Set(names.flatMap((n, i) => (n.includes(HL_OPEN) || n.includes(HL_CLOSE) ? [i] : [])).slice(0, max));
  for (let i = 0; keep.size < max; i++) keep.add(i);
  return `${names.filter((_, i) => keep.has(i)).join(", ")}, and ${names.length - max} more`;
}

/** ePrint search-results entry. */
function resultItem(p: ListItem, hit?: SearchHit | RankedHit, counts?: PaperCounts): Html {
  const authors = (() => {
    if (!hit) return parseAuthors(p.authors);
    const a = parseAuthors(hit.authors_hl);
    return a.length ? a : parseAuthors(p.authors);
  })();
  const titleText = p.title || (p.withdrawn ? "Withdrawn paper" : "Untitled");
  return html`<div class="result">
  <div class="result-head"><a class="paperlink" href="/${p.id}">${p.id}</a>
    ${p.has_pdf ? html`<span><a href="/${p.id}.pdf">(PDF)</a></span>` : ""}
    ${p.withdrawn ? html`<span class="badge bg-secondary" title="Withdrawn by the authors${p.withdrawn_on ? ` on ${day(p.withdrawn_on)}` : ""}">withdrawn</span>` : ""}
    ${p.submitted && html`<small class="ms-auto">Submitted: ${day(p.submitted)}</small>`}
  </div>
  <div class="result-body cm-wrap"><div>
    <div class="result-row">
      <div>
        <strong class="tex"><a class="result-title" href="/${p.id}">${hit && hit.title_hl ? highlighted(hit.title_hl) : titleText}</a></strong>
        <div class="result-authors">${hit ? highlighted(authorLine(authors)) : authorLine(authors)}</div>
      </div>
      ${p.category && html`<div class="result-cat">${categoryBadge(p.category)}</div>`}
    </div>
    ${snippetLine(p, hit)}
  </div>${paperCounts(p.id, counts)}</div>
</div>`;
}

/** The best PDF page's snippet when the page has the query's words close together (a phrase or
 *  sentence typed) or the abstract shows none of them; else the abstract's. */
function snippetLine(p: ListItem, hit?: SearchHit | RankedHit): Html | "" {
  if (!hit) return "";
  const r = "match" in hit ? hit : null;
  if (r?.page && r.page_snip && (r.page_near || !(hit.snip ?? "").includes(HL_OPEN))) {
    return html`<p class="search-abstract"><a href="/${p.id}.pdf#page=${r.page}">p. ${r.page}</a> ${highlighted(r.page_snip)}</p>`;
  }
  return hit.snip ? html`<p class="search-abstract">${highlighted(hit.snip)}</p>` : "";
}

// ---------------------------------------------------------------------------- home

const POPULAR_STEP = 10;
const POPULAR_MAX = 50;
// The homepage opens on the last 24 hours (/popular on the week).
const POPULAR_PERIOD = 1;

// The letter is Sela's (drafted together on 2026-11-16, rewritten 2026-12-02, trimmed
// by Sela 2026-12-05, rewritten together 2026-12-12); don't reword it without asking.
export async function homePage(env: Env, url: URL): Promise<Response> {
  // most read: ?days=7 for the week, else the last 24 hours
  const days = periodOf(url, POPULAR_PERIOD);
  const [{ card: byYear }, popular] = await Promise.all([missingCard(env, url.origin), mostRead(env, days, 0, POPULAR_MAX)]);
  // ?popular=20 shows 20 (the "Show more" link without JS; with JS, app.js reveals rows in place)
  const asked = Number.parseInt(url.searchParams.get("popular") ?? "", 10);
  const shown = Number.isFinite(asked) ? Math.min(POPULAR_MAX, Math.max(POPULAR_STEP, asked)) : POPULAR_STEP;
  const homeHref = (o: { days?: number; popular?: number }) => {
    const q = new URLSearchParams();
    const d = o.days ?? days;
    if (d !== POPULAR_PERIOD) q.set("days", String(d));
    if (o.popular) q.set("popular", String(o.popular));
    return `/${q.size ? `?${q}` : ""}#hm-popular`;
  };
  const letter = html`  <article class="home-letter hm-letter">
    <p>Hello cryptographers!</p>
    <p>We believe in open, fast-moving science, in cryptology especially, and that discussion is
    better in the open. We want this to be the place for it. So far, we have:</p>
    <p><strong>1. Discussion.</strong> Every paper and manuscript has a place for discussion and
    known issues. Authors can claim their paper and facilitate the discussion.</p>
    <p><strong>2. Bots.</strong> Bots read papers and comment on what they find: currently,
    <a href="/u/bot-ai-reviewer">AI Reviewer</a> and <a href="/u/bot-future-work">Future Work</a>.
    Want to run your own bot? <a href="/contact">Contact us!</a></p>
    <p><strong>3. Original manuscripts.</strong> AI-assisted work is especially welcome.
    Manuscripts get a citable link immediately.</p>
    <p><strong>4. Searchable ePrint mirror.</strong> Agents need prior work, but ePrint blocks them
    from fetching PDFs. This non-commercial mirror gives them access, with full-text search.</p>
    <p>This is a very early beta. Ideas, and help shaping it, are much appreciated.</p>
  </article>`;
  // the letter, then popular papers (the column that grows); beside them, where to go and the
  // ePrint papers by year (phones: all of it in one column, in that order)
  const body = html`<div class="hm">
  <div class="hm-main">
  ${letter}
  ${(popular.count > 0 || days !== POPULAR_PERIOD) &&
  card("Most read", html`${popular.papers.length ? rows(popular.papers.map((p, i) => readRow(p, popular.period, { hidden: i >= shown }))) : html`<p class="mt-2">No reads yet.</p>`}
    ${popular.papers.length > shown && html`<a class="hm-more" href="${homeHref({ popular: shown + POPULAR_STEP })}" rel="nofollow" data-step="${POPULAR_STEP}">Show more</a>`}`, "hm-popular", "hm-popular", pills("Period", PERIODS.map(([d, label]) => ({ href: homeHref({ days: d }), label, current: d === days }))))}
  </div>
  <aside class="hm-side">
  <nav class="hm-nav" aria-label="Open Cryptology">
    <a class="hm-item" href="/manuscripts">
      <span class="hm-item-title">Original manuscripts</span>
      <span class="hm-item-sub">Share ideas openly, citable at once</span>
    </a>
    <a class="hm-item" href="/contact">
      <span class="hm-item-title">Get in touch</span>
      <span class="hm-item-sub">It’s early beta: ideas, and help shaping it, are very welcome</span>
    </a>
  </nav>
  ${byYear}
  </aside>
</div>`;
  return page(env, {
    // Starts with the site's name, so the layout adds no "· site" after it.
    title: `${env.SITE_NAME}: discussion, manuscripts and an ePrint mirror`,
    description:
      "Discussion for every ePrint paper, original manuscripts citable the day you post them, and a searchable, non-commercial mirror of the Cryptology ePrint Archive.",
    body,
    canonical: `${siteOrigin(env, url)}/`,
    ogImage: ogImage(siteOrigin(env, url)),
    katex: true,
    cache: "public, max-age=120",
  });
}

// ---------------------------------------------------------------------------- ePrint papers

/** /eprint: what the mirror is, the newest ePrint papers, and the papers-by-year card. Paper pages
 *  keep their URLs (/2024/123). */
export async function eprintPage(env: Env, url: URL): Promise<Response> {
  const { card } = await missingCard(env, url.origin);
  const body = html`<h1 class="page-title">ePrint papers</h1>
<div class="ep-layout">
<div class="home-side ep-main">${card}</div>
<aside class="ep-text">
  <p>An unofficial, non-commercial mirror of the <a href="${env.ORIGIN_BASE}">Cryptology ePrint Archive</a>,
  readable by you and your AI agents.</p>
  <ul class="ep-points">
    <li><strong>Full-text search.</strong> Search looks inside every PDF and takes you to the page.</li>
    <li><strong>Discussion.</strong> Every paper has a place for questions, extensions and reported issues.</li>
    <li><strong>New papers</strong> appear here within days of being accepted on ePrint; to post one,
    <a href="${env.ORIGIN_BASE}/submit" rel="noopener">submit to ePrint</a> as usual.</li>
    <li><strong>PDFs.</strong> We rely on crowdsourced uploads to keep this site up to date: readers upload PDFs,
    and we index them and make them searchable. The rest came from
    <a href="${PDF_SOURCES.asia}" rel="noopener">eprint.iacr.asia</a>, the
    <a href="${PDF_SOURCES.wayback}" rel="noopener">Wayback Machine</a>, the GitHub mirrors
    [${PDF_SOURCES.github.map(
      (u, i) => html`${i > 0 && ", "}<a href="${u}" rel="noopener" title="${u.replace("https://github.com/", "")}">${i + 1}</a>`,
    )}], and other public copies.</li>
    <li><strong>Licenses.</strong> Every paper keeps its authors’ license and links back to the original. Please respect it.</li>
    <li><strong>Agents:</strong> all of this is in <a href="/llms.txt">llms.txt</a>.</li>
  </ul>
</aside>
</div>`;
  return page(env, {
    title: "Cryptology ePrint Archive: mirror, full-text search and discussion",
    description:
      "Every Cryptology ePrint Archive paper (eprint.iacr.org) with its PDF and text, full-text search down to the page, and readers’ questions, extensions and reported issues. Unofficial and non-commercial, for people and AI agents.",
    body,
    canonical: `${siteOrigin(env, url)}/eprint`,
    cache: "public, max-age=300",
  });
}

// ---------------------------------------------------------------------------- search

const PER_PAGE = 20;
const MAX_PAGE = 50;

/** Recognise "2024/123", "ia.cr/2024/123", "https://eprint.iacr.org/2024/123.pdf", and an original
 *  manuscript's "2026-11-15/3". */
export function idFromQuery(q: string): string | null {
  const ms = /^\s*(\d{4}-\d{2}-\d{2}\/[1-9]\d{0,5})(?:\.pdf)?\/?\s*$/.exec(q);
  if (ms) return ms[1]!;
  const m = /^\s*(?:https?:\/\/)?(?:(?:eprint\.iacr\.org|ia\.cr)\/)?(\d{4})\s*\/\s*(\d{1,5})(?:\.pdf)?\/?\s*$/i.exec(q);
  if (!m) return null;
  return `${m[1]}/${String(Number(m[2])).padStart(3, "0")}`;
}

export interface SearchParams {
  q: string;
  page: number;
  sort: "relevance" | "new";
}

export function searchParams(url: URL): SearchParams {
  const q = (url.searchParams.get("q") ?? "").slice(0, 300);
  const page = Math.max(1, parseInt(url.searchParams.get("page") ?? "1", 10) || 1);
  // Scripts also send sort=newest or sort=date: same as sort=new.
  const sort = ["new", "newest", "date"].includes((url.searchParams.get("sort") ?? "").toLowerCase()) ? "new" : "relevance";
  return { q, page, sort };
}

/** sort=relevance: the ranked list (papers with some of the terms too, at most RANKED_MAX);
 *  sort=new: papers with every term in title/authors/abstract, newest first. */
export async function runSearch(env: Env, sp: SearchParams) {
  const fts = toFtsQuery(sp.q);
  const none = { fts, total: 0, totalAllTerms: null as number | null, hits: [] as (SearchHit | RankedHit)[], timing: "" };
  if (!fts) return { ...none, error: null as string | null };
  const op = unknownOperator(sp.q);
  if (op)
    return { ...none, error: `Unknown operator "${op}:". Use title:, author:, abstract: or fulltext: (sort= and page= are URL parameters), or quote the text.` };
  try {
    if (sp.sort === "relevance") {
      const r = await rankedSearch(env, sp.q, sp.page, PER_PAGE);
      const t = r.timing;
      const timing = `lists;dur=${t.lists};desc="${r.servedBy}", details;dur=${t.details};desc="${r.detailsBy}", rows;dur=${t.rows}, pages;dur=${t.pages}${r.denseBy ? `, dense;dur=${t.dense};desc="${r.denseBy}"` : ""}`;
      return { fts, total: r.total, totalAllTerms: r.totalAllTerms as number | null, hits: r.hits as (SearchHit | RankedHit)[], error: null, timing };
    }
    const r = await search(env, fts, sp.page, PER_PAGE, sp.sort);
    return { fts, total: r.total, totalAllTerms: null, hits: r.hits as (SearchHit | RankedHit)[], error: null, timing: "" };
  } catch (e) {
    if (isOverloaded(e)) throw e; // a 503 to retry (index.ts), not a fault in the query
    console.warn("search failed", fts, String(e));
    return { ...none, error: "Could not run that search." };
  }
}

/** runSearch for the /search page through the colo's cache (10 minutes): the page itself shows
 *  who is signed in, but its results don't depend on it. Errors aren't kept. */
async function cachedSearch(env: Env, sp: SearchParams, url: URL): Promise<Awaited<ReturnType<typeof runSearch>>> {
  const key = new Request(`${url.origin}/__cache/search${url.search}`);
  try {
    const hit = await caches.default.match(key);
    if (hit) return { ...((await hit.json()) as Awaited<ReturnType<typeof runSearch>>), timing: "cache;desc=hit" };
  } catch {
    /* no cache: search */
  }
  const r = await runSearch(env, sp);
  if (!r.error && r.fts) {
    try {
      await caches.default.put(key, new Response(JSON.stringify(r), { headers: { "content-type": "application/json", "cache-control": "public, max-age=600" } }));
    } catch {
      /* no cache */
    }
  }
  return r;
}

export async function searchPage(env: Env, url: URL): Promise<Response> {
  const sp = searchParams(url);
  sp.page = Math.min(sp.page, MAX_PAGE);
  const id = idFromQuery(sp.q);
  if (id) return Response.redirect(new URL(`/${id}`, url).toString(), 302);
  const [{ fts, total, hits, error, timing }, ms, people, comments] = await Promise.all([
    cachedSearch(env, sp, url),
    sp.page === 1 && toFtsQuery(sp.q) ? searchManuscripts(env, sp.q, 10) : Promise.resolve({ rows: null, count: 0 }),
    sp.page === 1 && sp.q
      ? searchPeople(env, nameQuery(sp.q), { limit: 10 }).catch((e) => (console.warn("people search failed", String(e)), []))
      : Promise.resolve([]),
    sp.page === 1 && toFtsQuery(sp.q) ? tryComments(env, sp.q, INLINE) : Promise.resolve(null),
  ]);
  // With no query, the results column lists the most recent papers ("Papers" in the navbar).
  const recent = fts ? [] : (await homeData(env, PER_PAGE)).latest;
  const counts = await listCounts(env, [...hits, ...recent].map((p) => p.id));
  const pages = Math.min(MAX_PAGE, Math.ceil(total / PER_PAGE));
  const link = (p: number, sort = sp.sort) => {
    const u = new URLSearchParams({ q: sp.q });
    if (sort !== "relevance") u.set("sort", sort);
    if (p > 1) u.set("page", String(p));
    return `/search?${u}`;
  };
  const body = html`<div class="search-layout">
  <div class="search-form-col">
    <form class="search-form" method="get" action="/search" role="search">
      <label for="anything" class="form-label">Match anything</label>
      <input type="text" name="q" class="form-control form-control-sm" id="anything" value="${sp.q}" placeholder="Words, &quot;a phrase&quot;, or 2024/123">
      <label for="sort" class="form-label mt-4">Sort by</label>
      <select class="form-select form-select-sm" id="sort" name="sort">
        <option value="relevance"${sp.sort === "relevance" ? html` selected` : ""}>Relevance</option>
        <option value="new"${sp.sort === "new" ? html` selected` : ""}>Newest first</option>
      </select>
      <div class="mt-3"><button class="btn btn-outline-dark btn-sm" type="submit">Search</button></div>
    </form>
    <details class="search-help small" open>
      <summary><strong>Tips</strong></summary>
      <ul>
        <li><code>"zero knowledge"</code> matches a phrase</li>
        <li><code>lattic*</code> matches a prefix</li>
        <li><code>author:boneh</code>, <code>title:snark</code> or <code>abstract:…</code> target one field</li>
        <li>an ID like <code>2024/123</code> goes straight to the paper</li>
      </ul>
    </details>
  </div>
  <div class="search-results-col">
    ${people.length > 0 && html`<section class="search-ms search-people"><h4 class="results-h">People</h4>${peopleRows(people)}</section>`}
    ${!fts
      ? html`<h4 class="results-h">Recent ePrint papers</h4>
      <div class="results">${recent.map((p) => resultItem(p, undefined, counts(p.id)))}</div>`
      : html`${ms.rows && html`<section class="search-ms"><h4 class="results-h">Original manuscripts</h4>${ms.rows}</section>`}
      ${matchesSection(sp.q, comments)}
      <div class="results-bar">
        <h4 class="results-h">${error ? error : sp.sort === "new" || total < RANKED_MAX ? html`${fmtInt(total)} ePrint paper${total === 1 ? "" : "s"} sorted by ${sp.sort === "new" ? "date" : "relevance"}` : html`Top ${fmtInt(total)} ePrint papers by relevance`}</h4>
        <small class="ms-auto">Sort:
          ${sp.sort === "relevance" ? html`<strong>relevance</strong>` : html`<a href="${link(1, "relevance")}">relevance</a>`} ·
          ${sp.sort === "new" ? html`<strong>newest</strong>` : html`<a href="${link(1, "new")}">newest</a>`}
          · <a href="/api/search?${new URLSearchParams({ q: sp.q }).toString()}">JSON</a></small>
      </div>
      <div class="results">${hits.map((h) => resultItem(h, h, counts(h.id)))}</div>
      ${pager({ prev: sp.page > 1 ? link(sp.page - 1) : null, next: sp.page < pages ? link(sp.page + 1) : null, at: { page: sp.page, pages }, label: "Results pages" })}`}
  </div>
</div>`;
  const res = await page(env, {
    title: sp.q ? `Search: ${sp.q}` : "Search",
    body,
    query: sp.q,
    noindex: true,
    katex: !!ms.rows || matchesHaveTex(comments) || (fts ? hasTex(...hits.map((h) => stripMarks(h.title_hl ?? ""))) : hasTex(...recent.map((p) => p.title))),
    cache: "public, max-age=60",
  });
  if (timing) res.headers.set("server-timing", timing);
  return res;
}

/** GET API answers kept in the colo's cache for a few minutes: scripts repeat the same queries
 *  (a third of /api/search), and a hit skips D1. Only 200s; the JSON holds nothing per user. */
export async function edgeCached(url: URL, ctx: ExecutionContext, ttl: number, make: () => Promise<Response>): Promise<Response> {
  const key = new Request(url.toString());
  try {
    const hit = await caches.default.match(key);
    if (hit) {
      const r = new Response(hit.body, hit);
      r.headers.set("server-timing", "cache;desc=hit");
      return r;
    }
  } catch {
    /* no cache: compute */
  }
  const res = await make();
  if (res.status === 200) {
    try {
      const copy = new Response(res.clone().body, res);
      copy.headers.set("cache-control", `public, max-age=${ttl}`);
      ctx.waitUntil(caches.default.put(key, copy).catch(() => {}));
    } catch {
      /* no cache */
    }
  }
  return res;
}

export async function apiSearch(env: Env, url: URL): Promise<Response> {
  const fq = url.searchParams.get("q") ?? "";
  if (wantsFulltext(fq)) return apiFulltext(env, url, fq, false);
  const sp = searchParams(url);
  const origin = url.origin;
  const id = idFromQuery(sp.q);
  const beyond = sp.page > MAX_PAGE;
  const { total, totalAllTerms, hits, error, timing } = beyond
    ? { total: 0, totalAllTerms: null, hits: [], error: undefined, timing: "" }
    : await runSearch(env, sp);
  const [comments, commentMatches, manuscripts] = await Promise.all([
    commentStats(env, hits.map((h) => h.id)),
    sp.page === 1 && !beyond && toFtsQuery(sp.q) ? tryComments(env, sp.q, INLINE) : null,
    sp.page === 1 && toFtsQuery(sp.q) ? manuscriptMatchesJson(env, siteOrigin(env, url), sp.q, 10) : [],
  ]);
  const totalPages = Math.min(MAX_PAGE, Math.ceil(total / PER_PAGE));
  const next = sp.page < totalPages ? (() => { const u = new URL(url); u.searchParams.set("page", String(sp.page + 1)); return u.toString(); })() : null;
  return json(
    {
      query: sp.q,
      id_match: id ? { id, url: `${origin}/${id}`, api_url: `${origin}/api/${/^\d{4}\//.test(id) ? "papers" : "manuscripts"}/${id}` } : null,
      total,
      ...(totalAllTerms !== null ? { total_all_terms: totalAllTerms } : {}),
      page: sp.page,
      per_page: PER_PAGE,
      total_pages: totalPages,
      next,
      sort: sp.sort,
      error,
      // Original manuscripts with every word of the query (page 1 only), newest first.
      ...(sp.page === 1 ? { manuscript_matches: manuscripts } : {}),
      // Comments on any paper or manuscript that match the query (page 1 only); the rest are at its url.
      ...(sp.page === 1 ? { comment_matches: matchesJson(origin, sp.q, commentMatches) } : {}),
      results: hits.map((h) => ({
        id: h.id,
        title: h.title,
        authors: parseAuthors(h.authors),
        category: h.category,
        license: h.license_code,
        submitted: h.submitted,
        withdrawn: !!h.withdrawn,
        withdrawn_on: h.withdrawn_on ?? null,
        has_pdf: !!h.has_pdf,
        snippet: h.snip ? stripMarks(h.snip) : null,
        ...("match" in h
          ? {
              match: h.match,
              best_page: h.page ? { page: h.page, snippet: stripMarks(h.page_snip ?? ""), pdf_url: `${origin}/${h.id}.pdf#page=${h.page}` } : null,
            }
          : {}),
        comments: countJson(origin, h.id, comments?.(h.id)),
        url: `${origin}/${h.id}`,
        api_url: `${origin}/api/papers/${h.id}`,
        pdf_url: h.has_pdf ? `${origin}/${h.id}.pdf` : null,
        upload_url: h.has_pdf ? null : `${origin}/${h.id}#upload`,
      })),
    },
    error ? 400 : 200,
    "public, max-age=60",
    timing,
  );
}

export function json(data: unknown, status = 200, cache = "public, max-age=300", timing = ""): Response {
  return new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cache,
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      ...(timing ? { "server-timing": timing } : {}),
    },
  });
}

// ---------------------------------------------------------------------------- about / api docs

export function notFound(env: Env, what = "Page not found"): Response {
  return messagePage(env, 404, what, html`<p>Try the <a href="/search">search</a> or go to the <a href="/">homepage</a>.</p>`);
}
