// Relevance order for /search and /api/search: ranked lists fused with reciprocal rank fusion
// (RRF), then each result's best PDF page. Measured on an eval set (45 queries from a literature
// review, 100 from random body paragraphs):
//   - papers matching all terms in title/authors/abstract (the main DB's papers_fts), weight 3, so
//     navigational queries (a title, an author, a scheme's name) keep their first place;
//   - papers matching any term there, weight 1;
//   - papers matching any term in title/authors/abstract/text (the TEXT DB's paper_fts), weight 1;
//   - for a one-word name (coinedExpr), papers with it in their title, oldest first, weight 3: the
//     paper that named Kyber or PLONK has the name in its title like a hundred later ones, but first;
//   - for queries of 4+ content terms, papers whose title and abstract mean something close
//     (dense.ts, Workers AI + Vectorize), weight 1;
//   - papers whose text has the query's words close together, as typed (nearExpr: a phrase or
//     sentence without quotes), weight 8, and the stricter list of papers with its runs of words
//     between stopwords as exact phrases, near each other (chunkExpr), weight 8. On 60 phrases
//     copied from papers' pages, the paper was in the top 10 for 17% without them, 85% with the
//     first, 87% with both (MRR .09 / .75 / .81); the other sets gained a little.
// Without the TEXT database (or before paper_fts is filled) the other lists still rank.
import { chunkExpr, ftsExpr, nearExpr, queryTerms, type Env, type ListItem, type SearchHit, type Term } from "./db";
import { porter } from "./stem";
import { HL_CLOSE, HL_OPEN } from "./html";
import { COMMON_META, COMMON_PAPER, FREQUENT_PAPER } from "./common";
import { decodeRowid, MS_MAX_ROWID, pageRowid } from "./fulltext";
import { denseList } from "./dense";

const LIST = 100; // results taken from each list
export const RANKED_MAX = 200; // results of the fused list
const RRF_K = 20;
const WEIGHTS = [3, 1, 1, 3, 1, 8, 8, 16];
/** Tokens allowed between the query's words beyond the query's own length (a word added or left out). */
const NEAR_SLACK = 1;
/** Don't wait for the dense list when this few papers (from 1) hold every term in their metadata:
 *  a title or title-and-author lookup, which the word lists answer. 56% of real 4+ term searches
 *  (2026-12-08); offline MRR review .612 -> .610, passages .671 -> .669, phrases the same. */
const DENSE_SKIP_MAX = 3;

/** Does the query have a word in under 10% of papers (not a prefix*)? Then bm25 is cheap and
 *  telling enough to pick a paper's best page by. */
export const hasRareTerm = (ts: Term[]): boolean =>
  ts.some((t) => !t.col && !t.prefix && t.text.toLowerCase().split(" ").some((w) => !FREQUENT_PAPER.has(porter(w))));

/** A one-word query that names something (the word is in under 10% of papers: "Kyber", not
 *  "lattice"): an expression for papers with it in their title, or "". */
export function coinedExpr(ts: Term[]): string {
  if (ts.length !== 1 || ts[0].col || ts[0].quoted) return "";
  const t = ts[0];
  if (t.text.toLowerCase().split(" ").some((w) => FREQUENT_PAPER.has(porter(w)))) return "";
  return `title : "${t.text}"${t.prefix ? "*" : ""}`;
}

/** Reciprocal rank fusion: score(d) = sum over lists of weight / (k + rank), rank from 1. */
export function fuse(lists: string[][], weights: number[], k = RRF_K, max = RANKED_MAX): string[] {
  const score = new Map<string, number>();
  lists.forEach((l, i) => l.forEach((id, r) => score.set(id, (score.get(id) ?? 0) + (weights[i] ?? 1) / (k + r + 1))));
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([id]) => id);
}

export interface RankedHit extends SearchHit {
  /** "all": the paper has every term (in its metadata or its text); "some": only some. */
  match: "all" | "some";
  /** The PDF page that matches best, and a snippet of it (papers with text only). */
  page: number | null;
  page_snip: string | null;
  /** The page has the query's words close together, as typed (a phrase or sentence). */
  page_near: boolean;
}

export interface Ranked {
  total: number; // length of the ranked list (at most RANKED_MAX)
  totalAllTerms: number; // papers with every term in title/authors/abstract
  hits: RankedHit[];
  /** ms: the ranked lists (first round trip), then the results' details (second), and in the
   *  second its two parts: the page's rows (main DB) and their best pages (TEXT DB). */
  timing: { lists: number; details: number; rows: number; pages: number; dense: number };
  /** Where the first round trip's queries ran: D1 region, "*" when the primary answered. */
  servedBy: string;
  /** Where each part of the second ran, and the SQL time D1 reports for it. */
  detailsBy: string;
  /** The dense list's steps in ms, e.g. "ai 80 vec 40", or where it timed out ("timeout" while
   *  embedding, "ai 300 timeout" in Vectorize), "cache" from the colo's cache, "lookup" when the search
   *  didn't wait for it (DENSE_SKIP_MAX); "" when it didn't run. */
  denseBy: string;
}

const where = (m: D1Meta | undefined): string =>
  m ? `${m.served_by_region ?? "?"}${m.served_by_primary ? "*" : ""}` : "-";

/** A batch's region and summed SQL time, e.g. "WNAM sql 23". */
const batchWhere = (rs: D1Result[]): string =>
  rs.length ? `${where(rs[0].meta)} sql ${Math.round(rs.reduce((n, r) => n + (r.meta?.duration ?? 0), 0))}` : "-";

/** A promise and how long it took to settle, in ms. */
const timed = async <T>(p: Promise<T>): Promise<[T, number]> => {
  const t = Date.now();
  const v = await p;
  return [v, Date.now() - t];
};

const META_COLS = `p.id, p.year, p.num, p.title, p.authors, p.category, p.license_code, p.submitted,
  p.withdrawn, p.withdrawn_on, (p.pdf_key IS NOT NULL) AS has_pdf`;

/** One metadata list: paper ids by bm25. Ranked inside the index first, then only the top rows
 *  join papers: joining every match (and highlighting it) cost 3-5 times as much. */
const metaList = (env: Env, expr: string) =>
  env.DB.prepare(
    `WITH top AS (
       SELECT rowid AS r, bm25(papers_fts, 0.0, 10.0, 5.0, 1.0) AS s FROM papers_fts
        WHERE papers_fts MATCH ?1 ORDER BY s LIMIT ${LIST})
     SELECT p.id FROM top CROSS JOIN papers p ON p.rowid = top.r ORDER BY top.s`,
  ).bind(expr);

/** The page's results: their metadata, and highlights of the query's words where their title,
 *  authors or abstract hold any (papers found through their text only have none). */
const sliceRows = (env: Env, ids: string[], hlExpr: string) => [
  env.DB.prepare(`SELECT ${META_COLS} FROM json_each(?1) j CROSS JOIN papers p ON p.id = j.value`).bind(JSON.stringify(ids)),
  env.DB.prepare(
    `SELECT p.id,
            highlight(papers_fts, 1, ?3, ?4) AS title_hl,
            highlight(papers_fts, 2, ?3, ?4) AS authors_hl,
            snippet(papers_fts, 3, ?3, ?4, '…', 36) AS snip
       FROM json_each(?1) j CROSS JOIN papers p ON p.id = j.value
            CROSS JOIN papers_fts ON papers_fts.rowid = p.rowid
      WHERE papers_fts MATCH ?2`,
  ).bind(JSON.stringify(ids), hlExpr, HL_OPEN, HL_CLOSE),
];

const paperRowid = (id: string): number => {
  const [y, n] = id.split("/").map(Number);
  return pageRowid(y, n, 0);
};

/** The TEXT database's lists, in one batch: papers by bm25 over title/authors/abstract/text
 *  (`expr`), papers whose text has the query's words close together (`near`), and its runs of
 *  words as phrases (`chunk`). [] without it. Papers only: manuscripts have their own list
 *  (manuscripts.ts matchingManuscripts). */
async function textList(env: Env, expr: string, near: string, chunk: string): Promise<{ ids: string[]; nearIds: string[]; chunkIds: string[]; meta?: D1Meta }> {
  const none = { ids: [], nearIds: [], chunkIds: [] };
  if (!env.TEXT || (!expr && !near)) return none;
  const T = env.TEXT;
  const list = (e: string) =>
    T.prepare(`SELECT rowid AS r FROM paper_fts WHERE paper_fts MATCH ?1 AND rowid > ${MS_MAX_ROWID} ORDER BY bm25(paper_fts, 20.0, 10.0, 5.0, 1.0) LIMIT ${LIST}`).bind(e);
  const ids = (r?: D1Result) => ((r?.results ?? []) as { r: number }[]).map((x) => decodeRowid(Number(x.r)).id);
  try {
    const exprs = [expr, near, chunk];
    const stmts = exprs.filter(Boolean).map(list);
    const rs = stmts.length === 1 ? [await stmts[0].all()] : await T.batch(stmts);
    const at = (i: number) => (exprs[i] ? ids(rs[exprs.slice(0, i).filter(Boolean).length]) : []);
    return { ids: at(0), nearIds: at(1), chunkIds: at(2), meta: rs[0]?.meta };
  } catch (e) {
    console.warn("paper_fts search failed", expr, near, chunk, String(e));
    return none; // the text index is optional: search still ranks on metadata
  }
}

/** For papers with text: which have every term, and each one's best page (best bm25 among its
 *  pages, picked first so that only that page gets a snippet: 2-4 times faster than a snippet of
 *  every matching page). The pick uses only the query's rarer terms (pickExpr): bm25 counts every
 *  term over the whole index again in each paper's statement, ~4 ms a paper for a word such as
 *  "threshold"; the snippet, which counts nothing, highlights all of pageExpr. With no rare term at
 *  all ("zero knowledge", lattic*, "the security of") the first matching page is taken instead:
 *  bm25 over such terms cost 10-15 ms a paper and has little to tell pages apart with. */
/** Terms a best page's snippet highlights: all page terms for short queries; for long ones (pasted
 *  titles) the rare terms that picked the page: snippet() costs ~3 ms a page with 8 terms. */
export const snippetExpr = (pageExpr: string, pickExpr: string): string =>
  pageExpr.split(" OR ").length > 4 && pickExpr ? pickExpr : pageExpr;

async function textDetails(env: Env, ids: string[], allExpr: string, pageExpr: string, pickExpr: string, byRank: boolean, near = "", nearSnip = "", chunk = "") {
  const all = new Set<string>();
  const best = new Map<string, { page: number; snip: string; near: boolean }>();
  let by = "-";
  if (!env.TEXT || !ids.length) return { all, best, by };
  const T = env.TEXT;
  const ph = ids.map((_, i) => `CAST(?${i + 2} AS INTEGER)`).join(",");
  const stmts = [T.prepare(`SELECT rowid AS r FROM paper_fts WHERE paper_fts MATCH ?1 AND rowid IN (${ph})`).bind(allExpr, ...ids.map(paperRowid))];
  // One statement for every paper's best page by bm25 among the pages matching `pick`: bm25
  // recounts each term over the whole index once per statement, so 20 statements paid it 20 times
  // (~2-15 ms each). Paper rowids are integers we computed, written inline (D1 binds numbers as
  // REAL, and FTS5 then ignores the range).
  const los = ids.map(paperRowid);
  const ranges = los.map((lo) => `rowid BETWEEN ${lo + 1} AND ${lo + 9999}`).join(" OR ");
  const bestPages = (snip: string, pick: string) =>
    T.prepare(
      `WITH s AS (
         SELECT rowid AS r, bm25(pages_fts) AS o FROM pages_fts
          WHERE pages_fts MATCH ?2 AND rowid BETWEEN ${Math.min(...los) + 1} AND ${Math.max(...los) + 9999} AND (${ranges})),
       b AS (SELECT r FROM (SELECT r, row_number() OVER (PARTITION BY r / 10000 ORDER BY o, r) AS n FROM s) WHERE n = 1)
       SELECT pages_fts.rowid AS r, snippet(pages_fts, 0, ?3, ?4, '…', 32) AS snip
         FROM b CROSS JOIN pages_fts ON pages_fts.rowid = b.r WHERE pages_fts MATCH ?1`,
    ).bind(snip, pick, HL_OPEN, HL_CLOSE);
  if (pageExpr && byRank) {
    stmts.push(bestPages(snippetExpr(pageExpr, pickExpr), pickExpr));
  } else if (pageExpr) {
    // first matching page of each paper: a cheap seek per paper, no whole-index counts
    for (const id of ids) {
      const lo = paperRowid(id);
      stmts.push(
        // A join, not "rowid = (subquery)": when no page matches, FTS5 takes rowid = NULL for no
        // constraint and snippets every matching page in the index (1.2 s, and another paper's page).
        T.prepare(
          `WITH b AS (
             SELECT rowid AS r FROM pages_fts WHERE pages_fts MATCH ?6 AND rowid BETWEEN CAST(?2 AS INTEGER) AND CAST(?3 AS INTEGER)
              ORDER BY rowid LIMIT 1)
           SELECT pages_fts.rowid AS r, snippet(pages_fts, 0, ?4, ?5, '…', 32) AS snip
             FROM b CROSS JOIN pages_fts ON pages_fts.rowid = b.r WHERE pages_fts MATCH ?1`,
        ).bind(pageExpr, lo + 1, lo + 9999, HL_OPEN, HL_CLOSE, pickExpr),
      );
    }
  }
  // Last, so they win: the first page where the query's words are close together, then the first
  // page with its runs of words as typed (copied phrases: 95% get their own page, as with bm25
  // over the near pages, which cost 20-190 ms more; the picks above, 22%).
  const firstPages = (pick: string) =>
    T.prepare(
      `WITH b AS (
         SELECT min(rowid) AS r FROM pages_fts
          WHERE pages_fts MATCH ?2 AND rowid BETWEEN ${Math.min(...los) + 1} AND ${Math.max(...los) + 9999} AND (${ranges})
          GROUP BY rowid / 10000)
       SELECT pages_fts.rowid AS r, snippet(pages_fts, 0, ?3, ?4, '…', 32) AS snip
         FROM b CROSS JOIN pages_fts ON pages_fts.rowid = b.r WHERE pages_fts MATCH ?1`,
    ).bind(nearSnip, pick, HL_OPEN, HL_CLOSE);
  const nearFrom = stmts.length - 1;
  if (near) stmts.push(firstPages(near));
  if (near && chunk) stmts.push(firstPages(chunk));
  try {
    const rs = await T.batch(stmts);
    by = batchWhere(rs);
    const [allRows, ...pages] = rs;
    for (const x of (allRows.results ?? []) as { r: number }[]) all.add(decodeRowid(Number(x.r)).id);
    pages.forEach((res, i) => {
      for (const x of (res.results ?? []) as { r: number; snip: string }[]) {
        const { id, page } = decodeRowid(Number(x.r));
        best.set(id, { page, snip: String(x.snip ?? "").replace(/\s+/g, " ").trim(), near: i >= nearFrom });
      }
    });
  } catch (e) {
    console.warn("page lookup failed", String(e));
  }
  return { all, best, by };
}

/** The all-terms check on paper text without words most papers hold (COMMON_PAPER): each one costs
 *  ~10-20 ms over 20 papers' whole text, and a paper missing "of" or "scheme" is no partial match. */
export function textAllExpr(ts: Term[]): string {
  const keep = ts.filter((t) => t.quoted || t.prefix || t.col || t.text.includes(" ") || !COMMON_PAPER.has(porter(t.text.toLowerCase())));
  return ftsExpr(keep.length ? keep : ts, "all");
}

/** What a near page's snippet highlights: the words of the NEAR group (stopwords out). */
export const nearSnipExpr = (ts: Term[]): string => ftsExpr(ts, "any", true);

/** Papers whose title holds the query's words as one phrase, as typed: a title typed in full or
 *  in part (most script traffic). Exact titles came first 80% of the time without it (live, 60
 *  papers); offline lookups @1 .85 -> .98, other sets level. `short`: the query without its last
 *  1-4 words while 4 are left, for a title followed by author names, used only when no title
 *  holds the whole query (else "Reducing the Leakage in Practical Order-Revealing Encryption" beat
 *  the paper titled with the whole query); lookups @1 .977 -> .995. `named`: every word in the
 *  title or the authors, used only when neither phrase matches, for a name and its authors
 *  ("FROST Komlo Goldberg": body text citing them came first); offline @1 .887 -> .988. */
export function titleExpr(ts: Term[]): { full: string; short: string; named: string; words: string[] } {
  const words = ts.filter((t) => !t.col && !t.prefix).flatMap((t) => t.text.replace(/"/g, " ").split(/\s+/)).filter(Boolean);
  if (words.length < 2) return { full: "", short: "", named: "", words };
  const shorter: string[] = [];
  for (let k = words.length - 1; k >= Math.max(4, words.length - TITLE_DROP); k--) shorter.push(`"${words.slice(0, k).join(" ")}"`);
  return {
    full: `title : "${words.join(" ")}"`,
    short: shorter.length ? `title : (${shorter.join(" OR ")})` : "",
    named: `{title authors} : (${words.map((w) => `"${w}"`).join(" AND ")})`,
    words,
  };
}

const plainWords = (s: string): string[] =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How closely a title matches the query: [0 the title is the query's first k words, 1 it starts
 *  with them, 2 holds them (k >= 2), 3 none; -k], longest k first. */
export function titleTier(title: string, query: string[]): [number, number] {
  const t = plainWords(title);
  const w = plainWords(query.join(" "));
  const run = (k: number, i: number) => w.slice(0, k).every((x, j) => t[i + j] === x);
  for (let k = w.length; k >= 1; k--) {
    if (t.length === k && run(k, 0)) return [0, -k];
    if (run(k, 0)) return [1, -k];
    if (k >= 2) for (let i = 1; i + k <= t.length; i++) if (run(k, i)) return [2, -k];
  }
  return [3, 0];
}

/** For a query of 4+ words, only the title-list papers whose title matches it best: the title
 *  itself, else titles that start with it, else titles that hold it ("Message-Locked Encryption
 *  and Secure Deduplication Bellare" put "Interactive Message-Locked Encryption and Secure
 *  Deduplication" first). Real script lookups (825, 3 days) @1 .979 -> .992 offline. */
export function bestTitles(rows: { id: string; title: string; k: number }[], words: string[]): string[] {
  if (words.length < TIER_MIN_WORDS || !rows.length || rows[0].k === 2) return rows.map((r) => r.id);
  const tiers = rows.map((r) => ({ id: r.id, t: titleTier(r.title, words) }));
  tiers.sort((a, b) => a.t[0] - b.t[0] || a.t[1] - b.t[1]);
  return tiers.filter((x) => x.t[0] === tiers[0].t[0]).map((x) => x.id);
}
const TIER_MIN_WORDS = 4;

/** The title list: papers whose title holds the whole query, else (if none) a shorter query, else
 *  papers whose title and authors hold every word (k: which of the three). */
const titleList = (env: Env, t: { full: string; short: string; named: string; words: string[] }) =>
  env.DB.prepare(
    `WITH f AS (
       SELECT rowid AS r, bm25(papers_fts, 0.0, 10.0, 5.0, 1.0) AS s FROM papers_fts
        WHERE papers_fts MATCH ?1 ORDER BY s LIMIT 20),
     sh AS (
       SELECT rowid AS r, bm25(papers_fts, 0.0, 10.0, 5.0, 1.0) AS s FROM papers_fts
        WHERE NOT EXISTS (SELECT 1 FROM f) AND papers_fts MATCH ?2 ORDER BY s LIMIT 20),
     nm AS (
       SELECT rowid AS r, bm25(papers_fts, 0.0, 10.0, 5.0, 1.0) AS s FROM papers_fts
        WHERE NOT EXISTS (SELECT 1 FROM f) AND NOT EXISTS (SELECT 1 FROM sh) AND papers_fts MATCH ?3 ORDER BY s LIMIT 20)
     SELECT p.id, p.title, t.k FROM (SELECT r, s, 0 AS k FROM f UNION ALL SELECT r, s, 1 FROM sh UNION ALL SELECT r, s, 2 FROM nm) t
       CROSS JOIN papers p ON p.rowid = t.r ORDER BY t.s`,
  ).bind(t.full, t.short || t.full, t.named);
const TITLE_DROP = 4;

/** Relevance-ranked search: page `page` (from 1) of `perPage` results. */
export async function rankedSearch(env: Env, q: string, page: number, perPage: number): Promise<Ranked> {
  const ts = queryTerms(q);
  const allExpr = ftsExpr(ts, "all");
  if (!allExpr) return { total: 0, totalAllTerms: 0, hits: [], timing: { lists: 0, details: 0, rows: 0, pages: 0, dense: 0 }, servedBy: "", detailsBy: "", denseBy: "" };
  const t0 = Date.now();
  // Any-term lists leave out words most documents hold (common.ts): same ranking, far less work.
  const anyExpr = ftsExpr(ts, "any", false, COMMON_META);
  const textExpr = ftsExpr(ts, "any", false, COMMON_PAPER);
  const pageExpr = ftsExpr(ts, "any", true, COMMON_PAPER);
  const pickExpr = ftsExpr(ts, "any", true, FREQUENT_PAPER);
  const byRank = hasRareTerm(ts);
  const coined = coinedExpr(ts);
  const near = nearExpr(ts, NEAR_SLACK);
  // no slack: the runs as far apart as the query's stopwords, as typed ("two calls to the
  // cipher" matches 8 papers, not 22 with one more token; copied phrases R@10 .806 -> .826)
  const chunk = chunkExpr(ts, 0, "body");
  const twoLists = !!anyExpr && anyExpr !== allExpr;
  const title = titleExpr(ts);
  const dense: { ran?: boolean; ai?: number; vec?: number; cached?: boolean; skipped?: boolean } = {};
  const metaP = env.DB.batch([
      env.DB.prepare("SELECT count(*) AS n FROM papers_fts WHERE papers_fts MATCH ?1").bind(allExpr),
      metaList(env, allExpr),
      ...(twoLists ? [metaList(env, anyExpr)] : []),
      ...(coined
        ? [env.DB.prepare(
            `SELECT p.id FROM papers_fts CROSS JOIN papers p ON p.rowid = papers_fts.rowid
              WHERE papers_fts MATCH ?1 ORDER BY p.year, p.num LIMIT 20`,
          ).bind(coined)]
        : []),
      ...(title.full ? [titleList(env, title)] : []),
  ]);
  const allCount = (rs: D1Result[]): number => Number((rs[0]?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
  const never = new Promise<never>(() => {});
  // the dense list keeps running (its answer goes to the cache), but this search ranks without it
  const lookup = metaP.then(
    (rs) => (allCount(rs) >= 1 && allCount(rs) <= DENSE_SKIP_MAX ? ((dense.skipped = true), [[] as string[], 0] as [string[], number]) : never),
    () => never,
  );
  const [metaRes, text, [denseIds, denseMs]] = await Promise.all([
    metaP,
    textList(env, textExpr, near && `body : ${near}`, chunk),
    Promise.race([timed(denseList(env, q, ts, dense)), lookup]),
  ]);
  const t1 = Date.now();
  const textIds = text.ids;
  const servedBy = `db ${where(metaRes[0]?.meta)} text ${where(text.meta)}`;
  const totalAllTerms = allCount(metaRes);
  const ids = (i: number) => ((metaRes[i]?.results ?? []) as { id: string }[]).map((r) => r.id);
  const allIds = ids(1);
  // one-word queries: the any-term list is the all-terms list, and counts again in the fusion
  const anyIds = twoLists ? ids(2) : anyExpr ? allIds : [];
  const coinedIds = coined ? ids(twoLists ? 3 : 2) : [];
  const titleRows = title.full ? ((metaRes[2 + (twoLists ? 1 : 0) + (coined ? 1 : 0)]?.results ?? []) as { id: string; title: string; k: number }[]) : [];
  const titleIds = bestTitles(titleRows, title.words);
  const metaAll = new Set(allIds);
  const ranked = fuse([allIds, anyIds, textIds, coinedIds, denseIds, text.nearIds, text.chunkIds, titleIds], WEIGHTS);
  const slice = ranked.slice((page - 1) * perPage, page * perPage);

  // Round two: the page's rows with highlights (every query word, common ones too), and the best
  // page of each (all papers with a PDF have text; for the others the lookup finds nothing).
  const [[metaSlice, rowsMs], [details, pagesMs]] = await Promise.all([
    timed(slice.length ? env.DB.batch(sliceRows(env, slice, ftsExpr(ts, "any") || allExpr)) : Promise.resolve([] as D1Result[])),
    // author:/title:/abstract: only: no page can match, and the metadata lists already say "all"
    timed(textDetails(env, ts.some((t) => !t.col) ? slice : [], textAllExpr(ts), pageExpr, pickExpr, byRank, near, nearSnipExpr(ts), chunkExpr(ts, 0))),
  ]);
  const hl = new Map(((metaSlice[1]?.results ?? []) as Pick<SearchHit, "id" | "title_hl" | "authors_hl" | "snip">[]).map((r) => [r.id, r]));
  const rows = new Map<string, SearchHit>();
  for (const r of (metaSlice[0]?.results ?? []) as ListItem[]) {
    const h = hl.get(r.id);
    rows.set(r.id, { ...r, title_hl: h?.title_hl ?? "", authors_hl: h?.authors_hl ?? "", snip: h?.snip ?? null });
  }

  const hits: RankedHit[] = [];
  for (const id of slice) {
    const r = rows.get(id);
    if (!r) continue; // in the text index but no longer in papers
    const b = details.best.get(id);
    hits.push({
      ...r,
      match: metaAll.has(id) || details.all.has(id) ? "all" : "some",
      page: b?.page ?? null,
      page_snip: b?.snip ?? null,
      page_near: b?.near ?? false,
    });
  }
  return {
    total: ranked.length,
    totalAllTerms,
    hits,
    timing: { lists: t1 - t0, details: Date.now() - t1, rows: rowsMs, pages: pagesMs, dense: dense.ran ? denseMs : 0 },
    servedBy,
    detailsBy: `db ${batchWhere(metaSlice)} text ${details.by}`,
    denseBy: !dense.ran ? "" : dense.skipped ? "lookup" : dense.cached ? "cache" : dense.ai === undefined ? "timeout" : `ai ${dense.ai}${dense.vec === undefined ? " timeout" : ` vec ${dense.vec}`}`,
  };
}

/** Does a hit's abstract snippet show a matched term? */
export const snipMatched = (s: string | null | undefined): boolean => !!s && s.includes(HL_OPEN);
