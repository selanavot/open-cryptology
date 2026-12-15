// Authorship (tables: the "authorship" section of db/schema.sql; docs/AUTHORSHIP.md, including what
// it must not be used for: links are a courtesy for the Author badge and author notices, not proof).
// Which accounts are authors of which papers, how they got there, and the log of all of it.
//
//   /<paper>/authors           redirects to the paper
//   /<paper>/authors/<n>       public: the n-th author (from 1), not linked to an account; "Is this
//                              you?" (a linked author's goes to their profile)
//   /<paper>/authors/claim     signed in: "I'm an author" (signed out: log in first). Check your
//                              ORCID record, or ask the maintainers; remove yourself; say which author
//   /authors/find              signed in: link more papers: suggestions by name (verified ORCID
//                              record), re-check the record, or claim a paper by its id
//   /authors/verify            signed in: your ORCID record, whether it's vouched for, and asking the
//                              maintainers to verify it
//   /review/authors            maintainers: open requests with their evidence, recent events, any paper
//   /review/authors/act (POST) approve, decline, remove, unverify, resync (re-read ORCID records)
//
// <paper> is an ePrint paper (2025/542) or an original manuscript (2026-11-15/3).
//
// An account becomes an author of a paper in one of three ways:
//   orcid-work        its ORCID record lists the paper (by ePrint URL or title) and the record's name
//                     matches an author in the paper's metadata (authormatch.ts), and the record is
//                     vouched for: a publisher or university put at least one of our papers on it, or
//                     a maintainer verified it (/authors/verify). Anyone can make an ORCID record with
//                     any name and add any work to it. Checked at ORCID sign-in, when the person
//                     checks on the claim page, and when a maintainer verifies the record.
//   manuscript-orcid  the manuscript's uploader gave that ORCID iD for an author, and the iD's
//                     record goes by that author's name.
//   orcid-name        the person added it themselves (/authors/find): their ORCID record is vouched
//                     for and its name matches an author in the paper's metadata. Grants nothing new:
//                     they could add the paper to that record by hand and it would link.
//   maintainer        a maintainer approved the person's request for a paper not on their ORCID record.
// Only a maintainer links a second account to an author someone is already linked as.
// Nothing comes from PDFs: they can be uploaded by anyone.
//
// Every change goes through write(), which adds its author_log row to the same D1 batch: no link,
// removal or decision exists without its log entry. The log is append-only.
import { canonicalId, parseAuthors, toFtsQuery, type Env } from "./db";
import { html, raw, type Html } from "./html";
import { pageTitle, pager, pills, reviewNav, row, rows } from "./ui";
import { messagePage, page } from "./layout";
import { isAuthFailure, orcidPub, publicUsers, redirect303, requireUser, UA, type Actor, type User } from "./auth";
import { bibtex } from "./license";
import { isMiss, matchingPositions, matchWork, parsePerson, parseWorks, recordName, recordNames, titleKeywords, eprintIdOf, vouched, workEvidence, type Miss, type OrcidRecord, type PaperLite, type WorkMatch } from "./authormatch";

export type Via = "orcid-work" | "orcid-name" | "manuscript-orcid" | "maintainer";
type Event =
  | "linked"
  | "removed"
  | "removed_self"
  | "position_set"
  | "requested"
  | "withdrawn"
  | "approved"
  | "declined"
  | "checked"
  | "check_no_match"
  | "orcid_work_gone"
  | "verified"
  | "unverified";

const NO_STORE = { cache: "no-store", noindex: true } as const;
const nowIso = () => new Date().toISOString();
const when = (iso: string) => iso.slice(0, 10);
const MAX_NOTE = 1000;
const REQUESTS_DAILY = 10; // requests per account per 24 hours
const CHECKS_HOURLY = 20; // ORCID checks per account per hour
const EMAIL_EVERY = 15 * 60_000;
const LAST_EMAIL_KEY = "author_requests_email_sent_at";
export const CLAIM_LOGIN = "Log in or create an account to claim authorship";
/** What being an author here gets you: under the log-in heading when claiming. */
export const CLAIM_NOTE = "As an author, your comments get an Author badge, and soon readers will be able to reach you privately about the paper.";

/** The "Are you an author?" card on paper and manuscript pages, or "Is this you?" on an author's
 *  page (signed out: the log-in pop-up). */
export const claimCard = (target: string, position: number | null = null): Html =>
  html`<a class="author-claim" href="${claimHref(target, position)}" rel="nofollow" data-login="${CLAIM_LOGIN}" data-login-note="${CLAIM_NOTE}"><strong>${position === null ? "Are you an author?" : "Is this you?"}</strong> <span>Claim this paper</span></a>`;

/** Where an author's name on a paper or manuscript page goes: their profile, or a page saying
 *  they aren't linked to an account yet (n counts from 1). */
export const authorHref = (target: string, position: number, linked: Map<number, string>): string =>
  linked.has(position) ? `/u/${linked.get(position)!}` : `/${target}/authors/${position + 1}`;

const EPRINT = /^(\d{4})\/(\d{1,6})$/;
const MANUSCRIPT = /^\d{4}-\d{2}-\d{2}\/\d{1,4}$/;
const isManuscript = (t: string) => MANUSCRIPT.test(t);

// ---------------------------------------------------------------------------------------------
// papers

export interface Target {
  id: string;
  kind: "eprint" | "manuscript";
  title: string;
  authors: string[];
  orcids: (string | null)[]; // manuscripts: the uploader's iDs, parallel to authors
  uploader: string | null; // manuscripts
  bibtex: string | null; // ePrint papers, for importing into ORCID
}

export async function loadTarget(env: Env, id: string): Promise<Target | null> {
  if (isManuscript(id)) {
    const r = await env.DB.prepare(
      `SELECT v.title, v.authors, v.author_orcids, m.uploader_id FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id
        WHERE m.id = ?1 AND m.removed_at IS NULL ORDER BY v.v DESC LIMIT 1`,
    )
      .bind(id)
      .first<{ title: string; authors: string; author_orcids: string | null; uploader_id: string }>();
    if (!r) return null;
    const authors = parseAuthors(r.authors);
    let orcids: (string | null)[] = [];
    try {
      const a = r.author_orcids ? JSON.parse(r.author_orcids) : [];
      orcids = authors.map((_, i) => (Array.isArray(a) && typeof a[i] === "string" ? a[i] : null));
    } catch {
      orcids = authors.map(() => null);
    }
    return { id, kind: "manuscript", title: r.title, authors, orcids, uploader: r.uploader_id, bibtex: null };
  }
  const p = await env.DB.prepare("SELECT * FROM papers WHERE id = ?1").bind(id).first<import("./db").Paper>();
  if (!p) return null;
  return { id, kind: "eprint", title: p.title, authors: parseAuthors(p.authors), orcids: [], uploader: null, bibtex: bibtex(p, env.ORIGIN_BASE) };
}

// ---------------------------------------------------------------------------------------------
// writes: each with its log row, in one batch

interface LogRow {
  target: string;
  userId: string;
  by: string | null;
  event: Event;
  via?: Via | null;
  position?: number | null;
  evidence?: Record<string, unknown> | null;
  note?: string | null;
}

function logStmt(env: Env, e: LogRow, at: string): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT INTO author_log (at, target, user_id, by, event, via, position, evidence, note) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
  ).bind(at, e.target, e.userId, e.by, e.event, e.via ?? null, e.position ?? null, e.evidence ? JSON.stringify(e.evidence) : null, e.note || null);
}

/** Run `stmts` and the log row together; nothing is written unless both are. */
async function write(env: Env, e: LogRow, stmts: (at: string) => D1PreparedStatement[]): Promise<void> {
  const at = nowIso();
  await env.DB.batch([...stmts(at), logStmt(env, e, at)]);
}

interface LinkRow {
  target: string;
  user_id: string;
  position: number | null;
  via: Via;
  orcid: string | null;
  put_code: string | null;
  created_at: string;
  removed_at: string | null;
}

/** An account and the accounts merged into it: links and removals on any of them count as its own. */
const ACCOUNT_IDS = "(SELECT id FROM users WHERE id = ?2 OR merged_into = ?2)";

const getLink = (env: Env, target: string, userId: string) =>
  env.DB.prepare("SELECT * FROM paper_authors WHERE target = ?1 AND user_id = ?2").bind(target, userId).first<LinkRow>();

/** The account's link to a paper, live ones first, through any account merged into it. */
const getLinkAny = (env: Env, target: string, userId: string) =>
  env.DB.prepare(`SELECT * FROM paper_authors WHERE target = ?1 AND user_id IN ${ACCOUNT_IDS} ORDER BY removed_at IS NOT NULL, created_at DESC LIMIT 1`)
    .bind(target, userId)
    .first<LinkRow>();

/** The last removal of the account's link (or a merged account's): 'removed' = a maintainer or the uploader. */
async function lastRemoval(env: Env, target: string, userId: string): Promise<Event | null> {
  const r = await env.DB.prepare(
    `SELECT event FROM author_log WHERE target = ?1 AND user_id IN ${ACCOUNT_IDS} AND event IN ('removed', 'removed_self') ORDER BY id DESC LIMIT 1`,
  )
    .bind(target, userId)
    .first<{ event: Event }>();
  return r?.event ?? null;
}

export interface LinkIn {
  target: string;
  userId: string;
  position: number | null;
  via: Via;
  by: string | null;
  orcid?: string | null;
  putCode?: string | null;
  evidence?: Record<string, unknown>;
  note?: string;
  event?: "linked" | "approved";
  /** The person asked for this one (claim page) or a maintainer approved it: a link they removed
   *  themselves comes back. Automatic matches never undo a removal. */
  explicit?: boolean;
}

export type LinkResult = "linked" | "already" | "position_set" | "blocked" | "taken";

/** Another account (not one merged into this one) linked as this author of the paper, if any. */
async function holderOf(env: Env, target: string, userId: string, position: number): Promise<string | null> {
  const r = await env.DB.prepare(
    `SELECT COALESCE(u.merged_into, u.id) AS uid FROM paper_authors a JOIN users u ON u.id = a.user_id
      WHERE a.target = ?1 AND a.position = ?3 AND a.removed_at IS NULL AND u.deleted_at IS NULL
        AND COALESCE(u.merged_into, u.id) != (SELECT COALESCE(merged_into, id) FROM users WHERE id = ?2) LIMIT 1`,
  )
    .bind(target, userId, position)
    .first<{ uid: string }>();
  return r?.uid ?? null;
}

/** Link an account to a paper (or fill in which author it is). Never as an author someone else is
 *  already linked as ('taken'): only a maintainer's approval (decide) does that. */
export async function link(env: Env, l: LinkIn): Promise<LinkResult> {
  const cur = await getLinkAny(env, l.target, l.userId);
  if (l.position !== null && !(cur && !cur.removed_at && cur.position !== null)) {
    if (await holderOf(env, l.target, l.userId, l.position)) return "taken";
  }
  if (cur && !cur.removed_at) {
    if (cur.position !== null || l.position === null) return "already";
    await write(env, { target: l.target, userId: cur.user_id, by: l.by, event: "position_set", via: l.via, position: l.position, evidence: l.evidence }, () => [
      env.DB.prepare("UPDATE paper_authors SET position = ?3 WHERE target = ?1 AND user_id = ?2").bind(l.target, cur.user_id, l.position),
    ]);
    return "position_set";
  }
  if (cur?.removed_at && l.via !== "maintainer") {
    // Removed by a maintainer (or by the uploader's edit): only a maintainer links it again.
    // Removed by the person: only their own explicit check does.
    const how = await lastRemoval(env, l.target, l.userId);
    if (how === "removed" || !l.explicit) return "blocked";
  }
  await write(
    env,
    { target: l.target, userId: l.userId, by: l.by, event: l.event ?? "linked", via: l.via, position: l.position, evidence: l.evidence, note: l.note },
    (at) => [
      env.DB.prepare(
        `INSERT INTO paper_authors (target, user_id, position, via, orcid, put_code, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (target, user_id) DO UPDATE SET position = excluded.position, via = excluded.via, orcid = excluded.orcid,
           put_code = excluded.put_code, created_at = excluded.created_at, removed_at = NULL`,
      ).bind(l.target, l.userId, l.position, l.via, l.orcid ?? null, l.putCode ?? null, at),
    ],
  );
  return "linked";
}

/** Remove a link: by a maintainer or the manuscript's uploader ('removed'), or by the person. */
export async function unlink(env: Env, target: string, userId: string, by: string | null, event: "removed" | "removed_self", note = "", evidence?: Record<string, unknown>): Promise<boolean> {
  const cur = await getLink(env, target, userId);
  if (!cur || cur.removed_at) return false;
  await write(env, { target, userId, by, event, via: cur.via, position: cur.position, note, evidence }, (at) => [
    env.DB.prepare("UPDATE paper_authors SET removed_at = ?3 WHERE target = ?1 AND user_id = ?2 AND removed_at IS NULL").bind(target, userId, at),
  ]);
  return true;
}

/** Remove every link of an account being deleted (auth.ts deleteAccount). */
export async function unlinkAll(env: Env, userId: string): Promise<void> {
  const r = await env.DB.prepare("SELECT target, user_id FROM paper_authors WHERE user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1) AND removed_at IS NULL")
    .bind(userId)
    .all<{ target: string; user_id: string }>();
  for (const x of r.results) await unlink(env, x.target, x.user_id, userId, "removed_self", "account deleted");
}

// ---------------------------------------------------------------------------------------------
// reads (accounts merged into another read as that account; deleted accounts drop out)

export interface AuthorLink {
  userId: string;
  position: number | null;
  via: Via;
  createdAt: string;
}

/** The live links on a paper. Safe for cached pages. */
export async function authorLinks(env: Env, target: string): Promise<AuthorLink[]> {
  const r = await env.DB.prepare(
    `SELECT COALESCE(u.merged_into, u.id) AS uid, a.position, a.via, a.created_at FROM paper_authors a JOIN users u ON u.id = a.user_id
      WHERE a.target = ?1 AND a.removed_at IS NULL ORDER BY a.position IS NULL, a.position, a.created_at`,
  )
    .bind(target)
    .all<{ uid: string; position: number | null; via: Via; created_at: string }>();
  const live = await publicUsers(env, r.results.map((x) => x.uid));
  const seen = new Set<string>();
  const out: AuthorLink[] = [];
  for (const x of r.results) {
    if (seen.has(x.uid) || !live.get(x.uid) || live.get(x.uid)!.deleted) continue;
    seen.add(x.uid);
    out.push({ userId: x.uid, position: x.position, via: x.via, createdAt: x.created_at });
  }
  return out;
}

/** Position -> account id, for linking names on a paper page. */
export async function linkedPositions(env: Env, target: string): Promise<Map<number, string>> {
  const m = new Map<number, string>();
  for (const l of await authorLinks(env, target)) if (l.position !== null && !m.has(l.position)) m.set(l.position, l.userId);
  return m;
}

/** Accounts that are authors of a paper (the comment badge). */
export async function authorIds(env: Env, target: string): Promise<Set<string>> {
  return new Set((await authorLinks(env, target)).map((l) => l.userId));
}

export interface PaperOf {
  target: string;
  title: string;
  authors: string[];
  position: number | null;
  via: Via;
  createdAt: string;
}

/** The papers an account (and accounts merged into it) is an author of, newest paper first. */
export async function papersOf(env: Env, userId: string): Promise<PaperOf[]> {
  const r = await env.DB.prepare(
    `SELECT a.target, a.position, a.via, a.created_at,
            COALESCE(p.title, (SELECT v.title FROM manuscript_versions v WHERE v.manuscript_id = a.target ORDER BY v.v DESC LIMIT 1)) AS title,
            COALESCE(p.authors, (SELECT v.authors FROM manuscript_versions v WHERE v.manuscript_id = a.target ORDER BY v.v DESC LIMIT 1)) AS authors
       FROM paper_authors a LEFT JOIN papers p ON p.id = a.target
      WHERE a.user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1) AND a.removed_at IS NULL
        AND (p.id IS NOT NULL OR a.target IN (SELECT id FROM manuscripts WHERE removed_at IS NULL))
      LIMIT 500`,
  )
    .bind(userId)
    .all<{ target: string; position: number | null; via: Via; created_at: string; title: string; authors: string | null }>();
  // Newest paper first: by year, then ePrint number (a year's manuscripts by date, before its papers).
  const key = (t: string) => {
    const m = EPRINT.exec(t);
    return m ? [Number(m[1]), 0, Number(m[2])] : [Number(t.slice(0, 4)), 1, Number(t.slice(5, 10).replace("-", "")) * 10000 + Number(t.split("/")[1])];
  };
  const order = (a: string, b: string) => {
    const [x, y] = [key(a), key(b)];
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  };
  const seen = new Set<string>();
  return r.results
    .filter((x) => !seen.has(x.target) && seen.add(x.target))
    .sort((a, b) => order(a.target, b.target))
    .map((x) => ({ target: x.target, title: x.title, authors: parseAuthors(x.authors), position: x.position, via: x.via, createdAt: x.created_at }));
}

/** One page of papersOf's list, in the same order, and how many there are in all. */
export async function papersOfPage(env: Env, userId: string, offset: number, limit: number): Promise<{ total: number; papers: Pick<PaperOf, "target" | "title" | "authors">[] }> {
  const from = `FROM paper_authors a LEFT JOIN papers p ON p.id = a.target
      WHERE a.user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1) AND a.removed_at IS NULL
        AND (p.id IS NOT NULL OR a.target IN (SELECT id FROM manuscripts WHERE removed_at IS NULL))`;
  const [n, r] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(DISTINCT a.target) AS n ${from}`).bind(userId),
    // Newest first, as papersOf: year, then ePrint number; a year's manuscripts before its papers, by date.
    env.DB.prepare(
      `SELECT a.target,
              COALESCE(p.title, (SELECT v.title FROM manuscript_versions v WHERE v.manuscript_id = a.target ORDER BY v.v DESC LIMIT 1)) AS title,
              COALESCE(p.authors, (SELECT v.authors FROM manuscript_versions v WHERE v.manuscript_id = a.target ORDER BY v.v DESC LIMIT 1)) AS authors
         ${from}
        GROUP BY a.target
        ORDER BY CAST(substr(a.target, 1, 4) AS INTEGER) DESC, substr(a.target, 5, 1) = '-' DESC,
                 CASE WHEN substr(a.target, 5, 1) = '-' THEN substr(a.target, 6, 5) END DESC,
                 CAST(substr(a.target, instr(a.target, '/') + 1) AS INTEGER) DESC
        LIMIT ?2 OFFSET ?3`,
    ).bind(userId, limit, offset),
  ]);
  const rows = r.results as { target: string; title: string; authors: string | null }[];
  return { total: (n.results[0] as { n: number }).n, papers: rows.map((x) => ({ target: x.target, title: x.title, authors: parseAuthors(x.authors) })) };
}

// ---------------------------------------------------------------------------------------------
// ORCID

const orcidGet = async (env: Env, orcid: string, part: "person" | "works") => {
  const r = await fetch(`${orcidPub(env)}/v3.0/${orcid}/${part}`, { headers: { accept: "application/json", "user-agent": UA }, signal: AbortSignal.timeout(8000) });
  return r.ok ? r.json() : null;
};

/** A record's names only, or null if ORCID can't be reached or has no such iD. */
async function readOrcidNames(env: Env, orcid: string): Promise<ReturnType<typeof parsePerson> | null> {
  try {
    const person = await orcidGet(env, orcid, "person");
    return person ? parsePerson(person) : null;
  } catch {
    return null;
  }
}

/** A record's name and public works, or null if ORCID can't be reached or has no such iD. */
export async function readOrcid(env: Env, orcid: string): Promise<OrcidRecord | null> {
  try {
    const [person, works] = await Promise.all([orcidGet(env, orcid, "person"), orcidGet(env, orcid, "works")]);
    if (!person || !works) return null;
    return { orcid, ...parsePerson(person), works: parseWorks(works) };
  } catch {
    return null;
  }
}

const ftsWord = (w: string) => `"${w.replace(/"/g, "")}"`;
/** A family name (folded to plain letters) for the full-text index. The index keeps the Dutch "ĳ"
 *  ligature as its own letter, so a name ePrint spells "Reĳnders" isn't the word "reijnders": ask
 *  for both spellings. */
const ftsFamily = (f: string) => (f.includes("ij") ? `(${ftsWord(f)} OR ${ftsWord(f.replace(/ij/g, "\u0133"))})` : ftsWord(f));
const familyKey = (r: OrcidRecord) =>
  r.family
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((x) => x.length >= 2)
    .sort((a, b) => b.length - a.length)[0] ?? "";

/** Our ePrint papers that a record's works may name: by ePrint id, and by title words plus the
 *  person's family name (full-text index), five candidates per work at most. */
async function candidates(env: Env, r: OrcidRecord, also: string | null): Promise<Map<string, PaperLite>> {
  const fam = familyKey(r);
  const stmts: D1PreparedStatement[] = [];
  const ids = [...new Set([...r.works.map(eprintIdOf), also].filter((x): x is string => !!x))];
  if (ids.length) stmts.push(env.DB.prepare("SELECT id, title, authors FROM papers WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(ids)));
  const seenQ = new Set<string>();
  for (const w of r.works) {
    const kw = titleKeywords(w.title);
    if (kw.length < 2) continue;
    const q = kw.map((k) => `title:${ftsWord(k)}`).join(" AND ") + (fam ? ` AND authors:${ftsFamily(fam)}` : "");
    if (seenQ.has(q)) continue;
    seenQ.add(q);
    stmts.push(env.DB.prepare("SELECT p.id, p.title, p.authors FROM papers_fts f JOIN papers p ON p.rowid = f.rowid WHERE papers_fts MATCH ?1 LIMIT 5").bind(q));
  }
  const out = new Map<string, PaperLite>();
  for (let i = 0; i < stmts.length; i += 50) {
    const res = await env.DB.batch(stmts.slice(i, i + 50));
    for (const x of res) for (const p of x.results as { id: string; title: string; authors: string }[]) out.set(p.id, { id: p.id, title: p.title, authors: parseAuthors(p.authors) });
  }
  return out;
}

/** The record's works matched to our papers: one per paper (a known position beats an ambiguous
 *  one, then a vouched-for work, then an ePrint-id match), plus papers named whose authors don't
 *  match. `voucher` is a match whose work a publisher or university added, if any: it vouches that
 *  the record is that author's, so the rest of the record (works added by hand too) can link. */
export async function matchRecord(
  env: Env,
  r: OrcidRecord,
  also: string | null = null,
): Promise<{ matches: Map<string, WorkMatch>; misses: Map<string, Miss>; voucher: WorkMatch | null }> {
  const papers = await candidates(env, r, also);
  const matches = new Map<string, WorkMatch>();
  const misses = new Map<string, Miss>();
  const score = (m: WorkMatch) => (m.position !== null ? 4 : 0) + (vouched(m.work) ? 2 : 0) + (m.rule === "eprint-id" ? 1 : 0);
  let voucher: WorkMatch | null = null;
  for (const w of r.works) {
    for (const p of papers.values()) {
      const m = matchWork(r, w, p);
      if (!m) continue;
      if (isMiss(m)) {
        if (!misses.has(m.paper)) misses.set(m.paper, m);
        continue;
      }
      const cur = matches.get(m.paper);
      if (!cur || score(m) > score(cur)) matches.set(m.paper, m);
      if (!voucher && vouched(w)) voucher = m;
    }
  }
  for (const k of matches.keys()) misses.delete(k);
  return { matches, misses, voucher };
}

export interface SyncResult {
  record: OrcidRecord | null;
  linked: string[]; // papers newly linked (or whose author position was filled in)
  matches: Map<string, WorkMatch>;
  misses: Map<string, Miss>;
  blocked: string[];
  taken: Map<string, string>; // paper -> the account already linked as that author
  voucher: Voucher | null; // null: nobody vouches for the record, so nothing linked
}

/** Who vouches that an ORCID record is its owner's. */
export type Voucher = { paper: string; put_code: string; source: string } | { maintainers: true; at: string };

interface OrcidRecordRow {
  orcid: string;
  checked_at: string | null;
  vouched_by: string | null;
  verified_at: string | null;
  verified_by: string | null;
}

const recordRow = (env: Env, orcid: string) => env.DB.prepare("SELECT * FROM orcid_records WHERE orcid = ?1").bind(orcid).first<OrcidRecordRow>();

/** The voucher a stored record has: a publisher's work (as of the last read), else a maintainer. */
function voucherOf(row: OrcidRecordRow | null): Voucher | null {
  if (row?.vouched_by) return JSON.parse(row.vouched_by) as Voucher;
  if (row?.verified_at) return { maintainers: true, at: row.verified_at };
  return null;
}

/** Read an account's ORCID record and link it to every paper it lists, if the record is vouched
 *  for. `explicit` is the paper the person asked about on its claim page (it may undo their own
 *  earlier removal). Also notes works that have gone from the record since they linked a paper. */
export async function syncOrcid(env: Env, userId: string, orcid: string, explicit: string | null = null): Promise<SyncResult> {
  const out: SyncResult = { record: null, linked: [], matches: new Map(), misses: new Map(), blocked: [], taken: new Map(), voucher: null };
  const r = await readOrcid(env, orcid);
  if (!r) return out;
  out.record = r;
  const { matches, misses, voucher: work } = await matchRecord(env, r, explicit && !isManuscript(explicit) ? explicit : null);
  out.matches = matches;
  out.misses = misses;
  // A publisher's or university's work vouches for the record; failing that, a maintainer's verification.
  const byWork = work && { paper: work.paper, put_code: work.work.putCode, source: work.work.source };
  await env.DB.prepare(
    `INSERT INTO orcid_records (orcid, checked_at, vouched_by) VALUES (?1, ?2, ?3)
     ON CONFLICT (orcid) DO UPDATE SET checked_at = excluded.checked_at, vouched_by = excluded.vouched_by`,
  )
    .bind(orcid, nowIso(), byWork ? JSON.stringify(byWork) : null)
    .run();
  const vouchedBy = byWork ?? voucherOf(await recordRow(env, orcid));
  out.voucher = vouchedBy;
  for (const m of vouchedBy ? matches.values() : []) {
    const res = await link(env, {
      target: m.paper,
      userId,
      position: m.position,
      via: "orcid-work",
      by: null,
      orcid,
      putCode: m.work.putCode,
      evidence: workEvidence(r, m.work, { rule: m.rule, vouched_by: vouchedBy }),
      explicit: explicit === m.paper,
    });
    if (res === "linked" || res === "position_set") out.linked.push(m.paper);
    if (res === "blocked") out.blocked.push(m.paper);
    if (res === "taken") out.taken.set(m.paper, (await holderOf(env, m.paper, userId, m.position!)) ?? "");
  }
  // Links through this iD whose work is no longer on the record: log it once, keep the link.
  const putCodes = new Set(r.works.map((w) => w.putCode));
  const live = await env.DB.prepare("SELECT target, put_code FROM paper_authors WHERE user_id = ?1 AND via = 'orcid-work' AND orcid = ?2 AND removed_at IS NULL")
    .bind(userId, orcid)
    .all<{ target: string; put_code: string | null }>();
  for (const { target, put_code } of live.results) {
    if (matches.has(target) || (put_code && putCodes.has(put_code))) continue;
    const last = await env.DB.prepare("SELECT event FROM author_log WHERE target = ?1 AND user_id = ?2 ORDER BY id DESC LIMIT 1").bind(target, userId).first<{ event: Event }>();
    if (last?.event === "orcid_work_gone") continue;
    await write(env, { target, userId, by: null, event: "orcid_work_gone", via: "orcid-work", evidence: { orcid, works: r.works.length } }, () => []);
  }
  return out;
}

/** Link an ORCID iD's account to the manuscripts whose uploader gave that iD. */
async function syncManuscriptsFor(env: Env, userId: string, orcid: string): Promise<void> {
  const r = await env.DB.prepare(
    `SELECT m.id FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id
      WHERE m.removed_at IS NULL AND v.v = (SELECT MAX(v) FROM manuscript_versions WHERE manuscript_id = m.id) AND v.author_orcids LIKE ?1`,
  )
    .bind(`%"${orcid}"%`)
    .all<{ id: string }>();
  for (const { id } of r.results) await syncManuscript(env, id);
}

/** Bring a manuscript's links in line with the iDs its uploader gave (latest version): link the
 *  accounts that signed in with them, remove links for iDs no longer given. */
export async function syncManuscript(env: Env, id: string): Promise<void> {
  const t = await loadTarget(env, id);
  if (!t) return;
  const given = new Map<string, number>();
  t.orcids.forEach((o, i) => o && !given.has(o) && given.set(o, i));
  const owners = given.size
    ? await env.DB.prepare(
        `SELECT i.provider_user_id AS orcid, COALESCE(u.merged_into, u.id) AS uid FROM identities i JOIN users u ON u.id = i.user_id
          WHERE i.provider = 'orcid' AND i.provider_user_id IN (SELECT value FROM json_each(?1)) AND u.deleted_at IS NULL`,
      )
        .bind(JSON.stringify([...given.keys()]))
        .all<{ orcid: string; uid: string }>()
    : { results: [] as { orcid: string; uid: string }[] };
  for (const o of owners.results) {
    const pos = given.get(o.orcid)!;
    const cur = await getLinkAny(env, id, o.uid);
    if (!cur || cur.removed_at || cur.position !== pos) {
      // Only if the iD's record goes by the name the uploader gave: an uploader can't put their own
      // iD on someone else's name. No match, or ORCID unreachable: no link (a maintainer still can).
      const names = await readOrcidNames(env, o.orcid);
      if (!names || !matchingPositions([t.authors[pos]], names).length) continue;
    }
    await link(env, {
      target: id,
      userId: o.uid,
      position: pos,
      via: "manuscript-orcid",
      by: null,
      orcid: o.orcid,
      evidence: { orcid: o.orcid, author: t.authors[pos], given_by: "uploader" },
    });
  }
  const cur = await env.DB.prepare("SELECT user_id, orcid FROM paper_authors WHERE target = ?1 AND via = 'manuscript-orcid' AND removed_at IS NULL").bind(id).all<{ user_id: string; orcid: string }>();
  for (const c of cur.results) {
    if (!given.has(c.orcid)) await unlink(env, id, c.user_id, t.uploader, "removed", "", { orcid: c.orcid, reason: "the uploader no longer gives this iD" });
  }
}

/** After an ORCID sign-in (or adding ORCID to an account): link what the record and manuscripts
 *  show. Never throws; gives up after a few seconds (sign-in shouldn't wait on ORCID). */
export async function afterOrcidSignIn(env: Env, userId: string, orcid: string, ctx?: ExecutionContext): Promise<void> {
  const work = (async () => {
    await syncManuscriptsFor(env, userId, orcid);
    await syncOrcid(env, userId, orcid);
  })().catch((e) => console.error("authorship sync failed", e instanceof Error ? e.stack : String(e)));
  // In the background when we can (sign-in doesn't wait); otherwise wait a few seconds at most.
  if (ctx) ctx.waitUntil(work);
  else await Promise.race([work, new Promise((r) => setTimeout(r, 6000))]);
}

// ---------------------------------------------------------------------------------------------
// requests to the maintainers

interface RequestRow {
  id: number;
  kind: "paper" | "orcid";
  target: string;
  user_id: string;
  position: number | null;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  outcome: string | null;
}

/** What a maintainer sees about the person asking, saved with the request. */
async function claimantEvidence(env: Env, user: User, author: string | null): Promise<Record<string, unknown>> {
  const emails = await env.DB.prepare(
    "SELECT e.provider, e.email FROM identity_emails e JOIN identities i ON i.provider = e.provider AND i.provider_user_id = e.provider_user_id WHERE i.user_id = ?1",
  )
    .bind(user.id)
    .all<{ provider: string; email: string }>();
  return {
    author,
    account_name: user.displayName,
    sign_ins: user.identities.map((i) => `${i.provider}:${i.provider === "google" ? i.handle : i.providerUserId}${i.name ? ` (${i.name})` : ""}`),
    email_domains: [...new Set(emails.results.map((e) => e.email.split("@")[1]))],
  };
}

/** Open a request to the maintainers (from the form, or from an ORCID check they must confirm).
 *  Returns the claim page's notice code. */
async function makeRequest(
  env: Env,
  url: URL,
  u: User,
  t: Target,
  position: number | null,
  note: string,
  extra: Record<string, unknown> = {},
  ok = "requested",
): Promise<string> {
  if (await openRequest(env, t.id, u.id)) return "pending";
  const since = new Date(Date.now() - 86400_000).toISOString();
  const n = (await env.DB.prepare("SELECT count(*) AS n FROM author_requests WHERE user_id = ?1 AND created_at > ?2").bind(u.id, since).first<{ n: number }>())?.n ?? 0;
  if (n >= REQUESTS_DAILY) return "request-rate";
  const evidence = { ...(await claimantEvidence(env, u, position !== null ? t.authors[position] : null)), ...extra };
  await write(env, { target: t.id, userId: u.id, by: u.id, event: "requested", position, evidence, note }, (at) => [
    env.DB.prepare("INSERT INTO author_requests (target, user_id, position, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(t.id, u.id, position, note || null, at),
  ]);
  await notifyRequests(env, url.origin);
  return ok;
}

const recordTarget = (orcid: string) => `orcid/${orcid}`;

/** "This ORCID record is mine": asks the maintainers to verify a record nobody vouches for. The
 *  evidence keeps the record's name and the papers it would link. Returns a notice code. */
async function requestVerification(env: Env, url: URL, u: User, orcid: string, note: string): Promise<string> {
  const target = recordTarget(orcid);
  if (await openRequest(env, target, u.id)) return "pending";
  const since = new Date(Date.now() - 86400_000).toISOString();
  const n = (await env.DB.prepare("SELECT count(*) AS n FROM author_requests WHERE user_id = ?1 AND created_at > ?2").bind(u.id, since).first<{ n: number }>())?.n ?? 0;
  if (n >= REQUESTS_DAILY) return "request-rate";
  const r = await readOrcid(env, orcid);
  if (!r) return "orcid";
  const { matches } = await matchRecord(env, r);
  const papers = [...matches.values()].slice(0, 200).map((m) => ({ paper: m.paper, position: m.position, title: m.work.title, added_by: m.work.self ? "self" : m.work.source }));
  const evidence = { ...(await claimantEvidence(env, u, null)), orcid, orcid_name: recordName(r), works: r.works.length, papers };
  await write(env, { target, userId: u.id, by: u.id, event: "requested", evidence, note }, (at) => [
    env.DB.prepare("INSERT INTO author_requests (kind, target, user_id, note, created_at) VALUES ('orcid', ?1, ?2, ?3, ?4)").bind(target, u.id, note || null, at),
  ]);
  await notifyRequests(env, url.origin);
  return "requested";
}

/** A maintainer takes back their verification of a record. Papers already linked stay linked. */
async function unverify(env: Env, by: string, orcid: string, note: string): Promise<boolean> {
  const row = await recordRow(env, orcid);
  if (!row?.verified_at) return false;
  const owner = await env.DB.prepare("SELECT user_id FROM identities WHERE provider = 'orcid' AND provider_user_id = ?1").bind(orcid).first<{ user_id: string }>();
  await write(env, { target: recordTarget(orcid), userId: owner?.user_id ?? "", by, event: "unverified", evidence: { orcid, verified_at: row.verified_at, verified_by: row.verified_by }, note }, () => [
    env.DB.prepare("UPDATE orcid_records SET verified_at = NULL, verified_by = NULL WHERE orcid = ?1").bind(orcid),
  ]);
  return true;
}

/** Where an account's ORCID record stands, for its pages: null without an ORCID sign-in. */
export interface OrcidStatus {
  orcid: string;
  checked: boolean; // read at least once
  voucher: Voucher | null;
  pending: RequestRow | null; // an open request to verify it
  declined: RequestRow | null; // the last request, if declined
}

export async function orcidStatusOf(env: Env, u: User): Promise<OrcidStatus | null> {
  const orcid = u.identities.find((i) => i.provider === "orcid")?.providerUserId;
  if (!orcid) return null;
  const row = await recordRow(env, orcid);
  const pending = await openRequest(env, recordTarget(orcid), u.id);
  const last = pending ? null : await lastRequest(env, recordTarget(orcid), u.id);
  return { orcid, checked: !!row?.checked_at, voucher: voucherOf(row), pending, declined: last?.outcome === "declined" ? last : null };
}

async function openRequest(env: Env, target: string, userId: string): Promise<RequestRow | null> {
  return env.DB.prepare("SELECT * FROM author_requests WHERE target = ?1 AND user_id = ?2 AND decided_at IS NULL").bind(target, userId).first<RequestRow>();
}

/** An account's open requests, with the papers' titles (its /account page). */
export async function pendingRequestsOf(env: Env, userId: string): Promise<{ target: string; title: string }[]> {
  const r = await env.DB.prepare("SELECT target FROM author_requests WHERE user_id = ?1 AND kind = 'paper' AND decided_at IS NULL ORDER BY created_at DESC LIMIT 100").bind(userId).all<{ target: string }>();
  const out: { target: string; title: string }[] = [];
  for (const { target } of r.results) {
    const t = await loadTarget(env, target);
    if (t) out.push({ target, title: t.title });
  }
  return out;
}

async function lastRequest(env: Env, target: string, userId: string): Promise<RequestRow | null> {
  return env.DB.prepare("SELECT * FROM author_requests WHERE target = ?1 AND user_id = ?2 ORDER BY id DESC LIMIT 1").bind(target, userId).first<RequestRow>();
}

export async function decide(env: Env, by: string, id: number, outcome: "approved" | "declined", note: string): Promise<boolean> {
  const r = await env.DB.prepare("SELECT * FROM author_requests WHERE id = ?1 AND decided_at IS NULL").bind(id).first<RequestRow>();
  if (!r) return false;
  const req = await env.DB.prepare("SELECT evidence FROM author_log WHERE target = ?1 AND user_id = ?2 AND event = 'requested' ORDER BY id DESC LIMIT 1")
    .bind(r.target, r.user_id)
    .first<{ evidence: string | null }>();
  const evidence = { request: r.id, ...(req?.evidence ? JSON.parse(req.evidence) : {}) };
  const close = (at: string) => env.DB.prepare("UPDATE author_requests SET decided_at = ?2, decided_by = ?3, outcome = ?4 WHERE id = ?1 AND decided_at IS NULL").bind(id, at, by, outcome);
  if (r.kind === "orcid") {
    // "This ORCID record is mine": verified, the record's papers link like a publisher-backed one's.
    const orcid = r.target.slice("orcid/".length);
    if (outcome === "declined") {
      await write(env, { target: r.target, userId: r.user_id, by, event: "declined", evidence, note }, (at) => [close(at)]);
      return true;
    }
    await write(env, { target: r.target, userId: r.user_id, by, event: "verified", evidence, note }, (at) => [
      close(at),
      env.DB.prepare(
        `INSERT INTO orcid_records (orcid, verified_at, verified_by) VALUES (?1, ?2, ?3)
         ON CONFLICT (orcid) DO UPDATE SET verified_at = excluded.verified_at, verified_by = excluded.verified_by`,
      ).bind(orcid, at, by),
    ]);
    // Link the record's papers now, if it's still this account's sign-in.
    const owner = await env.DB.prepare("SELECT COALESCE(u.merged_into, u.id) AS uid FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'orcid' AND i.provider_user_id = ?1 AND u.suspended_at IS NULL")
      .bind(orcid)
      .first<{ uid: string }>();
    if (owner) await syncOrcid(env, owner.uid, orcid).catch((e) => console.error("authorship sync failed", e instanceof Error ? e.stack : String(e)));
    return true;
  }
  if (outcome === "declined") {
    await write(env, { target: r.target, userId: r.user_id, by, event: "declined", position: r.position, evidence, note }, (at) => [close(at)]);
    return true;
  }
  const at = nowIso();
  await env.DB.batch([
    close(at),
    env.DB.prepare(
      `INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, ?3, 'maintainer', ?4)
       ON CONFLICT (target, user_id) DO UPDATE SET position = COALESCE(excluded.position, paper_authors.position), via = 'maintainer', orcid = NULL, put_code = NULL,
         created_at = CASE WHEN paper_authors.removed_at IS NULL THEN paper_authors.created_at ELSE excluded.created_at END, removed_at = NULL`,
    ).bind(r.target, r.user_id, r.position, at),
    logStmt(env, { target: r.target, userId: r.user_id, by, event: "approved", via: "maintainer", position: r.position, evidence, note }, at),
  ]);
  return true;
}

/** Email the maintainer the open requests, at most once every 15 minutes. Never throws. */
async function notifyRequests(env: Env, origin: string): Promise<void> {
  if (!env.MAILER || !env.CONTACT_TO || !env.CONTACT_FROM) return;
  try {
    const now = new Date();
    const last = await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(LAST_EMAIL_KEY).first<{ value: string }>();
    if (last && now.getTime() - Date.parse(last.value) < EMAIL_EVERY) return;
    const claim = await env.DB.prepare(
      `INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value IS ?3`,
    )
      .bind(LAST_EMAIL_KEY, now.toISOString(), last?.value ?? null)
      .run();
    if (!claim.meta.changes) return;
    const n = (await env.DB.prepare("SELECT count(*) AS n FROM author_requests WHERE decided_at IS NULL").first<{ n: number }>())?.n ?? 0;
    if (!n) return;
    await env.MAILER.send({
      from: { name: `${env.SITE_NAME} authorship`, email: env.CONTACT_FROM },
      to: env.CONTACT_TO,
      subject: `[${env.SITE_NAME}] ${n} authorship request${n === 1 ? "" : "s"} to review`,
      text: `${n} open authorship request${n === 1 ? "" : "s"}:\n${origin}/review/authors\n`,
    });
  } catch (e) {
    console.error("authorship email failed", e instanceof Error ? e.stack : String(e));
  }
}

// ---------------------------------------------------------------------------------------------
// pages

const PATH_RE = /^\/(\d{4}\/\d{1,6}|\d{4}-\d{2}-\d{2}\/\d{1,4})\/authors(\/claim|\/\d{1,3})?\/?$/;
export const isAuthorsPath = (path: string): boolean => PATH_RE.test(path) || path === "/review/authors" || path === "/review/authors/act" || path === VERIFY || path === FIND;
export const claimHref = (target: string, position: number | null = null) => `/${target}/authors/claim${position === null ? "" : `?as=${position}`}`;

const VIA_TEXT: Record<Via, string> = {
  "orcid-work": "through ORCID",
  "orcid-name": "by name, on a verified ORCID record",
  "manuscript-orcid": "through the uploader's ORCID iDs",
  maintainer: "approved by the maintainers",
};

const authorName = (t: Target, pos: number | null) => (pos !== null && t.authors[pos] ? t.authors[pos] : "an author");

/** Papers listing this name as an author (the whole name, as a phrase), newest first. */
export const authorSearchHref = (name: string): string =>
  `/search?${new URLSearchParams({ q: `author:"${name.replace(/"/g, " ").trim()}"`, sort: "new" })}`;

/** /<paper>/authors/<n>: an author not linked to an account (a linked one goes to their profile). */
async function authorPage(env: Env, t: Target, position: number): Promise<Response> {
  const name = t.authors[position];
  if (name === undefined) return messagePage(env, 404, "No such author", html`<p>${t.id} has ${t.authors.length} authors.</p>`);
  const linked = await linkedPositions(env, t.id);
  if (linked.has(position)) return redirect303(`/u/${linked.get(position)!}`);
  return page(env, {
    title: `${name} · ${t.id}`,
    cache: "public, max-age=60",
    noindex: true,
    body: html`<div class="authors-page">
  <h1 class="settings-title">${name}</h1>
  <p>Author of <a href="/${t.id}" class="tex">${t.title}</a>. Not linked to an account on ${env.SITE_NAME} yet.</p>
  ${claimCard(t.id, position)}
  <p class="mt-3"><a href="${authorSearchHref(name)}" rel="nofollow">Papers listing ${name}</a></p>
</div>`,
  });
}

// --- the claim page

type Notice = { ok?: string; err?: string };

const NOTICES: Record<string, Notice> = {
  linked: { ok: "Linked." },
  position: { ok: "Saved." },
  requested: { ok: "Sent to the maintainers." },
  withdrawn: { ok: "Request withdrawn." },
  removed: { ok: "Removed." },
  "no-match": { err: "This paper isn't on your ORCID record. Add it (its visibility set to Everyone), then check again." },
  "name": { err: "Your ORCID record lists this paper, but its name doesn't match an author's. Ask the maintainers instead." },
  blocked: { err: "A maintainer removed this link. Ask the maintainers." },
  unvouched: { err: "Your ORCID record lists this paper, but it needs verifying first." },
  taken: { ok: "Another account is linked as this author. Sent to the maintainers." },
  "position-taken": { err: "Another account is linked as that author. Ask the maintainers." },
  orcid: { err: "ORCID didn't answer. Try again in a minute." },
  rate: { err: "That's a lot of checks. Try again later." },
  "request-rate": { err: "That's a lot of requests for one day. Try again tomorrow." },
  pending: { err: "Your request is already with the maintainers." },
};

const VERIFY = "/authors/verify";
const bibHtml = (t: Target) => html`<details class="mt-2"><summary class="settings-link">BibTeX to import into ORCID</summary><pre class="authors-bib">${t.bibtex}</pre></details>`;

/** Why a record nobody vouches for doesn't link on its own, in one line. */
const unverifiedLine = (st: OrcidStatus) =>
  st.pending
    ? html`Your ORCID record is waiting for the maintainers to verify it. You can comment meanwhile; the Author badge appears once it's verified.`
    : html`Your ORCID record needs verifying: no publisher or university has added any of our papers to it, so we can't tell it's yours.`;

async function claimPage(env: Env, a: Actor, t: Target, notice: Notice, as: number | null = null): Promise<Response> {
  const u = a.user;
  const ids = (await env.DB.prepare("SELECT id FROM users WHERE id = ?1 OR merged_into = ?1").bind(u.id).all<{ id: string }>()).results.map((x) => x.id);
  const mine = (
    await env.DB.prepare(`SELECT * FROM paper_authors WHERE target = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND removed_at IS NULL`)
      .bind(t.id, JSON.stringify(ids))
      .all<LinkRow>()
  ).results[0];
  const pending = await openRequest(env, t.id, u.id);
  const last = pending ? null : await lastRequest(env, t.id, u.id);
  const st = await orcidStatusOf(env, u);
  const action = claimHref(t.id);
  const authorSelect = (selected: number | null) =>
    html`<select class="form-select form-select-sm" name="position" required aria-label="Which author are you?">
      <option value="">Which author are you?</option>
      ${t.authors.map((a, i) => html`<option value="${i}"${selected === i ? " selected" : ""}>${a}</option>`)}
    </select>`;

  const linkedHtml =
    mine &&
    html`<section class="acct-section">
  <div class="acct-card"><div class="acct-row acct-row-top"><span class="acct-main">
    <span class="acct-label">${mine.position !== null ? t.authors[mine.position] : "Which author are you?"}</span>
    <span class="acct-sub">${VIA_TEXT[mine.via]}, ${when(mine.created_at)}</span>
    ${mine.position === null &&
    html`<form method="post" action="${action}" class="d-flex gap-2 mt-2"><input type="hidden" name="action" value="position">${authorSelect(as)}<button class="btn btn-sm btn-outline-dark">Save</button></form>`}
  </span>
  <form method="post" action="${action}"><input type="hidden" name="action" value="remove"><button class="btn btn-sm btn-outline-dark">Remove me</button></form>
  </div></div>
</section>`;

  const orcidHtml =
    !mine &&
    t.kind === "eprint" &&
    html`<section class="acct-section">
  <h2 class="acct-h">Through ORCID</h2>
  <div class="acct-card"><div class="acct-row acct-row-top"><span class="acct-main">
  ${!st
    ? html`<span class="acct-sub">Sign in with ORCID: the papers on your ORCID record link to you.</span>
    <a class="btn btn-sm btn-outline-dark mt-2" href="/account">Connect ORCID</a>`
    : st.checked && !st.voucher
      ? html`<span class="acct-sub">${unverifiedLine(st)}</span>
    <a class="btn btn-sm btn-outline-dark mt-2" href="${VERIFY}">${st.pending ? "Verification pending" : "Verify my ORCID record"}</a>
    <span class="acct-sub mt-2">Make sure this paper is on your <a href="https://orcid.org/${st.orcid}" rel="noopener">ORCID record</a> (visible to Everyone).</span>
    ${bibHtml(t)}`
      : html`<span class="acct-sub">Add this paper to your <a href="https://orcid.org/${st.orcid}" rel="noopener">ORCID record</a> (visible to Everyone), then check.</span>
    ${bibHtml(t)}
    <form method="post" action="${action}" class="mt-2"><input type="hidden" name="action" value="check"><button class="btn btn-sm btn-outline-dark">Check my ORCID record</button></form>`}
  </span></div></div>
</section>`;

  const askHtml =
    !mine &&
    html`<section class="acct-section">
  <h2 class="acct-h">Ask the maintainers</h2>
  <div class="acct-card"><div class="acct-row acct-row-top"><span class="acct-main">
  ${pending
    ? html`<span class="acct-label">Requested ${when(pending.created_at)} · pending</span>
    <span class="acct-sub">You can comment meanwhile; the Author badge appears once it's approved.</span>
    <form method="post" action="${action}" class="mt-2"><input type="hidden" name="action" value="withdraw"><button class="btn btn-sm btn-outline-dark">Withdraw</button></form>`
    : html`${st && t.kind === "eprint" && html`<span class="acct-sub">For a paper that can't go on your ORCID record.</span>`}
    ${last?.outcome === "declined" && html`<span class="acct-sub">Declined ${when(last.decided_at!)}.</span>`}
    <form method="post" action="${action}" class="authors-ask mt-2">
      <input type="hidden" name="action" value="request">
      ${authorSelect(as)}
      <textarea class="form-control form-control-sm" name="note" maxlength="${MAX_NOTE}" rows="3" placeholder="Anything that helps (optional)"></textarea>
      <button class="btn btn-sm btn-outline-dark">Send</button>
    </form>`}
  </span></div></div>
</section>`;

  const noun = t.kind === "eprint" ? "paper" : "manuscript";
  const heading = mine ? `You're an author of this ${noun}` : `Claim this ${noun}`;
  return page(env, {
    title: `${heading} · ${t.id}`,
    ...NO_STORE,
    width: "narrow",
    body: html`<div class="authors-claim">
  ${notice.ok && html`<p class="settings-notice" role="status">${notice.ok}</p>`}
  ${notice.err && html`<p class="settings-notice settings-notice-err" role="alert">${notice.err}</p>`}
  <h1 class="settings-title">${heading}</h1>
  <div class="profile-papers mb-4"><a class="profile-paper" href="/${t.id}"><span class="profile-paper-title tex">${t.title}</span><span class="profile-paper-meta"><span class="profile-paper-id">${t.id}</span> · ${t.authors.join(", ")}</span></a></div>
  ${linkedHtml}${orcidHtml}${askHtml}
</div>`,
  });
}

async function claimPost(env: Env, req: Request, url: URL, a: Actor, t: Target): Promise<Response> {
  const form = await req.formData().catch(() => new FormData());
  const field = (k: string) => String(form.get(k) ?? "").trim();
  const back = (code: string) => redirect303(`${claimHref(t.id)}?n=${code}`);
  const u = a.user;
  const posRaw = field("position");
  const position = /^\d{1,4}$/.test(posRaw) && Number(posRaw) < t.authors.length ? Number(posRaw) : null;
  const since = (ms: number) => new Date(Date.now() - ms).toISOString();

  switch (field("action")) {
    case "check": {
      const orcid = u.identities.find((i) => i.provider === "orcid")?.providerUserId;
      if (!orcid || t.kind !== "eprint") return back("no-match");
      // Every check is logged (matched or not), and counts toward the hourly limit.
      const n = (
        await env.DB.prepare("SELECT count(*) AS n FROM author_log WHERE by = ?1 AND event IN ('checked', 'check_no_match') AND at > ?2")
          .bind(u.id, since(3600_000))
          .first<{ n: number }>()
      )?.n ?? 0;
      if (n >= CHECKS_HOURLY) return back("rate");
      const s = await syncOrcid(env, u.id, orcid, t.id);
      if (!s.record) return back("orcid");
      const m = s.matches.get(t.id);
      if (m) {
        const blocked = s.blocked.includes(t.id);
        const taken = s.taken.get(t.id);
        const unvouched = !s.voucher;
        const evidence = workEvidence(s.record, m.work, { rule: m.rule, blocked: blocked || undefined, taken_by: taken, unvouched: unvouched || undefined });
        await write(env, { target: t.id, userId: u.id, by: u.id, event: "checked", via: "orcid-work", evidence }, () => []);
        if (blocked) return back("blocked");
        // Nobody vouches for the record: it needs verifying (the page says how). Someone else is
        // linked as that author: the record's listing goes to the maintainers as a request.
        if (unvouched) return back("unvouched");
        if (taken !== undefined) return back(await makeRequest(env, url, u, t, m.position, "", { orcid_work: evidence }, "taken"));
        return back("linked");
      }
      const miss = s.misses.get(t.id);
      await write(
        env,
        {
          target: t.id,
          userId: u.id,
          by: u.id,
          event: "check_no_match",
          evidence: miss ? workEvidence(s.record, miss.work, { reason: "name", paper_authors: t.authors }) : { orcid, orcid_name: recordName(s.record), works: s.record.works.length },
        },
        () => [],
      );
      return back(miss ? "name" : "no-match");
    }
    case "request":
      return back(await makeRequest(env, url, u, t, position, field("note").replace(/\r\n?/g, "\n").slice(0, MAX_NOTE)));
    case "withdraw": {
      const r = await openRequest(env, t.id, u.id);
      if (r) {
        await write(env, { target: t.id, userId: u.id, by: u.id, event: "withdrawn", position: r.position }, (at) => [
          env.DB.prepare("UPDATE author_requests SET decided_at = ?2, decided_by = ?3, outcome = 'withdrawn' WHERE id = ?1 AND decided_at IS NULL").bind(r.id, at, u.id),
        ]);
      }
      return back("withdrawn");
    }
    case "remove": {
      const ids = (await env.DB.prepare("SELECT id FROM users WHERE id = ?1 OR merged_into = ?1").bind(u.id).all<{ id: string }>()).results.map((x) => x.id);
      for (const id of ids) await unlink(env, t.id, id, u.id, "removed_self");
      return back("removed");
    }
    case "position": {
      if (position === null) return back("position");
      const ids = (await env.DB.prepare("SELECT id FROM users WHERE id = ?1 OR merged_into = ?1").bind(u.id).all<{ id: string }>()).results.map((x) => x.id);
      for (const id of ids) {
        const cur = await getLink(env, t.id, id);
        if (cur && !cur.removed_at && cur.position === null) {
          const res = await link(env, { target: t.id, userId: id, position, via: cur.via, by: u.id, evidence: { author: t.authors[position], chosen_by: "self" } });
          if (res === "taken") return back("position-taken");
        }
      }
      return back("position");
    }
  }
  return back("");
}

// --- your ORCID record (/authors/verify)

const VERIFY_NOTICES: Record<string, Notice> = {
  checked: { ok: "Checked." },
  requested: { ok: "Sent to the maintainers." },
  withdrawn: { ok: "Request withdrawn." },
  pending: { err: "Your request is already with the maintainers." },
  orcid: { err: "ORCID didn't answer. Try again in a minute." },
  rate: { err: "That's a lot of checks. Try again later." },
  "request-rate": { err: "That's a lot of requests for one day. Try again tomorrow." },
};

async function verifyPage(env: Env, a: Actor, notice: Notice): Promise<Response> {
  const st = await orcidStatusOf(env, a.user);
  const v = st?.voucher;
  const body = !st
    ? html`<span class="acct-sub">Sign in with ORCID: the papers on your ORCID record link to you.</span>
    <a class="btn btn-sm btn-outline-dark mt-2" href="/account">Connect ORCID</a>`
    : html`<span class="acct-label"><a href="https://orcid.org/${st.orcid}" rel="noopener">${st.orcid}</a></span>
    <span class="acct-sub">${
      v && "paper" in v
        ? html`Vouched for: ${v.source} added <a href="/${v.paper}">${v.paper}</a> to it. Your papers on it link to you.`
        : v
          ? html`Verified by the maintainers ${when(v.at)}. Your papers on it link to you.`
          : st.checked
            ? unverifiedLine(st)
            : "Not checked yet."
    }</span>
    <form method="post" action="${VERIFY}" class="mt-2"><input type="hidden" name="action" value="check"><button class="btn btn-sm btn-outline-dark">Check my ORCID record</button></form>
    ${st.checked && !v &&
    (st.pending
      ? html`<form method="post" action="${VERIFY}" class="mt-2"><input type="hidden" name="action" value="withdraw"><button class="btn btn-sm btn-outline-dark">Withdraw the request</button></form>`
      : html`${st.declined && html`<span class="acct-sub mt-2">Declined ${when(st.declined.decided_at!)}.</span>`}
    <form method="post" action="${VERIFY}" class="authors-ask mt-2">
      <input type="hidden" name="action" value="request">
      <textarea class="form-control form-control-sm" name="note" maxlength="${MAX_NOTE}" rows="3" placeholder="Anything that helps (optional)"></textarea>
      <button class="btn btn-sm btn-outline-dark">Ask the maintainers to verify it</button>
    </form>`)}`;
  return page(env, {
    title: "Your ORCID record",
    ...NO_STORE,
    width: "narrow",
    body: html`<div class="authors-claim">
  ${notice.ok && html`<p class="settings-notice" role="status">${notice.ok}</p>`}
  ${notice.err && html`<p class="settings-notice settings-notice-err" role="alert">${notice.err}</p>`}
  <h1 class="settings-title">Your ORCID record</h1>
  <section class="acct-section">
  <div class="acct-card"><div class="acct-row acct-row-top"><span class="acct-main">${body}</span></div></div>
  </section>
</div>`,
  });
}

/** Re-read an account's ORCID record and link what it lists (rate-limited, logged). A notice code. */
async function checkRecord(env: Env, userId: string, orcid: string): Promise<string> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const n = (
    await env.DB.prepare("SELECT count(*) AS n FROM author_log WHERE by = ?1 AND event IN ('checked', 'check_no_match') AND at > ?2")
      .bind(userId, since)
      .first<{ n: number }>()
  )?.n ?? 0;
  if (n >= CHECKS_HOURLY) return "rate";
  const s = await syncOrcid(env, userId, orcid);
  if (!s.record) return "orcid";
  await write(env, { target: recordTarget(orcid), userId, by: userId, event: "checked", evidence: { orcid, works: s.record.works.length, matched: s.matches.size, vouched_by: s.voucher } }, () => []);
  return "checked";
}

async function verifyPost(env: Env, req: Request, url: URL, a: Actor): Promise<Response> {
  const form = await req.formData().catch(() => new FormData());
  const field = (k: string) => String(form.get(k) ?? "").trim();
  const back = (code: string) => redirect303(`${VERIFY}?n=${code}`);
  const u = a.user;
  const orcid = u.identities.find((i) => i.provider === "orcid")?.providerUserId;
  if (!orcid) return back("");
  const target = recordTarget(orcid);
  switch (field("action")) {
    case "check":
      return back(await checkRecord(env, u.id, orcid));
    case "request":
      return back(await requestVerification(env, url, u, orcid, field("note").replace(/\r\n?/g, "\n").slice(0, MAX_NOTE)));
    case "withdraw": {
      const r = await openRequest(env, target, u.id);
      if (r) {
        await write(env, { target, userId: u.id, by: u.id, event: "withdrawn" }, (at) => [
          env.DB.prepare("UPDATE author_requests SET decided_at = ?2, decided_by = ?3, outcome = 'withdrawn' WHERE id = ?1 AND decided_at IS NULL").bind(r.id, at, u.id),
        ]);
      }
      return back("withdrawn");
    }
  }
  return back("");
}

// --- link more papers (/authors/find)

export const FIND = "/authors/find";
const MORE_ICON = raw(
  `<svg class="cm-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><circle cx="4.5" cy="10" r="1.6" fill="currentColor"/><circle cx="10" cy="10" r="1.6" fill="currentColor"/><circle cx="15.5" cy="10" r="1.6" fill="currentColor"/></svg>`,
);
const MAX_SUGGESTIONS = 50;

const FIND_NOTICES: Record<string, Notice> = {
  added: { ok: "Added." },
  removed: { ok: "Removed." },
  "added-all": { ok: "Added." },
  checked: { ok: "Checked." },
  taken: { ok: "Another account is linked as this author. Sent to the maintainers." },
  pending: { err: "Your request is already with the maintainers." },
  "no-match": { err: "Your ORCID record's name doesn't match an author of that paper." },
  unvouched: { err: "Your ORCID record needs verifying first." },
  blocked: { err: "A maintainer removed this link. Ask the maintainers." },
  orcid: { err: "ORCID didn't answer. Try again in a minute." },
  rate: { err: "That's a lot of checks. Try again later." },
  "request-rate": { err: "That's a lot of requests for one day. Try again tomorrow." },
  id: { err: "That isn't a paper here." },
};

type Names = ReturnType<typeof parsePerson>;

/** ePrint papers listing one of the record's names that this account isn't linked to, hasn't
 *  removed itself from and hasn't asked about, newest first. */
async function suggestions(env: Env, userId: string, names: Names): Promise<{ p: PaperLite; positions: number[] }[]> {
  const fams = [...new Set(recordNames(names).map(([, f]) => [...f].sort((a, b) => b.length - a.length)[0]).filter((f) => f && f.length >= 2))];
  if (!fams.length) return [];
  const q = fams.map((f) => `authors : ${ftsFamily(f)}`).join(" OR ");
  const [rows, mine] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.id, p.title, p.authors FROM papers_fts f JOIN papers p ON p.rowid = f.rowid
        WHERE papers_fts MATCH ?1 AND p.withdrawn = 0 ORDER BY p.year DESC, p.num DESC LIMIT 500`,
    ).bind(q),
    env.DB.prepare(
      `SELECT target FROM paper_authors WHERE user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1)
       UNION SELECT target FROM author_requests WHERE user_id = ?1 AND decided_at IS NULL`,
    ).bind(userId),
  ]);
  const skip = new Set((mine.results as { target: string }[]).map((x) => x.target));
  const out: { p: PaperLite; positions: number[] }[] = [];
  for (const r of rows.results as { id: string; title: string; authors: string }[]) {
    if (skip.has(r.id)) continue;
    const p = { id: r.id, title: r.title, authors: parseAuthors(r.authors) };
    const positions = matchingPositions(p.authors, names);
    if (positions.length) out.push({ p, positions });
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

/** Papers this account is linked to (or removed itself from), and ones it asked about. */
async function claimedBy(env: Env, userId: string): Promise<{ linked: Set<string>; pending: Set<string> }> {
  const [l, r] = await env.DB.batch([
    env.DB.prepare("SELECT target, removed_at FROM paper_authors WHERE user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1)").bind(userId),
    env.DB.prepare("SELECT target FROM author_requests WHERE user_id = ?1 AND decided_at IS NULL").bind(userId),
  ]);
  const rows = l.results as { target: string; removed_at: string | null }[];
  return { linked: new Set(rows.filter((x) => !x.removed_at).map((x) => x.target)), pending: new Set((r.results as { target: string }[]).map((x) => x.target)) };
}

/** Papers for the search box: the one paper an id names, else a full-text search. */
async function findPapers(env: Env, q: string): Promise<PaperLite[]> {
  const id = normTarget(q);
  if (id) {
    const t = await loadTarget(env, id);
    return t ? [{ id: t.id, title: t.title, authors: t.authors }] : [];
  }
  const fts = toFtsQuery(q);
  if (!fts) return [];
  const r = await env.DB.prepare(
    `SELECT p.id, p.title, p.authors FROM papers_fts f JOIN papers p ON p.rowid = f.rowid
      WHERE papers_fts MATCH ?1 ORDER BY bm25(papers_fts, 0.0, 10.0, 5.0, 1.0) LIMIT 20`,
  )
    .bind(fts)
    .all<{ id: string; title: string; authors: string }>()
    .catch(() => ({ results: [] as { id: string; title: string; authors: string }[] }));
  return r.results.map((x) => ({ id: x.id, title: x.title, authors: parseAuthors(x.authors) }));
}

async function findPage(env: Env, a: Actor, url: URL, notice: Notice): Promise<Response> {
  const u = a.user;
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
  const st = await orcidStatusOf(env, u);
  const names = st?.voucher ? await readOrcidNames(env, st.orcid) : null;
  const sugg = names ? await suggestions(env, u.id, names) : [];
  const found = q ? await findPapers(env, q) : [];
  const mine = await claimedBy(env, u.id);
  const own = await papersOf(env, u.id);

  const row = (p: PaperLite) => {
    const at = names ? matchingPositions(p.authors, names) : [];
    const action = mine.linked.has(p.id)
      ? html`<details class="cm-menu find-menu"><summary class="cm-act" aria-label="More options">${MORE_ICON}</summary><div class="cm-menu-list">
      <form method="post" action="${FIND}"><input type="hidden" name="action" value="remove"><input type="hidden" name="paper" value="${p.id}">${q && html`<input type="hidden" name="q" value="${q}">`}<button class="cm-menu-item" type="submit">Remove from my profile</button></form>
    </div></details>`
      : mine.pending.has(p.id)
        ? html`<span class="find-state">Requested</span>`
        : at.length && EPRINT.test(p.id)
          ? html`<form method="post" action="${FIND}"><input type="hidden" name="action" value="add"><input type="hidden" name="paper" value="${p.id}">${q && html`<input type="hidden" name="q" value="${q}">`}<button class="btn btn-sm btn-outline-dark">Add</button></form>`
          : html`<a class="btn btn-sm btn-outline-dark" href="${claimHref(p.id)}">Claim</a>`;
    return html`<div class="acct-row find-row"><span class="acct-main">
    <a class="acct-label tex" href="/${p.id}">${p.title}</a>
    <span class="acct-sub">${p.id} · ${p.authors.map((n, i) => html`${i ? ", " : ""}${at.includes(i) ? html`<strong>${n}</strong>` : n}`)}</span></span>
    ${action}
  </div>`;
  };

  const suggested = !st
    ? html`<div class="acct-row acct-row-top"><span class="acct-main"><span class="acct-sub">Sign in with ORCID to see papers that list your name.</span>
    <a class="btn btn-sm btn-outline-dark mt-2" href="/account">Connect ORCID</a></span></div>`
    : !st.voucher
      ? html`<a class="acct-row acct-link" href="${VERIFY}"><span class="acct-main"><span class="acct-label">Verify your ORCID record</span><span class="acct-sub">to see papers that list your name</span></span></a>`
      : !names
        ? html`<div class="acct-row"><span class="acct-sub">ORCID didn't answer. Try again in a minute.</span></div>`
        : !sugg.length
          ? html`<div class="acct-row"><span class="acct-sub">No other papers list ${recordName(names)}.</span></div>`
          : sugg.map(({ p }) => row(p));

  return page(env, {
    title: "Your papers",
    ...NO_STORE,
    width: "narrow",
    body: html`<div class="authors-claim find-page">
  ${notice.ok && html`<p class="settings-notice" role="status">${notice.ok}</p>`}
  ${notice.err && html`<p class="settings-notice settings-notice-err" role="alert">${notice.err}</p>`}
  <h1 class="settings-title">Your papers</h1>
  <form method="get" action="${FIND}" class="find-search" role="search">
    <input class="form-control" type="search" name="q" value="${q}" placeholder="Search by title or author, or go to 2024/123" aria-label="Search papers" autocomplete="off">
    <button class="btn btn-outline-dark">Search</button>
  </form>
  ${q &&
  html`<section class="acct-section">
  <h2 class="acct-h">Results</h2>
  <div class="acct-card">${found.length ? found.map(row) : html`<div class="acct-row"><span class="acct-sub">No papers found.</span></div>`}</div>
  </section>`}
  ${own.length > 0 &&
  html`<section class="acct-section">
  <h2 class="acct-h">Linked to you</h2>
  <div class="acct-card">${own.map((p) => row({ id: p.target, title: p.title, authors: p.authors }))}</div>
  </section>`}
  <section class="acct-section">
  <div class="find-head"><h2 class="acct-h">Papers listing your name</h2>${sugg.length > 1 &&
    html`<form method="post" action="${FIND}"><input type="hidden" name="action" value="add-all"><button class="btn btn-sm btn-outline-dark">Add all ${sugg.length}</button></form>`}</div>
  <div class="acct-card">${suggested}</div>
  </section>
  ${st &&
  html`<section class="acct-section">
  <h2 class="acct-h">From your ORCID record</h2>
  <div class="acct-card"><div class="acct-row acct-row-top"><span class="acct-main">
    <span class="acct-sub">Add papers to your <a href="https://orcid.org/${st.orcid}" rel="noopener">ORCID record</a> (visible to Everyone), then check.</span>
    <form method="post" action="${FIND}" class="mt-2"><input type="hidden" name="action" value="check"><button class="btn btn-sm btn-outline-dark">Check my ORCID record</button></form>
  </span></div></div>
  </section>`}
</div>`,
  });
}

/** What adding by name needs: a vouched-for record, and its names as ORCID has them now. */
async function nameContext(env: Env, orcid: string): Promise<{ orcid: string; names: Names; voucher: Voucher } | string> {
  const voucher = voucherOf(await recordRow(env, orcid));
  if (!voucher) return "unvouched";
  const names = await readOrcidNames(env, orcid);
  return names ? { orcid, names, voucher } : "orcid";
}

/** Link one paper whose author list has the record's name (a slot someone else holds goes to the
 *  maintainers instead). A notice code. */
async function addByName(env: Env, url: URL, u: User, t: Target, c: { orcid: string; names: Names; voucher: Voucher }): Promise<string> {
  const positions = matchingPositions(t.authors, c.names);
  if (!positions.length) return "no-match";
  const position = positions.length === 1 ? positions[0] : null;
  const evidence = { orcid: c.orcid, orcid_name: recordName(c.names), author: position !== null ? t.authors[position] : null, rule: "name", vouched_by: c.voucher };
  const res = await link(env, { target: t.id, userId: u.id, position, via: "orcid-name", by: u.id, orcid: c.orcid, evidence, explicit: true });
  if (res === "taken") return makeRequest(env, url, u, t, position, "", { orcid_name: evidence }, "taken");
  return res === "blocked" ? "blocked" : "added";
}

async function findPost(env: Env, req: Request, url: URL, a: Actor): Promise<Response> {
  const form = await req.formData().catch(() => new FormData());
  const field = (k: string) => String(form.get(k) ?? "").trim();
  const q = field("q").slice(0, 200);
  const back = (code: string) => redirect303(`${FIND}?${new URLSearchParams(q ? { q, n: code } : { n: code }).toString()}`);
  const u = a.user;
  if (field("action") === "remove") {
    // Unlinking needs no ORCID: a link a maintainer approved can go too.
    const id = normTarget(field("paper"));
    if (!id) return back("");
    const ids = (await env.DB.prepare("SELECT id FROM users WHERE id = ?1 OR merged_into = ?1").bind(u.id).all<{ id: string }>()).results.map((x) => x.id);
    for (const x of ids) await unlink(env, id, x, u.id, "removed_self");
    return back("removed");
  }
  const orcid = u.identities.find((i) => i.provider === "orcid")?.providerUserId;
  if (!orcid) return back("");
  switch (field("action")) {
    case "check": {
      const code = await checkRecord(env, u.id, orcid);
      return back(code);
    }
    case "add": {
      const id = normTarget(field("paper"));
      const t = id ? await loadTarget(env, id) : null;
      if (!t || t.kind !== "eprint") return back("id");
      const ctx = await nameContext(env, orcid);
      if (typeof ctx === "string") return back(ctx);
      return back(await addByName(env, url, u, t, ctx));
    }
    case "add-all": {
      const ctx = await nameContext(env, orcid);
      if (typeof ctx === "string") return back(ctx);
      for (const { p } of await suggestions(env, u.id, ctx.names)) {
        const t = await loadTarget(env, p.id);
        if (t) await addByName(env, url, u, t, ctx);
      }
      return back("added-all");
    }
  }
  return back("");
}

// --- maintainers

const REVIEW = "/review/authors";
/** Requests per page (each shows its account's facts), and log events per page. */
const REQUESTS_PAGE = 20;
const EVENTS_PAGE = 50;
type ReviewView = "requests" | "events" | "orcid";

async function reviewPage(env: Env, url: URL): Promise<Response> {
  let q = (url.searchParams.get("target") ?? "").trim().slice(0, 200).replace(/^https?:\/\/[^/]+\//, "");
  while (q.endsWith("/")) q = q.slice(0, -1);
  const done = url.searchParams.get("done");
  const showRaw = url.searchParams.get("show");
  const view: ReviewView = showRaw === "events" || showRaw === "orcid" ? showRaw : "requests";
  const pg = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
  const lookup = q && (EPRINT.test(q) || MANUSCRIPT.test(q)) ? normTarget(q) : null;
  const lt = lookup ? await loadTarget(env, lookup) : null;
  // Where an action returns to: this page as it is, without the last action's notice.
  const backUrl = new URL(url);
  backUrl.searchParams.delete("done");
  const back = `${REVIEW}${backUrl.search}`;
  const link = (o: { show?: ReviewView; target?: string; page?: number }) => {
    const p = new URLSearchParams();
    if (o.target) p.set("target", o.target);
    else if (o.show && o.show !== "requests") p.set("show", o.show);
    if (o.page && o.page > 1) p.set("page", String(o.page));
    const s = p.toString();
    return s ? `${REVIEW}?${s}` : REVIEW;
  };

  const [openN, verifiedN] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS n FROM author_requests WHERE decided_at IS NULL"),
    env.DB.prepare("SELECT count(*) AS n FROM orcid_records WHERE verified_at IS NOT NULL"),
  ]);
  const nOpen = (openN.results[0] as { n: number } | undefined)?.n ?? 0;
  const nVerified = (verifiedN.results[0] as { n: number } | undefined)?.n ?? 0;

  // The current view's page of rows, and everyone it names.
  let open: RequestRow[] = [];
  let log: LogFull[] = [];
  let verified: { orcid: string; verified_at: string; verified_by: string }[] = [];
  let links: AuthorLink[] = [];
  let total = 0;
  let per = EVENTS_PAGE;
  if (lookup) {
    if (lt) {
      links = await authorLinks(env, lt.id);
      total = (await env.DB.prepare("SELECT count(*) AS n FROM author_log WHERE target = ?1").bind(lt.id).first<{ n: number }>())?.n ?? 0;
      log = (await env.DB.prepare("SELECT * FROM author_log WHERE target = ?1 ORDER BY id DESC LIMIT ?2 OFFSET ?3").bind(lt.id, per, (pg - 1) * per).all<LogFull>()).results;
    }
  } else if (view === "requests") {
    per = REQUESTS_PAGE;
    total = nOpen;
    open = (await env.DB.prepare("SELECT * FROM author_requests WHERE decided_at IS NULL ORDER BY created_at, id LIMIT ?1 OFFSET ?2").bind(per, (pg - 1) * per).all<RequestRow>()).results;
  } else if (view === "events") {
    total = (await env.DB.prepare("SELECT count(*) AS n FROM author_log").first<{ n: number }>())?.n ?? 0;
    log = (await env.DB.prepare("SELECT * FROM author_log ORDER BY id DESC LIMIT ?1 OFFSET ?2").bind(per, (pg - 1) * per).all<LogFull>()).results;
  } else {
    total = nVerified;
    verified = (
      await env.DB.prepare("SELECT orcid, verified_at, verified_by FROM orcid_records WHERE verified_at IS NOT NULL ORDER BY verified_at DESC, orcid LIMIT ?1 OFFSET ?2")
        .bind(per, (pg - 1) * per)
        .all<{ orcid: string; verified_at: string; verified_by: string }>()
    ).results;
  }
  const pages = Math.max(1, Math.ceil(total / per));
  const targets = new Map<string, Target | null>();
  for (const t of [...open.map((r) => r.target), ...log.map((e) => e.target)]) if (!targets.has(t)) targets.set(t, t.startsWith("orcid/") ? null : await loadTarget(env, t));
  const people = await publicUsers(env, [...verified.map((v) => v.verified_by), ...open.map((r) => r.user_id), ...log.flatMap((e) => [e.user_id, e.by ?? ""]), ...links.map((l) => l.userId)].filter(Boolean));
  const name = (id: string | null) => (id ? html`<a href="/review/users/${id}">${people.get(id)?.displayName ?? id}</a>` : html`the site`);
  const orcidLink = (orcid: string) => html`<a href="https://orcid.org/${orcid}" rel="noopener">${orcid}</a>`;

  /** A maintainer action: an optional note and the buttons, one per action. */
  const actForm = (fields: Record<string, string>, buttons: [action: string, label: string][]) =>
    html`<form method="post" action="${REVIEW}/act" class="mod-act">
  ${Object.entries(fields).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}<input type="hidden" name="back" value="${back}">
  <input class="form-control form-control-sm mod-note" name="note" placeholder="Note (optional)" maxlength="500" aria-label="Note">
  ${buttons.map(([action, label]) => html`<button class="btn btn-sm btn-outline-dark" name="action" value="${action}">${label}</button>`)}
</form>`;
  /** An action behind a button, so a list doesn't show a note field on every row. */
  const behind = (label: string, fields: Record<string, string>, action: string) =>
    html`<details class="authors-undo"><summary class="settings-link">${label}</summary>${actForm(fields, [[action, label]])}</details>`;

  const requestRow = async (r: RequestRow): Promise<Html> => {
    const ev = (await env.DB.prepare("SELECT evidence FROM author_log WHERE target = ?1 AND user_id = ?2 AND event = 'requested' ORDER BY id DESC LIMIT 1").bind(r.target, r.user_id).first<{ evidence: string | null }>())
      ?.evidence;
    const h = (await env.DB.prepare("SELECT * FROM author_log WHERE user_id = ?1 AND target = ?2 AND event != 'requested' ORDER BY id DESC LIMIT 20").bind(r.user_id, r.target).all<LogFull>()).results;
    const tail = html`${r.note && html`<blockquote class="report-quote">${r.note}</blockquote>`}
  ${ev && html`<details><summary class="small">Evidence when they asked</summary><pre class="small authors-evidence">${JSON.stringify(JSON.parse(ev), null, 1)}</pre></details>`}
  ${h.length > 0 && html`<ul class="small authors-history">${h.map((x) => html`<li>${when(x.at)} ${x.event}${x.note && html`: ${x.note}`}</li>`)}</ul>`}
  <div class="mod-actions">${actForm({ id: String(r.id) }, [["approve", r.kind === "orcid" ? "Verify" : "Approve"], ["decline", "Decline"]])}</div>`;
    if (r.kind === "orcid") {
      const e = (ev ? JSON.parse(ev) : {}) as { orcid_name?: string; works?: number; papers?: { paper: string; title: string; added_by: string }[] };
      const orcid = r.target.slice("orcid/".length);
      return row(
        html`<span class="result-title">ORCID record ${orcidLink(orcid)}${e.orcid_name && html` · ${e.orcid_name}`}</span>
  <div>${name(r.user_id)} says it's theirs</div>
  ${await accountFacts(env, r, null)}
  <p class="small mb-0">${e.works ?? "?"} works on the record; ${e.papers?.length ?? 0} of our papers would link:</p>
  <ul class="small">${(e.papers ?? []).map((p) => html`<li><a href="/${p.paper}">${p.paper}</a> ${p.title} · added by ${p.added_by === "self" ? "them" : p.added_by}</li>`)}</ul>
  ${tail}`,
        "",
        when(r.created_at),
      );
    }
    const t = targets.get(r.target);
    return row(
      html`<a class="result-title tex" href="/${r.target}">${t?.title || r.target}</a>
  ${t && html`<div class="row-sub">${t.authors.join(", ")}</div>`}
  <div>${name(r.user_id)} says they're <strong>${t ? authorName(t, r.position) : "?"}</strong></div>
  ${await accountFacts(env, r, t)}
  ${orcidLine(ev)}
  ${tail}`,
      "",
      html`<a class="paperlink" href="${link({ target: r.target })}">${r.target}</a> · ${when(r.created_at)}`,
    );
  };

  const logRow = (e: LogFull, withTarget: boolean) =>
    row(
      html`${name(e.user_id)} <strong>${e.event.replace(/_/g, " ")}</strong>${e.via && html` (${e.via})`}${e.by && e.by !== e.user_id ? html` by ${name(e.by)}` : ""}${
        e.evidence && html`<details><summary class="small">Evidence</summary><pre class="small authors-evidence">${JSON.stringify(JSON.parse(e.evidence), null, 1)}</pre></details>`
      }`,
      e.note ?? "",
      html`${withTarget && html`${e.target.startsWith("orcid/") ? html`ORCID ${orcidLink(e.target.slice(6))}` : html`<a class="paperlink" href="${link({ target: e.target })}">${e.target}</a>`} · `}${e.at.slice(0, 16).replace("T", " ")}`,
    );

  const pagerFor = (o: { show?: ReviewView; target?: string }) =>
    pager({ prev: pg > 1 ? link({ ...o, page: pg - 1 }) : null, next: pg < pages ? link({ ...o, page: pg + 1 }) : null, at: { page: pg, pages } });

  let body: Html;
  if (lookup) {
    body = !lt
      ? html`<p class="mt-3">No paper ${q}.</p>`
      : html`<section class="acct-section">
  <h2 class="acct-h"><a class="tex" href="/${lt.id}">${lt.title || lt.id}</a> <span class="text-muted">· ${lt.id}</span></h2>
  ${links.length
    ? rows(links.map((l) => row(html`${name(l.userId)} as <strong>${authorName(lt, l.position)}</strong>`, "", html`${l.via} ·${behind("Remove", { target: lt.id, user: l.userId }, "remove")}`)))
    : html`<p class="text-muted">No linked authors.</p>`}
</section>
<section class="acct-section">
  <h2 class="acct-h">Log</h2>
  ${log.length ? rows(log.map((e) => logRow(e, false))) : html`<p class="text-muted">Nothing yet.</p>`}
  ${pagerFor({ target: lt.id })}
</section>`;
  } else if (view === "requests") {
    const items: Html[] = [];
    for (const r of open) items.push(await requestRow(r));
    body = html`${items.length ? rows(items) : html`<p class="mt-3 text-muted">${pg === 1 ? "No open requests." : "No more requests."}</p>`}${pagerFor({ show: "requests" })}`;
  } else if (view === "events") {
    body = html`${log.length ? rows(log.map((e) => logRow(e, true))) : html`<p class="mt-3 text-muted">${pg === 1 ? "Nothing yet." : "No more."}</p>`}${pagerFor({ show: "events" })}`;
  } else {
    const orcids = (await env.DB.prepare(`SELECT COUNT(*) AS n, COUNT(*) - COUNT(o.checked_at) AS unread ${ORCID_ACCOUNTS}`).first<{ n: number; unread: number }>()) ?? { n: 0, unread: 0 };
    body = html`<div class="find-head mt-3"><span class="text-muted small">${orcids.n} accounts with ORCID, ${orcids.unread} records never read</span><form method="post" action="${REVIEW}/act" class="mod-act"><input type="hidden" name="back" value="${back}"><button class="btn btn-sm btn-outline-dark" name="action" value="resync">Re-read ORCID records</button></form></div>
${verified.length
  ? rows(verified.map((v) => row(orcidLink(v.orcid), html`verified by ${name(v.verified_by)}`, html`${when(v.verified_at)} ·${behind("Unverify", { orcid: v.orcid }, "unverify")}`)))
  : html`<p class="mt-3 text-muted">${pg === 1 ? "None verified." : "No more."}</p>`}
${pagerFor({ show: "orcid" })}`;
  }

  return page(env, {
    title: "Authorship",
    width: "list",
    ...NO_STORE,
    body: html`<div class="authors-review">${reviewNav()}
${pageTitle(
  "Authorship",
  html`<form method="get" action="${REVIEW}" class="find-search"><input class="form-control form-control-sm" name="target" value="${q}" placeholder="2025/542" aria-label="Look up a paper"><button class="btn btn-sm btn-outline-dark">Look up</button></form>`,
)}
${done && html`<p class="upload-notice upload-notice-ok" role="status">Done: ${done}.</p>`}
${pills("Authorship", [
  { href: link({ show: "requests" }), label: "Requests", count: nOpen, current: !lookup && view === "requests" },
  { href: link({ show: "events" }), label: "Events", current: !lookup && view === "events" },
  { href: link({ show: "orcid" }), label: "Verified ORCID records", count: nVerified, current: !lookup && view === "orcid" },
])}
${body}</div>`,
  });
}

/** A request that came from an ORCID check: what the record says, in a line. */
function orcidLine(evidence: string | null | undefined): Html | null {
  const w = evidence ? (JSON.parse(evidence) as { orcid_work?: Record<string, unknown> }).orcid_work : undefined;
  if (!w) return null;
  const s = (k: string) => String(w[k] ?? "");
  return html`<p class="small">From an ORCID check: <a href="https://orcid.org/${s("orcid")}" rel="noopener">${s("orcid")}</a> (${s("orcid_name")}) lists "${s("title")}",
  added by ${w.added_by === "self" ? "them" : s("added_by")}${w.unvouched ? html` · <strong>no publisher or university vouches for this record</strong>` : ""}${w.taken_by ? html` · <strong>someone else is linked as this author</strong>` : ""}</p>`;
}

/** Everything a maintainer needs to check who's asking: the account, every sign-in and its email,
 *  the papers it's linked to and the requests it made, and who else is linked as that author. */
async function accountFacts(env: Env, r: RequestRow, t: Target | null | undefined): Promise<Html> {
  const [u, ids, papers, reqs, holder] = await env.DB.batch([
    env.DB.prepare("SELECT created_at, suspended_at, deleted_at FROM users WHERE id = ?1").bind(r.user_id),
    env.DB.prepare(
      `SELECT i.provider, i.provider_user_id, i.handle, i.url, i.name, i.created_at, e.email FROM identities i
         LEFT JOIN identity_emails e ON e.provider = i.provider AND e.provider_user_id = i.provider_user_id
        WHERE i.user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1) ORDER BY i.created_at`,
    ).bind(r.user_id),
    env.DB.prepare("SELECT count(*) AS n FROM paper_authors WHERE user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1) AND removed_at IS NULL").bind(r.user_id),
    env.DB.prepare("SELECT outcome, count(*) AS n FROM author_requests WHERE user_id = ?1 AND id != ?2 GROUP BY outcome").bind(r.user_id, r.id),
    env.DB.prepare(
      `SELECT COALESCE(u.merged_into, u.id) AS uid, a.via FROM paper_authors a JOIN users u ON u.id = a.user_id
        WHERE a.target = ?1 AND a.position = ?2 AND a.removed_at IS NULL AND u.deleted_at IS NULL AND COALESCE(u.merged_into, u.id) != ?3`,
    ).bind(r.target, r.position, r.user_id),
  ]);
  const acct = u.results[0] as { created_at: string; suspended_at: string | null; deleted_at: string | null } | undefined;
  const signIns = ids.results as { provider: string; provider_user_id: string; handle: string; url: string; name: string | null; created_at: string; email: string | null }[];
  const others = (reqs.results as { outcome: string | null; n: number }[]).map((x) => `${x.n} ${x.outcome ?? "open"}`).join(", ");
  const holders = holder.results as { uid: string; via: Via }[];
  const people = await publicUsers(env, holders.map((h) => h.uid));
  return html`<ul class="small authors-facts">
  <li>Account <a href="/review/users/${r.user_id}">${r.user_id}</a> · <a href="/u/${r.user_id}">profile</a> · created ${acct ? when(acct.created_at) : "?"}${acct?.suspended_at ? html` · <strong>suspended</strong>` : ""}${acct?.deleted_at ? html` · <strong>deleted</strong>` : ""}</li>
  ${signIns.map(
    (i) => html`<li>${i.provider}${i.url && html` <a href="${i.url}" rel="noopener">${i.provider === "orcid" ? i.provider_user_id : i.handle}</a>`}${i.name && html` · ${i.name}`}${i.email ? html` · <a href="mailto:${i.email}">${i.email}</a>` : " · no email"} · since ${when(i.created_at)}</li>`,
  )}
  <li>Linked to ${(papers.results[0] as { n: number } | undefined)?.n ?? 0} paper(s)${others && ` · other requests: ${others}`}</li>
  ${holders.map((h) => html`<li><strong>Already linked as ${t ? authorName(t, r.position) : "this author"}:</strong> <a href="/review/users/${h.uid}">${people.get(h.uid)?.displayName ?? h.uid}</a> (${h.via})</li>`)}
</ul>`;
}

interface LogFull {
  id: number;
  at: string;
  target: string;
  user_id: string;
  by: string | null;
  event: Event;
  via: Via | null;
  position: number | null;
  evidence: string | null;
  note: string | null;
}

/** Accounts that signed in with ORCID, never-read records first, then the longest unread. */
const ORCID_ACCOUNTS = `FROM identities i JOIN users u ON u.id = i.user_id LEFT JOIN orcid_records o ON o.orcid = i.provider_user_id
  WHERE i.provider = 'orcid' AND u.deleted_at IS NULL AND u.suspended_at IS NULL`;

/** Re-read the ORCID records of accounts that signed in with ORCID, as a sign-in would (for accounts
 *  from before authorship, and records that changed since). A few per call: each read is two
 *  requests to ORCID. Returns how many it read. */
async function resyncOrcids(env: Env, limit = 10): Promise<number> {
  const r = await env.DB.prepare(`SELECT i.provider_user_id AS orcid, COALESCE(u.merged_into, u.id) AS uid ${ORCID_ACCOUNTS} ORDER BY o.checked_at IS NOT NULL, o.checked_at LIMIT ?1`)
    .bind(limit)
    .all<{ orcid: string; uid: string }>();
  for (const x of r.results) {
    await syncManuscriptsFor(env, x.uid, x.orcid);
    await syncOrcid(env, x.uid, x.orcid);
  }
  return r.results.length;
}

async function reviewAct(env: Env, req: Request, a: Actor): Promise<Response> {
  const form = await req.formData().catch(() => new FormData());
  const field = (k: string) => String(form.get(k) ?? "").trim();
  const note = field("note").slice(0, 500);
  const backRaw = field("back");
  const back = /^\/review\/authors(\?[\w/=&%.-]*)?$/.test(backRaw) ? backRaw : "/review/authors";
  let result = "nothing changed";
  const id = Number(field("id"));
  if (field("action") === "approve" && id) result = (await decide(env, a.user.id, id, "approved", note)) ? "approved" : result;
  if (field("action") === "decline" && id) result = (await decide(env, a.user.id, id, "declined", note)) ? "declined" : result;
  if (field("action") === "unverify" && /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(field("orcid"))) result = (await unverify(env, a.user.id, field("orcid"), note)) ? "unverified" : result;
  if (field("action") === "resync") result = `read ${await resyncOrcids(env)} ORCID records`;
  if (field("action") === "remove") {
    const t = normTarget(field("target"));
    const uid = field("user");
    if (t && /^[a-z0-9-]{4,40}$/.test(uid)) {
      // The link may sit on an account since merged into this one.
      const ids = (await env.DB.prepare("SELECT id FROM users WHERE id = ?1 OR merged_into = ?1").bind(uid).all<{ id: string }>()).results.map((x) => x.id);
      let any = false;
      for (const x of ids) any = (await unlink(env, t, x, a.user.id, "removed", note)) || any;
      if (any) result = "removed";
    }
  }
  return redirect303(`${back}${back.includes("?") ? "&" : "?"}done=${encodeURIComponent(result)}`);
}

/** A paper id as we store it (2025/0542 -> 2025/542), or null. */
function normTarget(s: string): string | null {
  const m = EPRINT.exec(s);
  if (m) return canonicalId(Number(m[1]), Number(m[2]));
  return MANUSCRIPT.test(s) ? s : null;
}

// ---------------------------------------------------------------------------------------------
// routes

export async function handleAuthors(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const isPost = req.method === "POST";
  if (!isPost && req.method !== "GET" && req.method !== "HEAD") return messagePage(env, 405, "Method not allowed", html`<p>Use the page.</p>`, NO_STORE);

  if (path.startsWith("/review/authors")) {
    const a = await requireUser(env, req, { role: "maintainer" });
    if (isAuthFailure(a)) {
      if (a.code === "signin" && !isPost) return redirect303(`/account?next=${encodeURIComponent(path)}`);
      return messagePage(env, 403, "Maintainers only", html`<p>This page is for maintainers.</p>`, NO_STORE);
    }
    if (path === "/review/authors/act") return isPost ? reviewAct(env, req, a) : redirect303("/review/authors");
    if (isPost) return messagePage(env, 405, "Method not allowed", html`<p>Use the buttons on the page.</p>`, NO_STORE);
    return reviewPage(env, url);
  }

  if (path === VERIFY || path === FIND) {
    const a = await requireUser(env, req);
    if (isAuthFailure(a)) {
      if (a.code === "signin") return redirect303(`/account?next=${encodeURIComponent(path)}`);
      return messagePage(env, 403, "Rejected", html`<p>Cross-site requests aren't accepted.</p>`, NO_STORE);
    }
    if (a.user.suspended) return messagePage(env, 403, "Account suspended", html`<p>Your account is suspended.</p>`, NO_STORE);
    if (a.user.botBio !== null) return messagePage(env, 403, "Bots can't be authors", html`<p>Bot accounts can't claim authorship.</p>`, NO_STORE);
    if (path === FIND) {
      if (isPost) return findPost(env, req, url, a);
      return findPage(env, a, url, FIND_NOTICES[url.searchParams.get("n") ?? ""] ?? {});
    }
    if (isPost) return verifyPost(env, req, url, a);
    return verifyPage(env, a, VERIFY_NOTICES[url.searchParams.get("n") ?? ""] ?? {});
  }

  const m = PATH_RE.exec(path)!;
  const target = normTarget(m[1]);
  if (!target) return messagePage(env, 404, "No such paper", html`<p>There's no such paper.</p>`);
  const want = `/${target}/authors${m[2] ?? ""}`;
  if (path !== want && !isPost) return redirect303(want + url.search);
  const t = await loadTarget(env, target);
  if (!t) return messagePage(env, 404, "No such paper", html`<p>There's no paper ${target}.</p>`);

  if (!m[2] || m[2] !== "/claim") {
    if (isPost) return messagePage(env, 405, "Method not allowed", html`<p>Use the page.</p>`, NO_STORE);
    return m[2] ? authorPage(env, t, Number(m[2].slice(1)) - 1) : new Response(null, { status: 301, headers: { location: `/${t.id}` } });
  }
  const a = await requireUser(env, req);
  if (isAuthFailure(a)) {
    if (a.code === "signin") return redirect303(`/account?next=${encodeURIComponent(claimHref(target, asOf(url, t)))}`);
    return messagePage(env, 403, "Rejected", html`<p>Cross-site requests aren't accepted.</p>`, NO_STORE);
  }
  if (a.user.suspended) return messagePage(env, 403, "Account suspended", html`<p>Your account is suspended.</p>`, NO_STORE);
  if (a.user.botBio !== null) return messagePage(env, 403, "Bots can't be authors", html`<p>Bot accounts can't claim authorship.</p>`, NO_STORE);
  if (isPost) return claimPost(env, req, url, a, t);
  return claimPage(env, a, t, NOTICES[url.searchParams.get("n") ?? ""] ?? {}, asOf(url, t));
}

/** The author the claim came from (?as=, from their author page), if it is one of the paper's. */
function asOf(url: URL, t: Target): number | null {
  const s = url.searchParams.get("as");
  const n = s !== null && /^\d{1,3}$/.test(s) ? Number(s) : -1;
  return n >= 0 && n < t.authors.length ? n : null;
}
