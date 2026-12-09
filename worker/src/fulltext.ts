// The text of each paper's default PDF (one row per PDF page, in the TEXT database: see
// db/text-schema.sql, written by pipeline/extract_text.py): full-text search
// (/api/fulltext, and fulltext: terms in /api/search) and the text of a paper as Markdown
// (/YYYY/NNN.md, optionally ?page=N). The text is machine-generated, for search; the PDF is the
// source of truth, and every response says so.
import { canonicalId, getPaper, parseAuthors, type Env, type Paper } from "./db";
import { HL_CLOSE, HL_OPEN, html, stripMarks } from "./html";
import { hasTex, messagePage, page } from "./layout";
import { licenseInfo } from "./license";
import { json } from "./pages";
import { siteOrigin } from "./seo";

/** Said wherever we serve extracted text. */
export const TEXT_NOTE =
  "Machine-generated from the PDF for searchability; formulas, tables and figures may be garbled. The PDF is the source of truth: quote and cite it";

/** Serve text extracted from BY-NC-ND papers? Their license allows verbatim copies only, so not
 *  for now; search still finds them and shows snippets. */
export const TEXT_FOR_ND = false;

export const PER_PAGE = 20;
/** Counts stop here ("total_is_lower_bound"): D1 bills a count by the rows it visits. */
export const COUNT_CAP = 1000;
const MAX_PAGE = 9999;
const MAX_QUERY = 1000; // characters of a query we read

/** rowid of a page: newest paper first, then pages in order (db/text-schema.sql). */
// D1 binds every JS number as REAL, and FTS5 uses a rowid constraint only against an INTEGER: bound
// rowids go through CAST(? AS INTEGER), or a lookup scans the whole table (a .md page read all
// 274k pages: 3.2 s against 0.3 ms).
export const pageRowid = (year: number, num: number, page: number): number =>
  (9999 - year) * 1e9 + (99999 - num) * 1e4 + page;

export function decodeRowid(r: number): { id: string; page: number } {
  const page = r % 1e4;
  const rest = (r - page) / 1e4;
  const num = 99999 - (rest % 1e5);
  const year = 9999 - (rest - (rest % 1e5)) / 1e5;
  return { id: canonicalId(year, num), page };
}

/** First and last rowid of a paper. */
const paperRange = (year: number, num: number): [number, number] => [pageRowid(year, num, 1), pageRowid(year, num, MAX_PAGE)];

export interface TextDoc {
  paper_id: string;
  pdf_sha256: string;
  extractor: string;
  pages: number;
  chars: number;
  extracted_at: string;
}

export async function textDoc(env: Env, id: string): Promise<TextDoc | null> {
  if (!env.TEXT) return null;
  try {
    return await env.TEXT.prepare("SELECT * FROM docs WHERE paper_id = ?1").bind(id).first<TextDoc>();
  } catch {
    return null; // the text database is optional: a paper page must never fail because of it
  }
}

/** May we serve this paper's extracted text? */
export const textAllowed = (p: Paper): boolean => TEXT_FOR_ND || !(p.license_code ?? "").includes("ND");

/** The "text" field of a paper's JSON. */
export function textJson(origin: string, p: Paper, doc: TextDoc | null) {
  if (!doc || !textAllowed(p)) return null;
  return {
    url: `${origin}/${p.id}.md`,
    pages: doc.pages,
    pdf_sha256: doc.pdf_sha256,
    from_current_pdf: doc.pdf_sha256 === p.pdf_sha256,
    extracted_at: doc.extracted_at,
    note: `${TEXT_NOTE} (${origin}/${p.id}.pdf#page=N).`,
  };
}

// ---------------------------------------------------------------------------- query

export interface TextQuery {
  fts: string; // FTS5 MATCH expression ("" = no text terms)
  lo: number; // rowid range
  hi: number;
  error?: string;
}

/**
 * Parse a full-text query. Text terms are words, "phrases" and prefix* (3+ characters), all
 * required (AND), matched on one PDF page. `id:YYYY/NNN` searches one paper; `year:YYYY` or
 * `year:YYYY..YYYY` limits years. With `bareIsText` false (fulltext: inside /api/search), only
 * `fulltext:` terms are text terms and anything else is an error.
 */
export function parseTextQuery(q: string, bareIsText: boolean): TextQuery {
  const parts: string[] = [];
  let lo = 0;
  let hi = pageRowid(0, 0, MAX_PAGE);
  const others: string[] = [];
  const re = /(?:(fulltext|id|year):)?(?:"([^"]*)"?|(\S+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q.slice(0, MAX_QUERY)))) {
    const op = m[1]?.toLowerCase();
    const raw = m[2] ?? m[3] ?? "";
    if (!op && m[3] !== undefined && /^[a-z]{2,12}:/i.test(raw)) {
      others.push(raw); // another operator (title:, author:, ...)
      continue;
    }
    if (op === "id") {
      const im = /^(\d{4})\/(\d{1,6})$/.exec(raw.trim());
      if (!im) return { fts: "", lo, hi, error: `id: takes a paper id like 2017/1230, not "${raw}".` };
      [lo, hi] = [Math.max(lo, paperRange(+im[1], +im[2])[0]), Math.min(hi, paperRange(+im[1], +im[2])[1])];
      continue;
    }
    if (op === "year") {
      const ym = /^(\d{4})(?:(?:\.\.|-)(\d{4}))?$/.exec(raw.trim());
      if (!ym) return { fts: "", lo, hi, error: `year: takes a year or a range like 2010..2017, not "${raw}".` };
      const a = +ym[1];
      const b = ym[2] ? +ym[2] : a;
      const [first, last] = a <= b ? [a, b] : [b, a];
      [lo, hi] = [Math.max(lo, pageRowid(last, 99999, 0)), Math.min(hi, pageRowid(first, 0, MAX_PAGE))];
      continue;
    }
    const isText = op === "fulltext" || (!op && bareIsText);
    if (!isText) {
      others.push(m[0]);
      continue;
    }
    const prefix = m[2] === undefined && raw.endsWith("*");
    const term = raw.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!term) continue;
    if (parts.length >= 16) break;
    parts.push(`"${term}"${prefix && [...term].length >= 3 ? "*" : ""}`);
  }
  if (others.length) {
    return {
      fts: "",
      lo,
      hi,
      error: `A fulltext: search can be combined only with id: and year:, not with ${others.slice(0, 3).join(" ")}.`,
    };
  }
  return { fts: parts.join(" "), lo, hi };
}

/** Does a /api/search query ask for full text? */
export const wantsFulltext = (q: string): boolean => /(?:^|\s)fulltext:/i.test(q);

// ---------------------------------------------------------------------------- search

export interface TextHit {
  id: string;
  page: number;
  rowid: number;
  snippet: string;
}

export async function searchText(
  text: D1Database,
  tq: TextQuery,
  after: number,
  limit = PER_PAGE,
): Promise<{ total: number; capped: boolean; hits: TextHit[]; more: boolean }> {
  const lo = Math.max(tq.lo, after + 1);
  const [count, rows] = await text.batch([
    text
      .prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM pages_fts WHERE pages_fts MATCH ?1 AND rowid BETWEEN CAST(?2 AS INTEGER) AND CAST(?3 AS INTEGER) LIMIT ${COUNT_CAP + 1})`)
      .bind(tq.fts, tq.lo, tq.hi),
    text
      .prepare(
        `SELECT rowid AS r, snippet(pages_fts, 0, ?4, ?5, '…', 32) AS snip FROM pages_fts
          WHERE pages_fts MATCH ?1 AND rowid BETWEEN CAST(?2 AS INTEGER) AND CAST(?3 AS INTEGER) ORDER BY rowid LIMIT ?6`,
      )
      .bind(tq.fts, lo, tq.hi, HL_OPEN, HL_CLOSE, limit + 1),
  ]);
  const n = Number((count.results?.[0] as { n?: number } | undefined)?.n ?? 0);
  const all = (rows.results ?? []) as { r: number; snip: string }[];
  const hits = all.slice(0, limit).map((x) => {
    const r = Number(x.r);
    return { ...decodeRowid(r), rowid: r, snippet: stripMarks(String(x.snip ?? "")).replace(/\s+/g, " ").trim() };
  });
  return { total: Math.min(n, COUNT_CAP), capped: n > COUNT_CAP, hits, more: all.length > limit };
}

interface HitMeta {
  id: string;
  title: string;
  authors: string;
  license_code: string | null;
  withdrawn: number;
}

/** GET /api/fulltext?q=... (and /api/search?q=...fulltext:...). */
export async function apiFulltext(env: Env, url: URL, q: string, bareIsText: boolean): Promise<Response> {
  const origin = url.origin;
  if (!env.TEXT) return json({ error: "fulltext_unavailable", message: "Full-text search isn't available yet." }, 503, "no-store");
  const tq = parseTextQuery(q, bareIsText);
  if (!tq.error && !tq.fts) tq.error = 'Give at least one word or "phrase" to find in the papers\' text.';
  if (tq.error) return json({ query: q, error: tq.error, total: 0, results: [] }, 400, "public, max-age=60");
  const cursorParam = url.searchParams.get("cursor");
  const after = cursorParam && /^\d{1,16}$/.test(cursorParam) ? Number(cursorParam) : 0;
  let res: Awaited<ReturnType<typeof searchText>>;
  try {
    res = await searchText(env.TEXT, tq, after);
  } catch (e) {
    return json({ query: q, error: `Full-text search failed: ${(e as Error).message}`, total: 0, results: [] }, 500, "no-store");
  }
  const ids = [...new Set(res.hits.map((h) => h.id))];
  const meta = new Map<string, HitMeta>();
  if (ids.length) {
    const r = await env.DB.prepare(
      `SELECT id, title, authors, license_code, withdrawn FROM papers WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`,
    )
      .bind(...ids)
      .all<HitMeta>();
    for (const m of r.results ?? []) meta.set(m.id, m);
  }
  const next = res.more
    ? (() => {
        const u = new URL(url);
        u.searchParams.set("cursor", String(res.hits[res.hits.length - 1].rowid));
        u.searchParams.delete("page");
        return u.toString();
      })()
    : null;
  return json(
    {
      query: q,
      note: `Matches are in machine-generated text of each paper's PDF. ${TEXT_NOTE} (pdf_url).`,
      total: res.total,
      total_is_lower_bound: res.capped,
      per_page: PER_PAGE,
      next,
      results: res.hits.map((h) => {
        const m = meta.get(h.id);
        const nd = !!m && !TEXT_FOR_ND && (m.license_code ?? "").includes("ND");
        return {
          id: h.id,
          page: h.page,
          snippet: h.snippet,
          title: m?.title ?? null,
          authors: parseAuthors(m?.authors),
          license: m?.license_code ?? null,
          withdrawn: !!m?.withdrawn,
          url: `${origin}/${h.id}`,
          api_url: `${origin}/api/papers/${h.id}`,
          pdf_url: `${origin}/${h.id}.pdf#page=${h.page}`,
          text_url: nd ? null : `${origin}/${h.id}.md?page=${h.page}`,
        };
      }),
    },
    200,
    "public, max-age=300",
  );
}

// ---------------------------------------------------------------------------- a paper's text

function plain(status: number, body: string, cache = "public, max-age=300"): Response {
  return new Response(body.endsWith("\n") ? body : body + "\n", {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": cache,
      "access-control-allow-origin": "*",
      "x-robots-tag": "noindex",
    },
  });
}

/** The text of PDF pages first..last of a paper, one entry per page (empty pages kept). */
async function textPages(env: Env, year: number, num: number, first: number, last: number): Promise<[number, string][]> {
  const r = await env.TEXT!.prepare("SELECT rowid AS r, body FROM pages_fts WHERE rowid BETWEEN CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)")
    .bind(pageRowid(year, num, first), pageRowid(year, num, last))
    .all<{ r: number; body: string }>();
  const bodies = new Map<number, string>();
  for (const row of r.results ?? []) bodies.set(decodeRowid(Number(row.r)).page, row.body);
  const pages: [number, string][] = [];
  for (let n = first; n <= last; n++) pages.push([n, bodies.get(n) ?? ""]);
  return pages;
}

/** GET /YYYY/NNN.md (optionally ?page=N): front matter (metadata, license, the note), then the
 *  text under one "## Page N" heading per PDF page. */
export async function serveText(env: Env, url: URL, year: number, num: number): Promise<Response> {
  const id = canonicalId(year, num);
  const origin = url.origin;
  const p = await getPaper(env, id);
  if (!p) return plain(404, "This paper isn’t in the mirror.", "public, max-age=60");
  const lic = licenseInfo(p, env.ORIGIN_BASE);
  if (!textAllowed(p)) {
    return plain(
      403,
      `This paper is licensed ${lic.label}, which allows verbatim copies only, so we don't serve text extracted from it. The PDF: ${origin}/${id}.pdf`,
      "public, max-age=3600",
    );
  }
  const doc = await textDoc(env, id);
  if (!doc) {
    return plain(
      404,
      p.pdf_key ? `We have no text for this paper yet. The PDF: ${origin}/${id}.pdf` : `We have no PDF of this paper yet: ${origin}/${id}`,
      "public, max-age=600",
    );
  }
  const pageParam = url.searchParams.get("page");
  let first = 1;
  let last = doc.pages;
  if (pageParam !== null) {
    const n = /^\d{1,4}$/.test(pageParam) ? Number(pageParam) : NaN;
    if (!(n >= 1 && n <= doc.pages)) return plain(400, `page must be 1 to ${doc.pages}.`, "public, max-age=600");
    first = last = n;
  }
  const pages = await textPages(env, year, num, first, last);

  const current = doc.pdf_sha256 === p.pdf_sha256;
  const front = [
    "---",
    `id: ${JSON.stringify(id)}`,
    `title: ${JSON.stringify(p.title)}`,
    `authors: ${JSON.stringify(parseAuthors(p.authors))}`,
    `license: ${JSON.stringify(lic.label)}`,
    ...(lic.url ? [`license_url: ${JSON.stringify(lic.url)}`] : []),
    `attribution: ${JSON.stringify(lic.attribution)}`,
    `pdf: ${JSON.stringify(`${origin}/${id}.pdf`)}`,
    `pdf_sha256: ${JSON.stringify(doc.pdf_sha256)}`,
    ...(current ? [] : ["from_current_pdf: false"]),
    `pages: ${doc.pages}`,
    ...(pageParam !== null ? [`page: ${first}`] : []),
    `note: ${JSON.stringify(`${TEXT_NOTE} (${origin}/${id}.pdf#page=N). Extracted with ${doc.extractor.split("/")[0]}.`)}`,
    ...(p.withdrawn ? [`withdrawn: ${JSON.stringify(p.withdrawn_on ?? true)}`] : []),
    "---",
    "",
    `# ${p.title}`,
    "",
    "",
  ];
  const body = front.join("\n") + pages.map(([n, t]) => `## Page ${n}\n\n${t.replace(/\s+$/, "")}\n`).join("\n");
  const headers = new Headers({
    "content-type": "text/markdown; charset=utf-8",
    "cache-control": "public, max-age=3600",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
    "x-pdf-sha256": doc.pdf_sha256,
    "x-pages": String(doc.pages),
  });
  if (lic.url) headers.set("link", `<${lic.url}>; rel="license"`);
  if (lic.code) headers.set("x-license", lic.code);
  if (!current) headers.set("x-text-from-older-pdf", "1");
  if (p.withdrawn) headers.set("x-withdrawn", "1");
  return new Response(body, { status: 200, headers });
}

/** GET /YYYY/NNN/text: the same text as a web page, the one copy of it that search engines may
 *  index (the .md stays noindex, so they see the text once). It is how a search for a phrase
 *  inside a paper can lead here; people and agents then go on to the PDF. Withdrawn papers and
 *  the error pages are noindex. */
export async function serveTextPage(env: Env, url: URL, year: number, num: number): Promise<Response> {
  const id = canonicalId(year, num);
  const p = await getPaper(env, id);
  if (!p) return messagePage(env, 404, "Paper not found", html`<p>This paper isn’t in the mirror.</p>`);
  const lic = licenseInfo(p, env.ORIGIN_BASE);
  if (!textAllowed(p)) {
    return messagePage(
      env,
      403,
      "No text for this paper",
      html`<p>This paper is licensed ${lic.label}, which allows verbatim copies only, so we don’t serve text extracted from it.
      Read <a href="/${id}.pdf">the PDF</a>.</p>`,
      { cache: "public, max-age=3600" },
    );
  }
  const doc = await textDoc(env, id);
  if (!doc) {
    return messagePage(
      env,
      404,
      "No text yet",
      p.pdf_key
        ? html`<p>We have no text for this paper yet. Read <a href="/${id}.pdf">the PDF</a>.</p>`
        : html`<p>We have no PDF of <a href="/${id}">this paper</a> yet.</p>`,
      { cache: "public, max-age=600" },
    );
  }
  const pages = await textPages(env, year, num, 1, doc.pages);
  const origin = siteOrigin(env, url);
  const title = p.title || `Paper ${id}`;
  const authors = parseAuthors(p.authors);
  const body = html`<h4>Text of paper <a href="/${id}">${id}</a></h4>
<h1 class="page-title tex">${title}</h1>
${authors.length > 0 && html`<p class="ft-by">${authors.join(", ")}</p>`}
<p class="ft-links"><a href="/${id}.pdf">PDF</a> · <a href="/${id}">Paper page</a> · <a href="/${id}.md" rel="nofollow">Markdown</a> · <a href="${env.ORIGIN_BASE}/${id}" rel="noopener">ePrint ↗</a> · ${lic.url ? html`<a href="${lic.url}" rel="license noopener">${lic.label}</a>` : lic.label}</p>
<div class="alert alert-warning ft-note" role="note"><strong>For search only.</strong> This text was made from the PDF by a machine, so
formulas, tables and figures may be garbled. <a href="/${id}.pdf">The PDF</a> is the source of truth: quote and cite it.${doc.pdf_sha256 === p.pdf_sha256 ? "" : " It comes from an older PDF than the current one."}</div>
${pages.map(
  ([n, t]) => html`<section class="ft-page">
<h2 id="page-${n}"><a href="/${id}.pdf#page=${n}">Page ${n}</a></h2>
<pre class="ft-text">${t.replace(/\s+$/, "")}</pre>
</section>`,
)}`;
  return page(env, {
    title: `${id}: ${title} (full text)`,
    description: `The text of “${title}” (Cryptology ePrint Archive ${id}), machine-generated from the PDF for search. The PDF is the source of truth.`,
    body,
    width: "narrow",
    katex: hasTex(p.title),
    canonical: `${origin}/${id}/text`,
    ogType: "article",
    noindex: !!p.withdrawn,
    head: html`<link rel="alternate" type="text/markdown" href="/${id}.md">`,
    cache: "public, max-age=3600",
    headers: lic.url ? { link: `<${lic.url}>; rel="license"` } : undefined,
  });
}

/** Which of these papers have a text page: text extracted, license allows it, not withdrawn. */
export async function haveTextPage(env: Env, ids: string[]): Promise<Set<string>> {
  if (!env.TEXT || !ids.length) return new Set();
  const marks = ids.map((_, i) => `?${i + 1}`).join(",");
  try {
    const [docs, skip] = await Promise.all([
      env.TEXT.prepare(`SELECT paper_id FROM docs WHERE paper_id IN (${marks})`).bind(...ids).all<{ paper_id: string }>(),
      env.DB.prepare(`SELECT id FROM papers WHERE id IN (${marks}) AND (withdrawn <> 0${TEXT_FOR_ND ? "" : " OR license_code LIKE '%ND%'"})`)
        .bind(...ids)
        .all<{ id: string }>(),
    ]);
    const out = new Set((skip.results ?? []).map((r) => r.id));
    return new Set((docs.results ?? []).map((r) => r.paper_id).filter((id) => !out.has(id)));
  } catch {
    return new Set(); // the text database is optional: a list must never fail because of it
  }
}

/** Ids of the papers that have a text page worth indexing, with when the text was extracted. */
export async function textPageIds(env: Env): Promise<{ id: string; mod: string | null }[]> {
  if (!env.TEXT) return [];
  let docs: { paper_id: string; extracted_at: string | null }[];
  try {
    docs = (await env.TEXT.prepare("SELECT paper_id, extracted_at FROM docs").all<{ paper_id: string; extracted_at: string | null }>()).results ?? [];
  } catch {
    return []; // the text database is optional
  }
  const skip = await env.DB.prepare(`SELECT id FROM papers WHERE withdrawn <> 0${TEXT_FOR_ND ? "" : " OR license_code LIKE '%ND%'"}`).all<{ id: string }>();
  const out = new Set((skip.results ?? []).map((r) => r.id));
  return docs
    .filter((d) => !out.has(d.paper_id))
    .map((d) => ({ id: d.paper_id, mod: d.extracted_at }))
    .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}
