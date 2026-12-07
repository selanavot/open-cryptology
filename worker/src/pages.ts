import { homeData, parseAuthors, search, toFtsQuery, type Env, type ListItem, type SearchHit } from "./db";
import { HL_CLOSE, HL_OPEN, highlighted, html, stripMarks, type Html } from "./html";
import { pager, row, rows, shortAuthors } from "./ui";
import { card, categoryBadge, hasTex, messagePage, page } from "./layout";
import { missingCard } from "./years";
import { ogImage, siteOrigin } from "./seo";
import { searchManuscripts } from "./manuscripts";
import { nameQuery, peopleRows, searchPeople } from "./people";
import { popularPapers } from "./popular";
import { decide, ftsQuery, MAX_REF, parseRef, POOL, type Candidate } from "./resolve";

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
function resultItem(p: ListItem, hit?: SearchHit): Html {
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
  <div class="result-body">
    <div class="result-row">
      <div>
        <strong class="tex"><a class="result-title" href="/${p.id}">${hit && hit.title_hl ? highlighted(hit.title_hl) : titleText}</a></strong>
        <div class="result-authors">${hit ? highlighted(authorLine(authors)) : authorLine(authors)}</div>
      </div>
      ${p.category && html`<div class="result-cat">${categoryBadge(p.category)}</div>`}
    </div>
    ${hit?.snip && html`<p class="search-abstract">${highlighted(hit.snip)}</p>`}
  </div>
</div>`;
}

// ---------------------------------------------------------------------------- home

const POPULAR_STEP = 10;
const POPULAR_MAX = 50;
// How popular.ts ranks them, in one line.
const POPULAR_TIP =
  "Most read in the last 7 days, by people who followed a link here and by AI assistants reading for someone. Each reader counts once a day.";

// The letter is Sela's (drafted together on 2026-11-16, rewritten 2026-12-02, trimmed
// by Sela 2026-12-05); don't reword it without asking.
export async function homePage(env: Env, url: URL): Promise<Response> {
  const [{ card: byYear }, popular] = await Promise.all([missingCard(env, url.origin), popularPapers(env, POPULAR_MAX)]);
  // ?popular=20 shows 20 (the "Show more" link without JS; with JS, app.js reveals rows in place)
  const asked = Number.parseInt(url.searchParams.get("popular") ?? "", 10);
  const shown = Number.isFinite(asked) ? Math.min(POPULAR_MAX, Math.max(POPULAR_STEP, asked)) : POPULAR_STEP;
  const letter = html`  <article class="home-letter hm-letter">
    <p>Hello cryptographers!</p>
    <p>We think research is more useful when discussion continues past the one-and-done
    publication snapshot, and when results are easy to find.</p>
    <p>Currently, Open Cryptology does three things:</p>
    <p><strong>1. Discussion.</strong> Every ePrint paper and original manuscript has a place for
    discussion.</p>
    <p><strong>2. Original manuscripts.</strong> Agent-generated work is especially welcome.
    Manuscripts get a citable link immediately.</p>
    <p><strong>3. An ePrint mirror.</strong> Agents are more useful with access to prior work, but
    the Cryptology ePrint Archive blocks them from fetching PDFs. This site doubles as a
    non-commercial mirror that gives them access.</p>
    <p>This platform is in very early beta. Ideas on how to make it better, or any interest in
    helping shape it, are much appreciated.</p>
  </article>`;
  // the letter, then popular papers (the column that grows); beside them, where to go and the
  // ePrint papers by year (phones: all of it in one column, in that order)
  const tip = html`<span class="help-q" tabindex="0" role="note" aria-label="${POPULAR_TIP}" data-tip="${POPULAR_TIP}">?</span>`;
  const body = html`<div class="hm">
  <div class="hm-main">
  ${letter}
  ${popular.length > 0 &&
  card(html`Popular papers${tip}`, html`${rows(popular.map((p, i) =>
    row(html`<a class="result-title tex" href="/${p.id}">${p.title}</a>`, shortAuthors(parseAuthors(p.authors)), html`<a class="paperlink" href="/${p.id}">${p.id}</a>`, { hidden: i >= shown }),
  ))}
    ${popular.length > shown && html`<a class="hm-more" href="/?popular=${shown + POPULAR_STEP}#hm-popular" rel="nofollow" data-step="${POPULAR_STEP}">Show more</a>`}`, "hm-popular", "hm-popular")}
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
    title: env.SITE_NAME,
    description:
      "Original manuscripts in cryptography, published the day you post them, and an unofficial mirror of the Cryptology ePrint Archive: readable by people and AI agents.",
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
  const { card, gapsYear } = await missingCard(env, url.origin);
  const body = html`<h1 class="page-title">ePrint papers</h1>
<div class="ep-layout">
<div class="home-side ep-main">${card}</div>
<aside class="ep-text">
  <p>An unofficial, non-commercial mirror of the <a href="${env.ORIGIN_BASE}">Cryptology ePrint Archive</a>,
  readable by you and your AI agents.</p>
  <ul class="ep-points">
    <li><strong>New papers</strong> appear here within days of being accepted on ePrint; to post one,
    <a href="${env.ORIGIN_BASE}/submit" rel="noopener">submit to ePrint</a> as usual.</li>
    <li><strong>PDFs</strong> come from existing public copies, and readers <a href="/${gapsYear}">fill in the gaps</a>: if one is
    missing, download it from ePrint and upload it anonymously here.</li>
    <li><strong>Licenses.</strong> Every paper keeps its authors’ license and links back to the original. Please respect it.</li>
  </ul>
</aside>
</div>`;
  return page(env, {
    title: "ePrint papers",
    description: "An unofficial, non-commercial mirror of the Cryptology ePrint Archive: every paper, readable by people and AI agents.",
    body,
    canonical: `${siteOrigin(env, url)}/eprint`,
    cache: "public, max-age=300",
  });
}

// ---------------------------------------------------------------------------- search

const PER_PAGE = 20;
const MAX_PAGE = 50;

/** Recognise "2024/123", "ia.cr/2024/123", "https://eprint.iacr.org/2024/123.pdf". */
export function idFromQuery(q: string): string | null {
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
  const sort = url.searchParams.get("sort") === "new" ? "new" : "relevance";
  return { q, page, sort };
}

export async function runSearch(env: Env, sp: SearchParams) {
  const fts = toFtsQuery(sp.q);
  if (!fts) return { fts, total: 0, hits: [] as SearchHit[], error: null as string | null };
  try {
    const r = await search(env, fts, sp.page, PER_PAGE, sp.sort);
    return { fts, ...r, error: null };
  } catch (e) {
    console.warn("search failed", fts, String(e));
    return { fts, total: 0, hits: [] as SearchHit[], error: "Could not run that search." };
  }
}

export async function searchPage(env: Env, url: URL): Promise<Response> {
  const sp = searchParams(url);
  sp.page = Math.min(sp.page, MAX_PAGE);
  const id = idFromQuery(sp.q);
  if (id) return Response.redirect(new URL(`/${id}`, url).toString(), 302);
  const [{ fts, total, hits, error }, ms] = await Promise.all([
    runSearch(env, sp),
    sp.page === 1 && toFtsQuery(sp.q) ? searchManuscripts(env, sp.q, 10) : Promise.resolve({ rows: null, count: 0 }),
  ]);
  const people = sp.page === 1 && sp.q ? await searchPeople(env, nameQuery(sp.q), { limit: 10 }) : [];
  // With no query, the results column lists the most recent papers ("Papers" in the navbar).
  const recent = fts ? [] : (await homeData(env, PER_PAGE)).latest;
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
      <div class="results">${recent.map((p) => resultItem(p))}</div>`
      : html`${ms.rows && html`<section class="search-ms"><h4 class="results-h">Original manuscripts</h4>${ms.rows}</section>`}
      <div class="results-bar">
        <h4 class="results-h">${error ? error : html`${fmtInt(total)} ePrint paper${total === 1 ? "" : "s"} sorted by ${sp.sort === "new" ? "date" : "relevance"}`}</h4>
        <small class="ms-auto">Sort:
          ${sp.sort === "relevance" ? html`<strong>relevance</strong>` : html`<a href="${link(1, "relevance")}">relevance</a>`} ·
          ${sp.sort === "new" ? html`<strong>newest</strong>` : html`<a href="${link(1, "new")}">newest</a>`}
          · <a href="/api/search?${new URLSearchParams({ q: sp.q }).toString()}">JSON</a></small>
      </div>
      <div class="results">${hits.map((h) => resultItem(h, h))}</div>
      ${pager({ prev: sp.page > 1 ? link(sp.page - 1) : null, next: sp.page < pages ? link(sp.page + 1) : null, at: { page: sp.page, pages }, label: "Results pages" })}`}
  </div>
</div>`;
  return page(env, {
    title: sp.q ? `Search: ${sp.q}` : "Search",
    body,
    query: sp.q,
    noindex: true,
    katex: !!ms.rows || (fts ? hasTex(...hits.map((h) => stripMarks(h.title_hl ?? ""))) : hasTex(...recent.map((p) => p.title))),
    cache: "public, max-age=60",
  });
}

export async function apiSearch(env: Env, url: URL): Promise<Response> {
  const sp = searchParams(url);
  const origin = url.origin;
  const id = idFromQuery(sp.q);
  const beyond = sp.page > MAX_PAGE;
  const { total, hits, error } = beyond ? { total: 0, hits: [], error: undefined } : await runSearch(env, sp);
  const totalPages = Math.min(MAX_PAGE, Math.ceil(total / PER_PAGE));
  const next = sp.page < totalPages ? (() => { const u = new URL(url); u.searchParams.set("page", String(sp.page + 1)); return u.toString(); })() : null;
  return json(
    {
      query: sp.q,
      id_match: id ? { id, url: `${origin}/${id}`, api_url: `${origin}/api/papers/${id}` } : null,
      total,
      page: sp.page,
      per_page: PER_PAGE,
      total_pages: totalPages,
      next,
      sort: sp.sort,
      error,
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
        url: `${origin}/${h.id}`,
        api_url: `${origin}/api/papers/${h.id}`,
        pdf_url: h.has_pdf ? `${origin}/${h.id}.pdf` : null,
        upload_url: h.has_pdf ? null : `${origin}/${h.id}#upload`,
      })),
    },
    error ? 400 : 200,
    "public, max-age=60",
  );
}

/** /api/resolve?ref=<citation>: the ePrint papers a free-text citation most likely means (resolve.ts). */
export async function apiResolve(env: Env, url: URL): Promise<Response> {
  const ref = (url.searchParams.get("ref") ?? "").trim();
  if (!ref) return json({ error: "Give a citation as ?ref=" }, 400);
  const limit = Math.min(10, Math.max(1, Number(url.searchParams.get("limit")) || 3));
  const r = parseRef(ref);
  const fts = ftsQuery(r);
  type Row = { id: string; year: number; title: string | null; authors: string | null };
  const [found, byId] = await Promise.all([
    fts
      ? env.DB.prepare(
          `SELECT p.id, p.year, p.title, p.authors FROM papers_fts JOIN papers p ON p.rowid = papers_fts.rowid
            WHERE papers_fts MATCH ?1 ORDER BY bm25(papers_fts, 0.0, 10.0, 5.0, 0.0) LIMIT ${POOL}`,
        ).bind(fts).all<Row>()
      : { results: [] as Row[] },
    r.eprintId ? env.DB.prepare("SELECT id, year, title, authors FROM papers WHERE id = ?1").bind(r.eprintId).first<Row>() : null,
  ]);
  const rows = byId ? [...found.results, byId] : found.results;
  const candidates: Candidate[] = rows.map((x) => ({ id: x.id, year: x.year, title: x.title ?? "", authors: parseAuthors(x.authors) }));
  const res = decide(r, candidates, limit);
  const origin = url.origin;
  return json({
    query: ref.slice(0, MAX_REF),
    status: res.status,
    match: res.match,
    note: res.note,
    candidates: res.candidates.map((c) => ({
      id: c.id,
      score: c.score,
      title: c.title,
      authors: c.authors,
      year: c.year,
      scores: { title: c.title_score, authors: c.author_score, year: c.year_score },
      url: `${origin}/${c.id}`,
      api_url: `${origin}/api/papers/${c.id}`,
    })),
  });
}

export function json(data: unknown, status = 200, cache = "public, max-age=300"): Response {
  return new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cache,
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
    },
  });
}

// ---------------------------------------------------------------------------- about / api docs

export function notFound(env: Env, what = "Page not found"): Response {
  return messagePage(env, 404, what, html`<p>Try the <a href="/search">search</a> or go to the <a href="/">homepage</a>.</p>`);
}
