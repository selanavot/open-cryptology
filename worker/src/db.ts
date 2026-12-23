import { porter } from "./stem";
import { HL_CLOSE, HL_OPEN } from "./html";

export interface Env {
  DB: D1Database;
  PDFS: R2Bucket;
  /** Text of the papers' PDFs, one row per page (db/text-schema.sql). Unset = no full text. */
  TEXT?: D1Database;
  /** Workers AI and the papers' title+abstract vectors (dense.ts). Unset = no meaning-based list. */
  AI?: Ai;
  VECTORIZE?: VectorizeIndex;
  ASSETS: Fetcher;
  SITE_NAME: string;
  REPO_URL: string;
  ISSUES_URL: string;
  ORIGIN_BASE: string;
  /** Contact form (optional): send_email binding + addresses. CONTACT_TO, CONTACT_FORM_TO and CONTACT_CC (who gets what
   * people and agents write; see contact.ts) are secrets. */
  MAILER?: SendEmail;
  CONTACT_TO?: string;
  CONTACT_FORM_TO?: string;
  CONTACT_CC?: string;
  CONTACT_FROM?: string;
  /** The notification emails' sender (notifymail.ts); without it none is sent. */
  NOTIFY_FROM?: string;
  /** "1" = only serve requests that passed Cloudflare Access (pre-launch / maintenance mode). */
  REQUIRE_ACCESS?: string;
  /** Turnstile (CAPTCHA) on upload/contact forms; secret is a Worker secret. */
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
  /** Workers Rate Limiting binding for uploads (per salted IP). */
  UPLOAD_LIMITER?: RateLimit;
  /** Rate limit for the agent upload API (POST /api/upload/YYYY/NNNN). */
  API_UPLOAD_LIMITER?: RateLimit;
  /** Agent connect and token requests, per network (agentapi.ts). */
  CONNECT_LIMITER?: RateLimit;
  /** Agent feedback reports (POST /api/feedback), per salted IP (feedback.ts). */
  FEEDBACK_LIMITER?: RateLimit;
  /** Cloudflare Web Analytics beacon token (public; cookieless page-view analytics for browsers). */
  CF_BEACON_TOKEN?: string;
  /** Public origin (https://...), for links in emails sent from the cron (review reminders). */
  SITE_URL?: string;
  /** IndexNow key (secret; also served at /<key>.txt). Unset = no IndexNow pings (indexnow.ts). */
  INDEXNOW_KEY?: string;
  /** Accounts (auth.ts, docs/ACCOUNTS.md). GitHub OAuth app: client id (var) and secret (Worker secret). */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Origin OAuth providers redirect back to; unset = the request's origin. Local: http://localhost:8788. */
  AUTH_ORIGIN?: string;
  /** Comma-separated account ids (users.id): those accounts are maintainers. */
  MAINTAINER_ACCOUNT_IDS?: string;
  /** "1" under scripts/dev.sh (wrangler dev): a local run, served over plain http. */
  LOCAL_DEV?: string;
  /** Local dev only: "1" (with a localhost AUTH_ORIGIN) enables the /auth/dev-* made-up accounts. */
  AUTH_DEV_LOGIN?: string;
  /** Google sign-in (OpenID Connect; scopes openid email profile): id (var) and secret (Worker secret). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** ORCID public API client (https://orcid.org/developer-tools): id (var) and secret (Worker secret). */
  ORCID_CLIENT_ID?: string;
  ORCID_CLIENT_SECRET?: string;
  /** https://sandbox.orcid.org for testing; unset = https://orcid.org. */
  ORCID_BASE?: string;
  /** Analytics Engine: one data point per request (reqlog.ts), queried by scripts/traffic.mjs. */
  TRAFFIC?: AnalyticsEngineDataset;
  /** Papers whose text to make again (textjob.ts): consumed by the open-cryptology-text Worker. */
  TEXT_QUEUE?: Queue<{ paper: string }>;
  /** Pre-built signed-out pages and remembered credentials (prebuilt.ts, budget.ts). Unset = every
   *  page is made on request and every credential is taken at its word. */
  PAGES?: KVNamespace;
  /** The global work budget for D1 (budget.ts). Unset = no budget. */
  BUDGET?: DurableObjectNamespace;
  /** Requests per logged-in person or agent token (budget.ts), keyed by the credential's hash. */
  MEMBER_LIMITER?: RateLimit;
}

export interface Paper {
  id: string;
  year: number;
  num: number;
  title: string;
  authors: string; // JSON array
  abstract: string | null;
  category: string | null;
  license_url: string | null;
  license_code: string | null;
  retro_license: number;
  submitted: string | null;
  updated: string | null;
  withdrawn: number;
  withdrawn_on: string | null; // YYYY-MM-DD
  affiliations: string | null; // JSON array parallel to authors (null entries allowed)
  pdf_key: string | null;
  pdf_sha256: string | null;
  pdf_size: number | null;
  pdf_source: string | null;
  pdf_source_date: string | null;
  pdf_maybe_stale: number;
  pdf_latest_size: number | null; // ePrint's current PDF size (RSS), see db/schema.sql
  pdf_latest_at: string | null; // the `updated` that size belongs to
}

/** ePrint's current PDF size, when we know it for the paper as it is now (else null). */
export const eprintSize = (p: Paper): number | null =>
  p.pdf_latest_size != null && p.pdf_latest_at != null && p.pdf_latest_at === p.updated && !sizeSuperseded(p) ? p.pdf_latest_size : null;

/** Our copy isn't flagged though its size differs from the one we hold for ePrint's PDF: an upload
 *  written after the version that size belongs to (STALE_AFTER_UPLOAD). Until the next harvest we
 *  don't know ePrint's current size. */
const sizeSuperseded = (p: Paper): boolean =>
  !!p.pdf_key && !p.pdf_maybe_stale && p.pdf_size != null && p.pdf_size !== p.pdf_latest_size;

/** SQL for papers.pdf_maybe_stale after storing an upload of size ?3 as the default PDF: still
 *  outdated only if we know ePrint's current PDF, it has a different size, and the upload wasn't
 *  written after the version that size belongs to (?6: the PDF's own creation date, verify.ts
 *  authoredAt, or NULL). A file written after it is most likely a revision ePrint posted since the
 *  last harvest, and the size is the older PDF's (2026/3265, uploaded an hour after its revision).
 *  The next harvest has ePrint's word and flags the paper if ePrint turns out unchanged
 *  (pipeline/harvest_remote.py, RECHECK_SIZE). */
export const STALE_AFTER_UPLOAD =
  "CASE WHEN pdf_latest_size IS NOT NULL AND pdf_latest_at = updated AND pdf_latest_size != ?3 " +
  "AND (?6 IS NULL OR ?6 <= pdf_latest_at) THEN 1 ELSE 0 END";

/** The same test for an upload about to be stored: written after the version our size is of. */
export const aheadOfHarvest = (p: Paper, created: string | null): boolean =>
  created != null && eprintSize(p) != null && created > p.pdf_latest_at!;

export interface Source {
  paper_id: string;
  kind: string;
  url: string;
  captured_at: string | null;
  size: number | null;
}

/** One stored PDF of a paper (db/schema.sql `versions`). */
export interface Version {
  id: number;
  paper_id: string;
  stamp: string; // captured_at as YYYYMMDDThhmmssZ
  r2_key: string;
  sha256: string | null;
  sha1: string | null;
  size: number | null;
  source: string;
  source_url: string | null;
  captured_at: string;
  added_at: string;
}

export interface ListItem {
  id: string;
  year: number;
  num: number;
  title: string;
  authors: string;
  category: string | null;
  license_code: string | null;
  submitted: string | null;
  withdrawn: number;
  withdrawn_on: string | null;
  has_pdf: number;
}

export function parseAuthors(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const a = JSON.parse(json);
    return Array.isArray(a) ? a.map(String).filter(Boolean) : [];
  } catch {
    return [json];
  }
}

export const canonicalId = (year: number, num: number): string =>
  `${year}/${String(num).padStart(3, "0")}`;

export async function getPaper(env: Env, id: string): Promise<Paper | null> {
  return env.DB.prepare("SELECT * FROM papers WHERE id = ?1").bind(id).first<Paper>();
}

export interface Neighbor {
  id: string;
  title: string;
}

/** The papers beside this one in ePrint's numbering, across years: the next one posted and the one
 *  before. Papers with no title (withdrawn before we knew them) are passed over. */
export async function getNeighbors(env: Env, year: number, num: number): Promise<{ newer: Neighbor | null; older: Neighbor | null }> {
  const beside = (cmp: string, dir: string) =>
    env.DB.prepare(`SELECT id, title FROM papers WHERE (year, num) ${cmp} (?1, ?2) AND title <> '' ORDER BY year ${dir}, num ${dir} LIMIT 1`).bind(year, num).first<Neighbor>();
  const [newer, older] = await Promise.all([beside(">", "ASC"), beside("<", "DESC")]);
  return { newer, older };
}

export async function getSources(env: Env, id: string): Promise<Source[]> {
  const r = await env.DB.prepare(
    "SELECT * FROM sources WHERE paper_id = ?1 ORDER BY captured_at DESC",
  )
    .bind(id)
    .all<Source>();
  return r.results ?? [];
}

const LIST_COLS =
  "id, year, num, title, authors, category, license_code, submitted, withdrawn, withdrawn_on, (pdf_key IS NOT NULL) AS has_pdf";

/** Newest first. */
export async function getVersions(env: Env, id: string): Promise<Version[]> {
  const r = await env.DB.prepare(
    "SELECT * FROM versions WHERE paper_id = ?1 ORDER BY captured_at DESC, id DESC",
  )
    .bind(id)
    .all<Version>();
  return r.results ?? [];
}

/** Is an uploaded file (by sha256) one we already hold? "current" = the default PDF, "older" = an
 *  earlier version. Used so an upload for an outdated paper never makes an old copy the default. */
export async function knownCopy(env: Env, p: Paper, sha: string): Promise<"current" | "older" | null> {
  if (p.pdf_sha256 && p.pdf_sha256.toLowerCase() === sha) return "current";
  const v = await env.DB.prepare("SELECT 1 FROM versions WHERE paper_id = ?1 AND lower(sha256) = ?2 LIMIT 1")
    .bind(p.id, sha)
    .first();
  return v ? "older" : null;
}

/** Someone uploaded exactly the copy we serve for a paper flagged "may be outdated": take it as
 *  confirmation that ePrint's latest version is the one we have (the flag is set on any ePrint
 *  change, including metadata-only edits, so most flags clear this way). Returns true if cleared. */
export async function confirmCurrent(env: Env, p: Paper): Promise<boolean> {
  if (!p.pdf_maybe_stale) return false;
  // Not when ePrint's RSS says its current PDF has a different size than ours.
  const known = eprintSize(p);
  if (known != null && p.pdf_size != null && known !== p.pdf_size) return false;
  await env.DB.prepare("UPDATE papers SET pdf_maybe_stale = 0 WHERE id = ?1").bind(p.id).run();
  return true;
}

export async function getVersion(env: Env, id: string, stamp: string): Promise<Version | null> {
  return env.DB.prepare("SELECT * FROM versions WHERE paper_id = ?1 AND stamp = ?2")
    .bind(id, stamp)
    .first<Version>();
}

export interface CommentStats {
  total: number;
  open_issues: number;
}

/** How many comments and open issues a paper or manuscript has, counted as its Discussion heading
 *  counts them (visible, not bare open/close events), as a lookup by id. Null on an error, so a
 *  caller can tell "none" from "don't know". */
export async function commentStats(env: Env, ids: string[]): Promise<((id: string) => CommentStats) | null> {
  try {
    const r = ids.length
      ? await env.DB.prepare(
          `SELECT target, count(*) AS total, sum(kind = 'issue' AND reply_to IS NULL AND issue_state = 'open') AS open_issues FROM comments
           WHERE target IN (SELECT value FROM json_each(?1)) AND state = 'visible' AND (event IS NULL OR body != '')
           GROUP BY target`,
        )
          .bind(JSON.stringify([...new Set(ids)]))
          .all<{ target: string } & CommentStats>()
      : { results: [] };
    const by = new Map(r.results.map((x) => [x.target, { total: x.total, open_issues: x.open_issues }]));
    return (id) => by.get(id) ?? { total: 0, open_issues: 0 };
  } catch (e) {
    console.error("comment counts", e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** The comment counts alone, for lists on pages. Ids with none are left out; on an error, all are. */
export async function commentCounts(env: Env, ids: string[]): Promise<Map<string, number>> {
  const stats = await commentStats(env, ids);
  return new Map(stats ? ids.map((id) => [id, stats(id).total] as const).filter(([, n]) => n) : []);
}

export async function homeData(env: Env, limit = 15) {
  const [stats, latest] = await env.DB.batch([
    env.DB.prepare(
      "SELECT SUM(withdrawn = 0) AS papers, SUM(pdf_key IS NOT NULL AND withdrawn = 0) AS pdfs FROM papers",
    ),
    env.DB.prepare(
      // Withdrawn papers are listed too (with a badge), unless we know nothing about them.
      `SELECT ${LIST_COLS} FROM papers WHERE withdrawn = 0 OR title <> '' ORDER BY year DESC, num DESC LIMIT ?1`,
    ).bind(limit),
  ]);
  const s = (stats.results?.[0] ?? {}) as { papers?: number; pdfs?: number };
  return {
    papers: Number(s.papers ?? 0),
    pdfs: Number(s.pdfs ?? 0),
    latest: (latest.results ?? []) as unknown as ListItem[],
  };
}

// ---------------------------------------------------------------------------- search

export interface SearchHit extends ListItem {
  title_hl: string;
  authors_hl: string;
  snip: string | null;
}

/** Words left out of "any term" queries unless quoted: they match nearly every paper. */
export const STOP = new Set(
  "a an and are as at be by for from has have in is it its of on or that the this to was were with which via how what when where who why we our not no".split(" "),
);

export interface Term {
  col: "title" | "authors" | "abstract" | null;
  text: string;
  prefix: boolean;
  quoted: boolean;
}

/** The terms of a search box query: words, "phrases", prefix*, and title:/author:/abstract:. */
export function queryTerms(q: string): Term[] {
  const out: Term[] = [];
  const re = /(?:(title|author|authors|abstract):)?(?:"([^"]*)"|(\S+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q)) && out.length < 16) {
    const col = m[1] ? (m[1].toLowerCase().startsWith("author") ? "authors" : (m[1].toLowerCase() as "title" | "abstract")) : null;
    let text = (m[2] ?? m[3] ?? "").trim();
    const prefix = m[2] === undefined && text.endsWith("*");
    // Keep letters, digits and spaces; everything else separates words.
    text = text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!text) continue;
    out.push({ col, text, prefix: prefix && [...text].length >= 3, quoted: m[2] !== undefined });
  }
  return out;
}

/** FTS5 expression: every term quoted (FTS syntax stays inert); "all" ANDs them, "any" ORs them
 *  and drops unquoted stopwords. `bodyOnly` keeps only terms without a column (for pages_fts).
 *  With `common` (common.ts), "any" also drops plain words whose stem more than half the index's
 *  documents hold: bm25 gives them no weight, but an OR visits every document that has them. If
 *  that leaves nothing, the rarest of them stays. */
export function ftsExpr(ts: Term[], mode: "all" | "any", bodyOnly = false, common?: Map<string, number>): string {
  // Best-page lookups split a hyphenated phrase with stopwords into its other words (on-the-fly ->
  // fly, proof-of-stake -> proof, stake): the phrase reads the position lists of "the" and "of"
  // across the whole index for bm25 and snippets (80-100 ms for 20 papers, 11-26 ms split).
  if (bodyOnly)
    ts = ts.flatMap((t) =>
      !t.quoted && !t.prefix && !t.col && t.text.includes(" ") && t.text.split(" ").some((w) => STOP.has(w.toLowerCase()))
        ? t.text.split(" ").filter((w) => !STOP.has(w.toLowerCase())).map((w) => ({ ...t, text: w }))
        : [t],
    );
  let keep = ts.filter(
    (t) => !(bodyOnly && t.col) && !(mode === "any" && !t.quoted && !t.text.includes(" ") && STOP.has(t.text.toLowerCase())),
  );
  if (mode === "any" && common) {
    // A word's place in `common` (higher = rarer). For best-page lookups (bodyOnly) also a
    // hyphenated word such as "public-key" whose parts are all common: bm25 scans the whole index
    // for each phrase's frequency, ~10 ms a paper for "public key", and such a phrase hardly picks
    // a page. Phrases the user quoted always stay.
    const stem = (w: string): number | undefined => common.get(porter(w.toLowerCase()));
    const rank = (t: Term): number | undefined => {
      if (t.quoted || t.prefix || t.col) return undefined;
      if (!t.text.includes(" ")) return stem(t.text);
      if (!bodyOnly) return undefined;
      const rs = t.text.split(" ").map(stem);
      return rs.every((r) => r !== undefined) ? Math.max(...(rs as number[])) : undefined;
    };
    const rare = keep.filter((t) => rank(t) === undefined);
    if (rare.length || !keep.length) keep = rare;
    else keep = [keep.reduce((a, b) => ((rank(b) ?? 0) > (rank(a) ?? 0) ? b : a))];
  }
  // Best-page lookups match a prefix* as its stem ("lattic" matches lattice and lattices): a
  // prefix is expanded again in every paper's statement, ~10 ms each.
  return keep
    .map((t) => {
      const s = `"${t.text}"${t.prefix && !bodyOnly ? "*" : ""}`;
      return t.col ? `${t.col} : ${s}` : s;
    })
    .join(mode === "any" ? " OR " : " ");
}

/** The query as typed, stricter than nearExpr: its unquoted words split at stopwords into runs,
 *  each run an exact phrase, the runs near each other ("two calls to the cipher" ->
 *  NEAR("two calls" "cipher", 3): the gap is the tokens outside the first and last run, plus
 *  `slack`). One run is just that phrase ("selective failure attack"). No stopword is looked up,
 *  which made the exact phrase cost 0.1-2.8 s. "" as nearExpr. */
export function chunkExpr(ts: Term[], slack: number, column = ""): string {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let total = 0;
  const close = () => {
    if (cur.length) chunks.push(cur);
    cur = [];
  };
  for (const t of ts.filter((t) => !t.col)) {
    if (t.quoted || t.prefix) {
      close();
      chunks.push([t.prefix ? `${t.text}*` : t.text]);
      total += t.text.split(" ").length;
      continue;
    }
    for (const w of t.text.split(" ")) {
      total++;
      if (STOP.has(w.toLowerCase())) close();
      else cur.push(w);
    }
  }
  close();
  const words = chunks.reduce((n, c) => n + c.join(" ").split(" ").length, 0);
  if (words < 2 || words > 8) return "";
  const phrase = (c: string[]) => (c.length === 1 && c[0].endsWith("*") ? `"${c[0].slice(0, -1)}"*` : `"${c.join(" ")}"`);
  const col = column ? `${column} : ` : "";
  if (chunks.length === 1) return col + phrase(chunks[0]);
  const len = (c: string[]) => c.join(" ").split(" ").length;
  return `${col}NEAR(${chunks.map(phrase).join(" ")}, ${total - len(chunks[0]) - len(chunks[chunks.length - 1]) + slack})`;
}

/** The query's words close together in a paper's text, as typed: an FTS5 NEAR group of its
 *  unquoted words (stopwords out, as they cost the most to match) and its "phrases" and prefix*
 *  terms, within as many tokens as the query has, plus `slack`. "two calls to the cipher" ->
 *  NEAR("two" "calls" "cipher", 4). Finds a sentence or phrase typed without quotes, and the page
 *  it is on. "" with fewer than 2 or more than 8 such terms (a long description is not a phrase).
 *  `column` prefixes it (paper_fts has title/authors/abstract/body; pages_fts only body). */
export function nearExpr(ts: Term[], slack: number, column = ""): string {
  const free = ts.filter((t) => !t.col);
  const parts: string[] = [];
  for (const t of free) {
    if (t.quoted || t.prefix) parts.push(`"${t.text}"${t.prefix ? "*" : ""}`);
    else for (const w of t.text.split(" ")) if (!STOP.has(w.toLowerCase())) parts.push(`"${w}"`);
  }
  if (parts.length < 2 || parts.length > 8) return "";
  const tokens = free.reduce((n, t) => n + t.text.split(" ").length, 0);
  return `${column ? `${column} : ` : ""}NEAR(${parts.join(" ")}, ${Math.max(0, tokens - 2) + slack})`;
}

const OPERATORS = new Set(["title", "author", "authors", "abstract", "fulltext"]);

/** The first `word:` in a query that isn't a search operator ("sort:new"), or null. Quoted text,
 *  "Title: subtitle" (a space after the colon) and URLs don't count. */
export function unknownOperator(q: string): string | null {
  const re = /(?:^|\s)([A-Za-z][\w-]*):(?=[^\s/])/g;
  const bare = q.replace(/"[^"]*"?/g, " ");
  let m: RegExpExecArray | null;
  while ((m = re.exec(bare))) if (!OPERATORS.has(m[1].toLowerCase())) return m[1];
  return null;
}

/**
 * Turn free-form user input into a safe FTS5 query: every term is quoted (so FTS syntax
 * characters are inert), terms are ANDed, a trailing * keeps prefix search (on terms of 3+
 * characters: "a*" would expand to most of the index on every request), "quoted phrases"
 * stay phrases, and `title:` / `author:` / `abstract:` restrict a term to one column.
 */
export const toFtsQuery = (q: string): string => ftsExpr(queryTerms(q), "all");

/**
 * The same Env, with DB and TEXT reading from the nearest D1 read replica (Sessions API) when
 * read replication is on, for read-only pages such as search: both databases run in eastern North
 * America, and a search from Asia waited about 0.2 s per round trip. A replica can lag the primary
 * by a few seconds; writes made in the request still go to the primary.
 *
 * Except TEXT for requests from North America: there its replica (5 GB, few reads) cost SQL +
 * 65 ms at p50 and 300-1000 ms cold, the primary SQL + 44 (live, 2026-12-08: search p50/p95
 * 365/623 ms from the primary, 440/733 from the replica). No session for that: a session moves
 * to a replica after its first query.
 */
export function nearestReplica(env: Env, req?: Request): Env {
  const session = (d: D1Database | undefined): D1Database | undefined =>
    d && typeof d.withSession === "function" ? (d.withSession("first-unconstrained") as unknown as D1Database) : d;
  const fromNA = (req?.cf as { continent?: string } | undefined)?.continent === "NA";
  return { ...env, DB: session(env.DB)!, TEXT: fromNA ? env.TEXT : session(env.TEXT) };
}

export async function search(
  env: Env,
  ftsQuery: string,
  page: number,
  perPage: number,
  sort: "relevance" | "new",
  year?: number,
): Promise<{ total: number; hits: SearchHit[] }> {
  const order = sort === "new" ? "p.year DESC, p.num DESC" : "score";
  const offset = (page - 1) * perPage;
  const y = year ?? null;
  const [count, rows] = await env.DB.batch([
    year
      ? env.DB.prepare("SELECT count(*) AS n FROM papers_fts JOIN papers p ON p.rowid = papers_fts.rowid WHERE papers_fts MATCH ?1 AND p.year = ?2").bind(ftsQuery, year)
      : env.DB.prepare("SELECT count(*) AS n FROM papers_fts WHERE papers_fts MATCH ?1").bind(ftsQuery),
    env.DB.prepare(
      `SELECT p.id, p.year, p.num, p.title, p.authors, p.category, p.license_code, p.submitted,
              p.withdrawn, p.withdrawn_on, (p.pdf_key IS NOT NULL) AS has_pdf,
              highlight(papers_fts, 1, ?4, ?5) AS title_hl,
              highlight(papers_fts, 2, ?4, ?5) AS authors_hl,
              snippet(papers_fts, 3, ?4, ?5, '…', 36) AS snip,
              bm25(papers_fts, 0.0, 10.0, 5.0, 1.0) AS score
         FROM papers_fts JOIN papers p ON p.rowid = papers_fts.rowid
        WHERE papers_fts MATCH ?1 AND (?6 IS NULL OR p.year = ?6)
        ORDER BY ${order}
        LIMIT ?2 OFFSET ?3`,
    ).bind(ftsQuery, perPage, offset, HL_OPEN, HL_CLOSE, y),
  ]);
  const total = Number((count.results?.[0] as { n?: number } | undefined)?.n ?? 0);
  return { total, hits: (rows.results ?? []) as unknown as SearchHit[] };
}
