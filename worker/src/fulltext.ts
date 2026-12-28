// The text of each paper's default PDF and each original manuscript's latest version (one row per PDF page, in the TEXT database: see
// db/text-schema.sql, written by pipeline/extract_text.py): full-text search
// (/api/fulltext, and fulltext: terms in /api/search) and the text of a paper as Markdown
// (/YYYY/NNN.md, optionally ?page=N). The text is machine-generated, for search; the PDF is the
// source of truth, and every response says so.
import { isOverloaded } from "./burst";
import { canonicalId, commentStats, getPaper, parseAuthors, type Env, type Paper } from "./db";
import { commentInfo, commentsFrontMatter, commentsLine, commentsNote, countJson, setCommentHeaders } from "./commentinfo";
import { HL_CLOSE, HL_OPEN, html, stripMarks } from "./html";
import { hasTex, messagePage, page } from "./layout";
import { licenseInfo } from "./license";
import { json } from "./pages";
import { siteOrigin } from "./seo";
import { agentUploadLine, uploadAsk } from "./apiupload";
import { holdable, unlisted } from "./early";

/** Said wherever we serve extracted text. */
export const TEXT_NOTE =
  "Machine-generated from the PDF for searchability; formulas, tables and figures may be garbled. The PDF is the source of truth: quote and cite it";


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

// Original manuscripts share the index as papers of made-up years, ten days to a year from here on:
// 2026-12-18/2 is year 3035, number 10002. So they sort before every paper, newest first, and the
// extractor (pipeline/extract_text.py manuscript_key) needs nothing else.
const MS_YEAR = 3000;
const MS_DAY0 = Date.UTC(2026, 0, 1) / 86400e3;
export const MANUSCRIPT_ID = /^(\d{4}-\d{2}-\d{2})\/(\d{1,4})$/;
/** Every manuscript's rowids are at most this, every paper's above it. */
export const MS_MAX_ROWID = pageRowid(MS_YEAR, 0, MAX_PAGE);

const msKey = (day: string, n: number): [number, number] => {
  const d = Date.parse(`${day}T00:00:00Z`) / 86400e3 - MS_DAY0;
  return [MS_YEAR + Math.floor(d / 10), (d % 10) * 1e4 + n];
};

/** The year and number a paper's or a manuscript's rowids are made of; null if `id` is neither. */
export function textKey(id: string): [number, number] | null {
  const ms = MANUSCRIPT_ID.exec(id);
  if (ms) {
    const key = msKey(ms[1], Number(ms[2]));
    return key[0] >= MS_YEAR ? key : null; // no such day, or before the first manuscript
  }
  const p = /^(\d{4})\/(\d{1,6})$/.exec(id);
  return p && [Number(p[1]), Number(p[2])];
}

export function decodeRowid(r: number): { id: string; page: number } {
  const page = r % 1e4;
  const rest = (r - page) / 1e4;
  const num = 99999 - (rest % 1e5);
  const year = 9999 - (rest - (rest % 1e5)) / 1e5;
  if (year < MS_YEAR) return { id: canonicalId(year, num), page };
  const day = new Date(((year - MS_YEAR) * 10 + Math.floor(num / 1e4) + MS_DAY0) * 86400e3).toISOString().slice(0, 10);
  return { id: `${day}/${num % 1e4}`, page };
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

/** For the text's own pages: a busy database throws (a 503 to retry), never "no text". */
async function readTextDoc(env: Env, id: string): Promise<TextDoc | null> {
  return env.TEXT ? env.TEXT.prepare("SELECT * FROM docs WHERE paper_id = ?1").bind(id).first<TextDoc>() : null;
}

export async function textDoc(env: Env, id: string): Promise<TextDoc | null> {
  try {
    return await readTextDoc(env, id);
  } catch {
    return null; // the text database is optional: a paper page must never fail because of it
  }
}

/** The "text" field of a paper's JSON. */
export function textJson(origin: string, p: Pick<Paper, "id" | "pdf_sha256">, doc: TextDoc | null) {
  if (!doc) return null;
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
  gap?: [number, number]; // rowids inside it that are out: year: takes two ranges, its manuscripts and its papers
  error?: string;
}

/**
 * Parse a full-text query. Text terms are words, "phrases" and prefix* (3+ characters), all
 * required (AND), matched on one PDF page. `id:YYYY/NNN` searches one paper (or manuscript); `year:YYYY` or
 * `year:YYYY..YYYY` limits years. With `bareIsText` false (fulltext: inside /api/search), only
 * `fulltext:` terms are text terms and anything else is an error.
 */
export function parseTextQuery(q: string, bareIsText: boolean): TextQuery {
  const parts: string[] = [];
  let lo = 0;
  let hi = pageRowid(0, 0, MAX_PAGE);
  let years: [number, number] = [0, MS_YEAR - 1];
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
      const key = textKey(raw.trim());
      if (!key) return { fts: "", lo, hi, error: `id: takes a paper id like 2017/1230, not "${raw}".` };
      const [first, last] = paperRange(...key);
      [lo, hi] = [Math.max(lo, first), Math.min(hi, last)];
      continue;
    }
    if (op === "year") {
      const ym = /^(\d{4})(?:(?:\.\.|-)(\d{4}))?$/.exec(raw.trim());
      if (!ym) return { fts: "", lo, hi, error: `year: takes a year or a range like 2010..2017, not "${raw}".` };
      const a = +ym[1];
      const b = ym[2] ? +ym[2] : a;
      const [first, last] = a <= b ? [a, b] : [b, a];
      years = [Math.max(years[0], first), Math.min(years[1], last)];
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
  if (years[0] === 0 && years[1] === MS_YEAR - 1) return { fts: parts.join(" "), lo, hi };
  const papers: [number, number] = [Math.max(lo, pageRowid(years[1], 99999, 0)), Math.min(hi, pageRowid(years[0], 0, MAX_PAGE))];
  const [from, to] = [Math.max(years[0], 2026), years[1]];
  if (from > to) return { fts: parts.join(" "), lo: papers[0], hi: papers[1] };
  const ms: [number, number] = [Math.max(lo, pageRowid(...msKey(`${to}-12-31`, 9999), 0)), Math.min(hi, pageRowid(...msKey(`${from}-01-01`, 0), MAX_PAGE))];
  if (ms[0] > ms[1]) return { fts: parts.join(" "), lo: papers[0], hi: papers[1] };
  if (papers[0] > papers[1]) return { fts: parts.join(" "), lo: ms[0], hi: ms[1] };
  return { fts: parts.join(" "), lo: ms[0], hi: papers[1], gap: [ms[1] + 1, papers[0] - 1] };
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
  // Whole numbers of ours, written in: a bound number is a REAL (see pageRowid).
  const gap = tq.gap ? `AND rowid NOT BETWEEN ${tq.gap[0]} AND ${tq.gap[1]}` : "";
  const [count, rows] = await text.batch([
    text
      .prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM pages_fts WHERE pages_fts MATCH ?1 AND rowid BETWEEN CAST(?2 AS INTEGER) AND CAST(?3 AS INTEGER) ${gap} LIMIT ${COUNT_CAP + 1})`)
      .bind(tq.fts, tq.lo, tq.hi),
    text
      .prepare(
        `SELECT rowid AS r, snippet(pages_fts, 0, ?4, ?5, '…', 32) AS snip FROM pages_fts
          WHERE pages_fts MATCH ?1 AND rowid BETWEEN CAST(?2 AS INTEGER) AND CAST(?3 AS INTEGER) ${gap} ORDER BY rowid LIMIT ?6`,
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
    if (isOverloaded(e)) throw e; // a 503 to retry (index.ts)
    console.error("full-text search failed", q, (e as Error).message);
    return json({ query: q, error: `Full-text search failed: ${(e as Error).message}`, total: 0, results: [] }, 500, "no-store");
  }
  const ids = [...new Set(res.hits.map((h) => h.id))];
  const meta = new Map<string, HitMeta>();
  let comments: Awaited<ReturnType<typeof commentStats>> = null;
  if (ids.length) {
    const [r, cms] = await Promise.all([
      env.DB.prepare(
        `SELECT id, title, authors, license_code, withdrawn FROM papers WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})${
          ids.some((id) => MANUSCRIPT_ID.test(id))
            ? ` UNION ALL SELECT m.id, v.title, v.authors, 'CC BY', m.withdrawn_at IS NOT NULL FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id
                 WHERE m.id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) AND m.removed_at IS NULL
                   AND v.v = (SELECT max(v) FROM manuscript_versions WHERE manuscript_id = m.id)`
            : ""
        }`,
      )
        .bind(...ids)
        .all<HitMeta>(),
      commentStats(env, ids),
    ]);
    for (const m of r.results ?? []) meta.set(m.id, m);
    comments = cms;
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
      // A manuscript removed a moment ago may still have its text: never shown.
      results: res.hits.filter((h) => !MANUSCRIPT_ID.test(h.id) || meta.has(h.id)).map((h) => {
        const m = meta.get(h.id);
        return {
          id: h.id,
          page: h.page,
          snippet: h.snippet,
          title: m?.title ?? null,
          authors: parseAuthors(m?.authors),
          license: m?.license_code ?? null,
          withdrawn: !!m?.withdrawn,
          comments: countJson(origin, h.id, comments?.(h.id)),
          url: `${origin}/${h.id}`,
          api_url: `${origin}/api/${MANUSCRIPT_ID.test(h.id) ? "manuscripts" : "papers"}/${h.id}`,
          pdf_url: `${origin}/${h.id}.pdf#page=${h.page}`,
          text_url: `${origin}/${h.id}.md?page=${h.page}`,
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

/** What the text's pages say about the paper or manuscript it is of. */
export interface TextOf {
  id: string;
  title: string;
  authors: string[];
  sha: string | null; // its PDF now
  license: { code: string | null; url: string | null; label: string; attribution: string };
  withdrawn: string | boolean; // when, if known
}

const paperText = (env: Env, p: Paper): TextOf => ({
  id: p.id,
  title: p.title,
  authors: parseAuthors(p.authors),
  sha: p.pdf_sha256,
  license: licenseInfo(p, env.ORIGIN_BASE),
  withdrawn: p.withdrawn ? p.withdrawn_on ?? true : false,
});

/** The text of PDF pages first..last of a paper, one entry per page (empty pages kept). */
async function textPages(env: Env, id: string, first: number, last: number): Promise<[number, string][]> {
  const [year, num] = textKey(id)!;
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
  if (!p) return plain(404, (await unlisted(env, origin, year, num, id)).message, "public, max-age=60");
  const doc = await readTextDoc(env, id);
  if (!doc) {
    return plain(
      404,
      p.pdf_key ? `We have no text for this paper yet. The PDF: ${origin}/${id}.pdf` : `We have no PDF of this paper yet (${origin}/${id}). ${uploadAsk(origin, id)}`,
      "public, max-age=600",
    );
  }
  return markdown(env, url, paperText(env, p), doc);
}

/** /<id>.md of a manuscript (manuscripts.ts). */
export async function manuscriptMarkdown(env: Env, url: URL, t: TextOf): Promise<Response> {
  const doc = await readTextDoc(env, t.id);
  return doc ? markdown(env, url, t, doc) : plain(404, `We have no text for this manuscript yet. The PDF: ${url.origin}/${t.id}.pdf`, "public, max-age=60");
}

async function markdown(env: Env, url: URL, t: TextOf, doc: TextDoc): Promise<Response> {
  const { id, license: lic } = t;
  const origin = url.origin;
  const pageParam = url.searchParams.get("page");
  let first = 1;
  let last = doc.pages;
  if (pageParam !== null) {
    const n = /^\d{1,4}$/.test(pageParam) ? Number(pageParam) : NaN;
    if (!(n >= 1 && n <= doc.pages)) return plain(400, `page must be 1 to ${doc.pages}.`, "public, max-age=600");
    first = last = n;
  }
  const [pages, comments] = await Promise.all([textPages(env, id, first, last), commentInfo(env, id)]);

  const current = doc.pdf_sha256 === t.sha;
  const front = [
    "---",
    `id: ${JSON.stringify(id)}`,
    `title: ${JSON.stringify(t.title)}`,
    `authors: ${JSON.stringify(t.authors)}`,
    `license: ${JSON.stringify(lic.label)}`,
    ...(lic.url ? [`license_url: ${JSON.stringify(lic.url)}`] : []),
    `attribution: ${JSON.stringify(lic.attribution)}`,
    `pdf: ${JSON.stringify(`${origin}/${id}.pdf`)}`,
    `pdf_sha256: ${JSON.stringify(doc.pdf_sha256)}`,
    ...(current ? [] : ["from_current_pdf: false"]),
    `pages: ${doc.pages}`,
    ...(pageParam !== null ? [`page: ${first}`] : []),
    `note: ${JSON.stringify(`${TEXT_NOTE} (${origin}/${id}.pdf#page=N). Extracted with ${doc.extractor.split("/")[0]}.`)}`,
    ...(t.withdrawn ? [`withdrawn: ${JSON.stringify(t.withdrawn)}`] : []),
    ...commentsFrontMatter(origin, id, comments),
    "---",
    "",
    `# ${t.title}`,
    "",
    ...commentsNote(origin, id, comments),
    "",
  ];
  const body = front.join("\n") + pages.map(([n, s]) => `## Page ${n}\n\n${s.replace(/\s+$/, "")}\n`).join("\n");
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
  if (t.withdrawn) headers.set("x-withdrawn", "1");
  setCommentHeaders(headers, origin, id, comments);
  return new Response(body, { status: 200, headers });
}

/** GET /YYYY/NNN/text: the same text as a web page, the one copy of it that search engines may
 *  index (the .md stays noindex, so they see the text once). It is how a search for a phrase
 *  inside a paper can lead here; people and agents then go on to the PDF. Withdrawn papers and
 *  the error pages are noindex. */
export async function serveTextPage(env: Env, url: URL, year: number, num: number): Promise<Response> {
  const id = canonicalId(year, num);
  const p = await getPaper(env, id);
  if (!p)
    return messagePage(
      env,
      404,
      "Paper not found",
      (await holdable(env, year, num))
        ? html`<p>This paper isn’t in the mirror. New ePrint papers show up here within a few hours.</p>${agentUploadLine(url.origin, id)}`
        : html`<p>This paper isn’t in the mirror.</p>`,
    );
  const doc = await readTextDoc(env, id);
  if (!doc) {
    return messagePage(
      env,
      404,
      "No text yet",
      p.pdf_key
        ? html`<p>We have no text for this paper yet. Read <a href="/${id}.pdf">the PDF</a>.</p>`
        : html`<p>We have no PDF of <a href="/${id}">this paper</a> yet. <a href="/${id}#upload">Upload it</a>.</p>${agentUploadLine(url.origin, id)}`,
      { cache: "public, max-age=600" },
    );
  }
  return textPage(env, url, paperText(env, p), doc);
}

/** /<id>/text of a manuscript (manuscripts.ts). */
export async function manuscriptTextPage(env: Env, url: URL, t: TextOf): Promise<Response> {
  const doc = await readTextDoc(env, t.id);
  if (doc) return textPage(env, url, t, doc);
  return messagePage(env, 404, "No text yet", html`<p>We have no text for this manuscript yet. Read <a href="/${t.id}.pdf">the PDF</a>.</p>`, { cache: "public, max-age=60" });
}

async function textPage(env: Env, url: URL, t: TextOf, doc: TextDoc): Promise<Response> {
  const { id, authors, license: lic } = t;
  const ms = MANUSCRIPT_ID.test(id);
  const [pages, comments] = await Promise.all([textPages(env, id, 1, doc.pages), commentInfo(env, id)]);
  const origin = siteOrigin(env, url);
  const title = t.title || `Paper ${id}`;
  const body = html`<h4>Text of ${ms ? "original manuscript" : "paper"} <a href="/${id}">${id}</a></h4>
<h1 class="page-title tex">${title}</h1>
${authors.length > 0 && html`<p class="ft-by">${authors.join(", ")}</p>`}
<p class="ft-links"><a href="/${id}.pdf">PDF</a> · <a href="/${id}">${ms ? "Manuscript" : "Paper"} page</a> · <a href="/${id}.md" rel="nofollow">Markdown</a> · ${!ms && html`<a href="${env.ORIGIN_BASE}/${id}" rel="noopener">ePrint ↗</a> · `}${lic.url ? html`<a href="${lic.url}" rel="license noopener">${lic.label}</a>` : lic.label}</p>
${commentsLine(id, comments)}
<div class="alert alert-warning ft-note" role="note"><strong>For search only.</strong> This text was made from the PDF by a machine, so
formulas, tables and figures may be garbled. <a href="/${id}.pdf">The PDF</a> is the source of truth: quote and cite it.${doc.pdf_sha256 === t.sha ? "" : " It comes from an older PDF than the current one."}</div>
${pages.map(
  ([n, s]) => html`<section class="ft-page">
<h2 id="page-${n}"><a href="/${id}.pdf#page=${n}">Page ${n}</a></h2>
<pre class="ft-text">${s.replace(/\s+$/, "")}</pre>
</section>`,
)}`;
  return page(env, {
    title: `${id}: ${title} (full text)`,
    description: `The text of “${title}” (${ms ? "Open Cryptology" : "Cryptology ePrint Archive"} ${id}), machine-generated from the PDF for search. The PDF is the source of truth.`,
    body,
    width: "narrow",
    katex: hasTex(t.title, ...(comments?.posts ?? []).map((c) => c.title)),
    canonical: `${origin}/${id}/text`,
    ogType: "article",
    noindex: !!t.withdrawn,
    head: html`<link rel="alternate" type="text/markdown" href="/${id}.md">`,
    cache: "public, max-age=3600",
    headers: lic.url ? { link: `<${lic.url}>; rel="license"` } : undefined,
  });
}

/** Ids of the papers and manuscripts that have a text page worth indexing, with when the text was extracted. */
export async function textPageIds(env: Env): Promise<{ id: string; mod: string | null }[]> {
  if (!env.TEXT) return [];
  let docs: { paper_id: string; extracted_at: string | null }[];
  try {
    docs = (await env.TEXT.prepare("SELECT paper_id, extracted_at FROM docs").all<{ paper_id: string; extracted_at: string | null }>()).results ?? [];
  } catch {
    return []; // the text database is optional
  }
  const skip = await env.DB.prepare("SELECT id FROM papers WHERE withdrawn <> 0 UNION ALL SELECT id FROM manuscripts WHERE withdrawn_at IS NOT NULL OR removed_at IS NOT NULL").all<{ id: string }>();
  const out = new Set((skip.results ?? []).map((r) => r.id));
  return docs
    .filter((d) => !out.has(d.paper_id))
    .map((d) => ({ id: d.paper_id, mod: d.extracted_at }))
    .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}
