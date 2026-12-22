// Original manuscripts: results shared faster than papers, including AI-generated ones.
// Ids are the UTC date of first publication plus that day's number: /2026-11-15/3 (the page),
// /2026-11-15/3.pdf (the latest version's file, in R2 under manuscripts/), /2026-11-15/3/v1.pdf (one
// version's). PDFs pass the same safety checks as
// mirror uploads (verify.ts inspectPdf); one with scripts is refused, never queued for review.
// Tables: the "original manuscripts" section of db/schema.sql. Uploaders are accounts (auth.ts),
// always shown as "uploaded by", separately from the free-text authors. The uploader may give each
// author an ORCID iD (shown) and an email (never shown or served), so that people who sign in with
// them can be recognized as authors later; neither is verified when posted.
import { EVENT_COLS } from "./events";
import { decodeRowid, manuscriptMarkdown, manuscriptTextPage, MS_MAX_ROWID, parseTextQuery, textDoc, textJson, type TextOf } from "./fulltext";
import { queueText } from "./textjob";
import { commentStats, type Env } from "./db";
import { commentInfo, commentsJson, countJson, setCommentHeaders } from "./commentinfo";
import { html, raw, safeUrl, type Html } from "./html";
import { listCounts } from "./counts";
import { paperCounts, pageTitle, pager, type PaperCounts } from "./ui";
import { citeControl, messagePage, page, versionsLine } from "./layout";
import { avatar, botSiteLink, chevron, identityChip, websiteChip } from "./account";
import { likeCut } from "./people";
import { currentUser, isAuthFailure, managesBot, publicUsers, redirect303, requireUser, type User } from "./auth";
import { recordBody } from "./record";
import { siteOrigin } from "./seo";
import { inspectPdf } from "./verify";
import { removeManuscript, REPORT_LOGIN, reportHref } from "./moderation";
import { botCommentFeed, loadThread } from "./comments";
import { loadScans, scannedCard } from "./scans";
import { venuesCard } from "./venues";
import { paperReads, readsJson } from "./reads";
import { orcidLink, parseEmail, parseOrcid } from "./orcid";
import { authorHref, authorSearchHref, claimLink, linkedPositions, movePositions, papersOfPage, syncManuscript } from "./authors";

export const MS_RE = /^\/(\d{4}-\d{2}-\d{2})\/(\d{1,4})(\.pdf|\.md|\/text|\/v\d{1,6}\.pdf)?\/?$/;
const AVATAR_RE = /^\/u\/([a-z2-7]{12}|bot-[a-z0-9][a-z0-9-]{0,39})\/avatar\.jpg$/;
const PROFILE_RE = /^\/u\/([a-z2-7]{12}|bot-[a-z0-9][a-z0-9-]{0,39})\/?$/;

export const isManuscriptPath = (path: string): boolean =>
  MS_RE.test(path) || AVATAR_RE.test(path) || PROFILE_RE.test(path) || ["/manuscripts", "/submit", "/terms", "/manuscripts/remove", "/manuscripts/withdraw"].includes(path);

export const MAX_PDF = 30 * 1024 * 1024; // bytes; Workers accept request bodies up to 100 MB
const MAX_PER_DAY = 20; // new manuscripts per account per 24 hours, and as many new versions
// Site-wide, per 24 hours: accounts are free and R2 is on a personal bill.
const SITE_PER_DAY = 300;
const SITE_BYTES_PER_DAY = 2 * 1024 ** 3;
const LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";
const NO_STORE = { cache: "no-store", noindex: true } as const;

interface Manuscript {
  id: string;
  day: string;
  num: number;
  uploader_id: string;
  created_at: string;
  withdrawn_at: string | null;
  withdrawn_reason: string | null;
  removed_at: string | null;
}
interface Version {
  manuscript_id: string;
  v: number;
  title: string;
  authors: string; // JSON array
  author_orcids: string | null; // JSON array parallel to authors (ORCID iD or null), or NULL
  abstract: string;
  format: "md" | "pdf";
  file_key: string | null;
  sha256: string;
  size: number;
  created_at: string;
}

const authorsOf = (v: Pick<Version, "authors">): string[] => {
  try {
    const a = JSON.parse(v.authors);
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};
/** The authors' ORCID iDs, parallel to authorsOf(v) (empty when none were given). */
const orcidsOf = (v: Pick<Version, "authors" | "author_orcids">): (string | null)[] => {
  try {
    const a = v.author_orcids ? JSON.parse(v.author_orcids) : [];
    return Array.isArray(a) && a.length === authorsOf(v).length ? a.map((x) => (typeof x === "string" && parseOrcid(x) === x ? x : null)) : [];
  } catch {
    return [];
  }
};

/** An author as the uploader gives them: a name as it should be cited, and optionally an ORCID iD
 *  and an email (people only; a model has neither). */
export interface AuthorIn {
  name: string;
  orcid?: string;
  email?: string;
}

/** What the ORCID field accepts before the server's check digit test: an iD, optionally as an
 *  orcid.org link (an HTML pattern, so it works without JavaScript). */
const ORCID_PATTERN = String.raw`\s*(https?://)?(www\.)?(orcid\.org/)?\d{4}-?\d{4}-?\d{4}-?\d{3}[\dXx]/?\s*`;

/** The browser's email check, matched to the server's (orcid.ts parseEmail): a dot after the @. */
const EMAIL_PATTERN = String.raw`[A-Za-z0-9._%+'\-]+@[A-Za-z0-9\-]+(\.[A-Za-z0-9\-]+)+`;

const dateLong = (iso: string) =>
  new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

// ---------------------------------------------------------------------------------------------
// data

async function getManuscript(env: Env, id: string): Promise<{ m: Manuscript; versions: Version[] } | null> {
  const [m, vs] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM manuscripts WHERE id = ?1").bind(id),
    env.DB.prepare("SELECT * FROM manuscript_versions WHERE manuscript_id = ?1 ORDER BY v DESC").bind(id),
  ]);
  const row = (m.results as unknown as Manuscript[])[0];
  return row ? { m: row, versions: vs.results as unknown as Version[] } : null;
}

/** Create a manuscript with its first version; returns its id. The day's number is taken inside
 *  the same transaction, so two uploads in the same second never collide. */
const sha256Hex = async (buf: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function createManuscript(
  env: Env,
  uploaderId: string,
  f: {
    title: string;
    authors: string[];
    orcids: (string | null)[] | null;
    emails: { position: number; email: string }[];
    abstract: string;
    pdf: ArrayBuffer;
    sha: string;
    viaToken?: string;
    since: string;
  },
): Promise<string | null> {
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const sha = f.sha;
  // The file goes in first, under a random key, so a row never points at a missing file.
  const key = `manuscripts/${crypto.randomUUID()}.pdf`;
  await env.PDFS.put(key, f.pdf, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: sha, uploader: uploaderId } });
  // One transaction. The version attaches to exactly the row just inserted (last_insert_rowid,
  // which also guards against two posts from one account in the same millisecond); nothing is
  // inserted if the daily limit or a duplicate stops the first statement.
  const [ins] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO manuscripts (id, day, num, uploader_id, created_at)
       SELECT ?1 || '/' || n, ?1, n, ?2, ?3 FROM (SELECT COALESCE(MAX(num), 0) + 1 AS n FROM manuscripts WHERE day = ?1)
        WHERE (SELECT count(*) FROM manuscripts WHERE uploader_id = ?2 AND created_at > ?4) < ?5
          AND NOT EXISTS (SELECT 1 FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id
                           WHERE m.uploader_id = ?2 AND v.sha256 = ?6 AND m.created_at > ?4 AND m.removed_at IS NULL)
       RETURNING id`,
    ).bind(day, uploaderId, now, f.since, MAX_PER_DAY, sha),
    env.DB.prepare(
      `INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at, author_orcids)
       SELECT id, 1, ?3, ?4, ?5, 'pdf', ?6, ?7, ?8, ?2, ?9 FROM manuscripts
        WHERE rowid = last_insert_rowid() AND uploader_id = ?1 AND created_at = ?2`,
    ).bind(uploaderId, now, f.title, JSON.stringify(f.authors), f.abstract, key, sha, f.pdf.byteLength, f.orcids ? JSON.stringify(f.orcids) : null),
    env.DB.prepare(`${EVENT_COLS} SELECT created_at, 'manuscript.new', manuscript_id, NULL, json_object('version', v) FROM manuscript_versions WHERE file_key = ?1`).bind(key),
    // Emails attach to the version just inserted (found by its file).
    ...f.emails.map((e) =>
      env.DB.prepare(
        `INSERT INTO manuscript_author_emails (manuscript_id, v, position, email)
         SELECT manuscript_id, v, ?2, ?3 FROM manuscript_versions WHERE file_key = ?1`,
      ).bind(key, e.position, e.email),
    ),
    ...(f.viaToken
      ? [env.DB.prepare(`INSERT INTO manuscript_tokens (manuscript_id, token_id) SELECT manuscript_id, ?2 FROM manuscript_versions WHERE file_key = ?1`).bind(key, f.viaToken)]
      : []),
  ]).catch(async (e) => {
    await env.PDFS.delete(key).catch(() => {});
    throw e;
  });
  const id = (ins.results as { id: string }[])[0]?.id ?? null;
  // Nothing inserted (the daily limit or a duplicate, from a parallel post): drop the file.
  if (!id) await env.PDFS.delete(key).catch(() => {});
  return id;
}

// ---------------------------------------------------------------------------------------------
// small pieces

const person = (u: Pick<User, "id" | "displayName" | "avatar">, cls = "ms-person") =>
  html`<a class="${cls}" href="/u/${u.id}">${avatar(u, "avatar-xs")}${u.displayName}</a>`;

/** BibTeX with one braced entry per author, so free-text names are never reparsed. */
function bibtex(m: Manuscript, v: Version, origin: string): string {
  const esc = (s: string) => s.replace(/[{}\\]/g, "");
  return `@misc{oc-${m.id.replace("/", "-")},
  author       = {${authorsOf(v).map((a) => `{${esc(a)}}`).join(" and ")}},
  title        = {${esc(v.title)}},
  year         = {${m.day.slice(0, 4)}},
  howpublished = {Open Cryptology ${m.id}},
  url          = {${origin}/${m.id}},
  note         = {Version ${v.v}}
}`;
}

/** A manuscript as JSON for the API (null if there's no such manuscript; `removed` if a maintainer
 *  removed it). The uploader is shown by name and profile link, as on the page. */
export async function manuscriptJson(env: Env, origin: string, id: string): Promise<Record<string, unknown> | null> {
  const got = await getManuscript(env, id);
  if (!got) return null;
  const { m, versions } = got;
  if (m.removed_at) return { id: m.id, removed: true };
  const v = versions[0];
  const [people, comments, reads, doc] = await Promise.all([publicUsers(env, [m.uploader_id]), commentInfo(env, m.id), paperReads(env, m.id), textDoc(env, m.id)]);
  const up = people.get(m.uploader_id);
  return {
    id: m.id,
    url: `${origin}/${m.id}`,
    pdf_url: `${origin}/${m.id}.pdf`,
    title: v.title,
    authors: authorsOf(v),
    orcids: orcidsOf(v).some(Boolean) ? orcidsOf(v) : null,
    abstract: v.abstract,
    license: "CC-BY-4.0",
    uploaded_by: up && !up.deleted ? { name: up.displayName, profile_url: `${origin}/u/${up.id}` } : null,
    created_at: m.created_at,
    version: v.v,
    versions: versions.map((x) => ({ v: x.v, created_at: x.created_at, pdf_url: `${origin}/${m.id}/v${x.v}.pdf`, size: x.size, sha256: x.sha256 })),
    withdrawn: m.withdrawn_at ? { at: m.withdrawn_at, reason: m.withdrawn_reason } : null,
    comments: commentsJson(origin, m.id, comments),
    cite_as: `Open Cryptology ${m.id}`,
    bibtex: bibtex(m, v, origin),
    reads: readsJson(reads),
    text: textJson(origin, { id: m.id, pdf_sha256: v.sha256 }, doc),
  };
}

/** Rows of a manuscripts list as JSON. */
async function listJson(env: Env, origin: string, rows: Row[]): Promise<Record<string, unknown>[]> {
  const [people, comments] = await Promise.all([
    publicUsers(env, [...new Set(rows.map((x) => x.uploader_id))]),
    commentStats(env, rows.map((x) => x.id)),
  ]);
  return rows.map((x) => {
    const up = people.get(x.uploader_id);
    return {
      id: x.id,
      url: `${origin}/${x.id}`,
      api_url: `${origin}/api/manuscripts/${x.id}`,
      pdf_url: `${origin}/${x.id}.pdf`,
      title: x.title,
      authors: authorsOf(x),
      uploaded_by: up && !up.deleted ? { name: up.displayName, profile_url: `${origin}/u/${up.id}` } : null,
      withdrawn: !!x.withdrawn_at,
      comments: countJson(origin, x.id, comments?.(x.id)),
    };
  });
}

/** The newest manuscripts as JSON (for GET /api/manuscripts). */
export async function latestManuscriptsJson(env: Env, origin: string, limit: number): Promise<Record<string, unknown>[]> {
  const r = await env.DB.prepare(`${LIST_SQL} ORDER BY m.created_at DESC LIMIT ?1`).bind(limit).all<Row>();
  return listJson(env, origin, r.results);
}

/** "manuscript_matches" of /api/search: as on the search page, the newest manuscripts with every term. */
export async function manuscriptMatchesJson(env: Env, origin: string, q: string, limit: number): Promise<Record<string, unknown>[]> {
  return listJson(env, origin, await matchingManuscripts(env, q, limit));
}

function goneResponse(env: Env, m: Manuscript): Response {
  return messagePage(env, 410, `Original manuscript ${m.id}`, html`<p>This original manuscript was removed by the maintainers.</p>`, {
    cache: "public, max-age=300",
  });
}

const withdrawnNotice = (m: Manuscript) =>
  m.withdrawn_at &&
  html`<div class="alert alert-warning withdrawn-notice" role="note"><strong>Withdrawn</strong> by the uploader on ${dateLong(m.withdrawn_at)}${m.withdrawn_reason ? html`: ${m.withdrawn_reason}` : "."}
  Earlier versions stay readable.</div>`;

// ---------------------------------------------------------------------------------------------
// the manuscript page: title, authors, uploader, abstract, metadata, BibTeX (never the full text)

async function manuscriptPage(env: Env, url: URL, id: string): Promise<Response> {
  const got = await getManuscript(env, id);
  if (!got) return messagePage(env, 404, "No such original manuscript", html`<p>There's no original manuscript ${id}.</p>`);
  const { m, versions } = got;
  if (m.removed_at) return goneResponse(env, m);
  const v = versions[0];
  const up = (await publicUsers(env, [m.uploader_id])).get(m.uploader_id);
  const origin = siteOrigin(env, url);
  const authors = authorsOf(v);
  const orcids = orcidsOf(v);
  const fileHref = `/${m.id}.pdf`;
  const [thread, linked, reads, doc] = await Promise.all([loadThread(env, m.id), linkedPositions(env, m.id), paperReads(env, m.id), textDoc(env, m.id)]);
  const scans = await loadScans(env, thread, !m.withdrawn_at);
  const head = html`<meta name="citation_title" content="${v.title}">
${authors.map((a) => html`<meta name="citation_author" content="${a}">`)}
<meta name="citation_publication_date" content="${m.day.replace(/-/g, "/")}">
<meta name="citation_online_date" content="${v.created_at.slice(0, 10).replace(/-/g, "/")}">
<meta name="citation_publisher" content="Open Cryptology">
<meta name="citation_abstract_html_url" content="${origin}/${m.id}">
<meta name="citation_pdf_url" content="${origin}${fileHref}">`;
  const body = recordBody({
    id: m.id,
    url,
    head: html`
    <h4>Original manuscript ${m.id}</h4>
    ${withdrawnNotice(m)}
    <h3 class="paper-title tex"><a href="${fileHref}">${v.title}</a></h3>
    <div class="ms-authors">${authors.map((a, i) => html`${i ? ", " : ""}${linked.has(i) ? html`<a href="${authorHref(m.id, i, linked)}">${a}</a>` : html`<a href="${authorHref(m.id, i, linked)}" rel="nofollow">${a}</a>`}${orcids[i] && orcidLink(orcids[i]!)}`)}${!up || up.deleted ? html` · ${claimLink(m.id)}` : html`<span data-not-uploader="${up.id}"> · ${claimLink(m.id)}</span>`}</div>
    ${up && !up.deleted ? html`<div class="ms-uploader">Uploaded by ${person(up)}</div>` : html`<div class="ms-uploader">Uploaded by a deleted account</div>`}`,
    abstract: v.abstract,
    pdfHref: fileHref,
    versions: versionsLine(versions.map((x) => html`<a href="/${m.id}/v${x.v}.pdf" rel="nofollow">v${x.v} <time class="text-muted" datetime="${x.created_at}">${x.created_at.slice(0, 10)}</time></a>`)),
    reads,
    links: citeControl(bibtex(m, v, origin), html`${doc && html`<a href="/${m.id}/text" title="Machine-generated text of the PDF, for search. The PDF is the source of truth.">Text</a>`}<a href="${LICENSE_URL}" rel="license noopener">CC BY</a><a href="${reportHref("manuscript", m.id)}" rel="nofollow" data-login="${REPORT_LOGIN}">Report</a>`),
    more: up && !up.deleted && !m.withdrawn_at && html`<div class="meta-links" data-uploader="${up.id}" hidden><a href="/submit?of=${m.id}" rel="nofollow">New version</a><a href="/manuscripts/withdraw?id=${m.id}" rel="nofollow">Withdraw</a></div>`,
    scans,
    thread,
  });
  return page(env, {
    title: `${m.id}: ${v.title}`,
    description: v.abstract.replace(/\s+/g, " ").slice(0, 200),
    body,
    head,
    katex: true,
    canonical: `${origin}/${m.id}`,
    ogType: "article",
    // As on a paper's page: not cached while a scan runs, or when it says why one didn't start.
    cache: url.searchParams.has("comment") || url.searchParams.has("scan") || scans.bots.some((b) => b.run) ? "no-store" : "public, max-age=120",
    headers: { link: `<${LICENSE_URL}>; rel="license"` },
  });
}

// ---------------------------------------------------------------------------------------------
// /<id>.md and /<id>/text: the latest version's text (fulltext.ts)

async function manuscriptText(env: Env, url: URL, id: string, md: boolean): Promise<Response> {
  const got = await getManuscript(env, id);
  if (!got) return messagePage(env, 404, "No such original manuscript", html`<p>There's no original manuscript ${id}.</p>`);
  const { m, versions } = got;
  if (m.removed_at) return goneResponse(env, m);
  return (md ? manuscriptMarkdown : manuscriptTextPage)(env, url, textOf(env, url, m, versions[0]));
}

function textOf(env: Env, url: URL, m: Manuscript, v: Version): TextOf {
  const authors = authorsOf(v);
  return {
    id: m.id,
    title: v.title,
    authors,
    sha: v.sha256,
    license: {
      code: "CC BY",
      url: LICENSE_URL,
      label: "CC BY 4.0",
      attribution: `“${v.title}” by ${authors.join(", ")}, Open Cryptology ${m.id}, ${siteOrigin(env, url)}/${m.id}. Licensed under CC BY 4.0 (${LICENSE_URL}).`,
    },
    withdrawn: m.withdrawn_at?.slice(0, 10) ?? false,
  };
}

// ---------------------------------------------------------------------------------------------
// /<id>.pdf: the latest version's file; /<id>/v<n>.pdf: version n's

async function manuscriptFile(env: Env, req: Request, id: string, want: number | null): Promise<Response> {
  const got = await getManuscript(env, id);
  if (!got) return messagePage(env, 404, "No such original manuscript", html`<p>There's no original manuscript ${id}.</p>`);
  const { m, versions } = got;
  if (m.removed_at) return goneResponse(env, m);
  const v = want === null ? versions[0] : versions.find((x) => x.v === want);
  if (!v) return messagePage(env, 404, "No such version", html`<p>Original manuscript <a href="/${m.id}">${m.id}</a> has no version ${want}.</p>`);
  const etag = `"${v.sha256}"`;
  const headers = new Headers({
    "content-type": "application/pdf",
    "content-disposition": `inline; filename="open-cryptology-${m.id.replace("/", "-")}-v${v.v}.pdf"`,
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
    link: `<${LICENSE_URL}>; rel="license"`,
    etag,
  });
  if (m.withdrawn_at) headers.set("x-withdrawn", "1");
  setCommentHeaders(headers, new URL(req.url).origin, m.id, (await commentStats(env, [m.id]))?.(m.id));
  const inm = req.headers.get("if-none-match");
  if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) return new Response(null, { status: 304, headers });
  const obj = v.file_key ? await (req.method === "HEAD" ? env.PDFS.head(v.file_key) : env.PDFS.get(v.file_key)) : null;
  if (!obj) return messagePage(env, 404, "File missing", html`<p>The file for original manuscript ${id} is missing. Please <a href="/contact?topic=manuscript">tell us</a>.</p>`);
  headers.set("content-length", String(obj.size));
  return new Response("body" in obj ? (obj as R2ObjectBody).body : null, { headers });
}

// ---------------------------------------------------------------------------------------------
// lists

interface Row {
  id: string;
  uploader_id: string;
  withdrawn_at: string | null;
  title: string;
  authors: string;
}

const LIST_SQL = `SELECT m.id, m.uploader_id, m.withdrawn_at, v.title, v.authors FROM manuscripts m
  JOIN manuscript_versions v ON v.manuscript_id = m.id AND v.v = (SELECT MAX(v) FROM manuscript_versions WHERE manuscript_id = m.id)
  WHERE m.removed_at IS NULL`;

async function rowsHtml(env: Env, rows: Row[]): Promise<Html> {
  const [people, counts] = await Promise.all([publicUsers(env, [...new Set(rows.map((r) => r.uploader_id))]), listCounts(env, rows.map((r) => r.id))]);
  return html`<ol class="ms-list">${rows.map((r) => {
    const up = people.get(r.uploader_id);
    return html`<li class="ms-row cm-wrap"><div class="ms-row-main">
    <a class="ms-row-title tex" href="/${r.id}">${r.title}</a>${r.withdrawn_at ? html` <span class="ms-flag">withdrawn</span>` : ""}
    <div class="ms-row-authors">${authorsOf(r).join(", ")}</div>
    ${up && !up.deleted && person(up, "ms-row-person")}
  </div>${paperCounts(r.id, counts(r.id))}</li>`;
  })}</ol>`;
}

const LIST_PAGE = 100;

async function listPage(env: Env, url: URL): Promise<Response> {
  const n = Math.min(Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)), 1000);
  const r = await env.DB.prepare(`${LIST_SQL} ORDER BY m.created_at DESC, m.id DESC LIMIT ?1 OFFSET ?2`)
    .bind(LIST_PAGE + 1, (n - 1) * LIST_PAGE)
    .all<Row>();
  const more = r.results.length > LIST_PAGE;
  const byDay = new Map<string, Row[]>();
  for (const x of r.results.slice(0, LIST_PAGE)) byDay.set(x.id.slice(0, 10), [...(byDay.get(x.id.slice(0, 10)) ?? []), x]);
  const groups: Html[] = [];
  for (const [d, rows] of byDay) groups.push(html`<h5 class="ms-day">${dateLong(d)}</h5>${await rowsHtml(env, rows)}`);
  return page(env, {
    title: "Original manuscripts",
    description: "Original manuscripts posted on Open Cryptology, newest first.",
    katex: true,
    cache: "public, max-age=120",
    width: "list",
    body: html`${pageTitle("Original manuscripts", html`<a class="btn hm-primary" href="/submit">Submit a manuscript</a>`)}
${groups.length ? groups : html`<p class="text-muted mt-3">${n === 1 ? "None yet." : "No more manuscripts."}</p>`}
${pager({ prev: n > 1 ? `/manuscripts${n > 2 ? `?page=${n - 1}` : ""}` : null, next: more ? `/manuscripts?page=${n + 1}` : null, label: "Manuscripts pages" })}`,
  });
}

/** The newest manuscripts as list rows (homepage). */
export async function latestManuscripts(env: Env, limit: number): Promise<{ rows: Html | null; count: number }> {
  const r = await env.DB.prepare(`${LIST_SQL} ORDER BY m.created_at DESC LIMIT ?1`).bind(limit).all<Row>();
  return { rows: r.results.length ? await rowsHtml(env, r.results) : null, count: r.results.length };
}

/** Manuscripts matching every term of `q` (search page), read like the ePrint search: a word or
 *  "a phrase", optionally limited to one field by `title:`, `author:` or `abstract:`. There are few
 *  enough manuscripts that a scan is fine; ePrint papers use the full-text index instead. */
/** The newest manuscripts whose text (with title, authors and abstract) has every word of the query. */
async function inText(env: Env, q: string, limit: number): Promise<string[]> {
  const tq = parseTextQuery(q, true);
  if (!env.TEXT || tq.error || !tq.fts) return [];
  try {
    const r = await env.TEXT.prepare(`SELECT rowid AS r FROM paper_fts WHERE paper_fts MATCH ?1 AND rowid <= ${MS_MAX_ROWID} ORDER BY rowid LIMIT ${Math.floor(limit)}`)
      .bind(tq.fts)
      .all<{ r: number }>();
    return r.results.map((x) => decodeRowid(Number(x.r)).id);
  } catch (e) {
    console.warn("manuscript text search failed", String(e));
    return []; // the text is optional: the rest still matches
  }
}

const LIKE_BYTES = 48; // D1 refuses LIKE patterns over 50 bytes; two are the %

/** LIKE patterns that together find `words` in a row, with any one character between them. A long
 *  phrase is cut into patterns that each start with the last word of the one before. */
export function phraseLikes(words: string[]): string[] {
  const fits = (ws: string[]) => new TextEncoder().encode(ws.join("_")).length <= LIKE_BYTES;
  const runs: string[][] = [];
  let run: string[] = [];
  for (const w of words) {
    const cut = likeCut(w, LIKE_BYTES);
    if (!fits([...run, cut])) {
      runs.push(run);
      run = run.slice(-1);
      if (!fits([...run, cut])) run = [];
    }
    run.push(cut);
    if (cut !== w) {
      runs.push(run); // only the start of a very long word: nothing comes right after it
      run = [];
    }
  }
  if (run.length) runs.push(run);
  return runs.map((ws) => `%${ws.join("_")}%`);
}

async function matchingManuscripts(env: Env, q: string, limit: number): Promise<Row[]> {
  const cols: Record<string, string> = { title: "v.title", author: "v.authors", authors: "v.authors", abstract: "v.abstract" };
  let terms: { col: string; likes: string[] }[] = [];
  const re = /(?:(title|authors?|abstract):)?(?:"([^"]*)"|(\S+))/gi;
  for (let m: RegExpExecArray | null; (m = re.exec(q.toLowerCase())) && terms.length < 8; ) {
    const col = m[1] ? cols[m[1]]! : "v.title || ' ' || v.authors || ' ' || v.abstract";
    const words = (m[2] ?? m[3] ?? "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    // A phrase stays together (any one separator between its words); loose words each must appear.
    if (m[2] !== undefined) {
      if (words.length) terms.push({ col, likes: phraseLikes(words) });
    } else for (const w of words) if (w.length > 1) terms.push({ col, likes: phraseLikes([w]) });
  }
  terms = terms.slice(0, 8);
  if (!terms.length) return [];
  const likes = terms.flatMap((t) => t.likes.map((like) => ({ col: t.col, like }))).slice(0, 24);
  const where = likes.map((t, i) => `lower(${t.col}) LIKE ?${i + 1}`).join(" AND ");
  const byText = `?${likes.length + 1}`;
  const r = await env.DB.prepare(
    `${LIST_SQL} AND ((${where}) OR m.id IN (SELECT value FROM json_each(${byText}))) ORDER BY (${where}) DESC, m.created_at DESC LIMIT ${Math.floor(limit)}`,
  )
    .bind(...likes.map((t) => t.like), JSON.stringify(await inText(env, q, limit)))
    .all<Row>();
  return r.results;
}

/** The same as list rows (search page). */
export async function searchManuscripts(env: Env, q: string, limit: number): Promise<{ rows: Html | null; count: number }> {
  const found = await matchingManuscripts(env, q, limit);
  return { rows: found.length ? await rowsHtml(env, found) : null, count: found.length };
}

/** A plain-text bio may contain **bold** and named HTTP(S) links; each line is a paragraph. Escape all operator-supplied text. */
function botBio(bio: string) {
  const paras = bio.split(/\s*\n\s*/).filter(Boolean).map(bioLinks);
  return { plain: paras.map((p) => p.plain).join(" "), linked: paras.map((p) => html`<p class="bot-bio">${p.linked}</p>`) };
}

function bioLinks(bio: string) {
  let offset = 0;
  const parts: Html[] = [];
  const plain = bio.replace(/\*\*([^\s*](?:[^\n*]*[^\s*])?)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s()<>]+)\)/gi, (match, bold: string | undefined, label: string | undefined, target: string | undefined, index: number) => {
    if (bold !== undefined) {
      parts.push(html`${bio.slice(offset, index)}<strong>${bold}</strong>`);
      offset = index + match.length;
      return bold;
    }
    const href = safeUrl(target);
    if (!href) return match;
    parts.push(html`${bio.slice(offset, index)}<a href="${href}" rel="ugc noopener">${label}</a>`);
    offset = index + match.length;
    return label!;
  });
  return { plain, linked: html`${parts}${bio.slice(offset)}` };
}

const reportUser = (id: string) =>
  html`<a class="report-link profile-report" href="${reportHref("user", id)}" rel="nofollow" data-login="${REPORT_LOGIN}">Report</a>`;

/** A person's public profile: their log-in methods and the manuscripts they uploaded. */
/** A profile's papers, as rows: title, then id and authors. */
const paperList = (ps: { id: string; title: string; authors: string[]; withdrawn?: boolean }[], counts: (id: string) => PaperCounts): Html =>
  html`<ol class="profile-papers">${ps.map(
    (p) =>
      html`<li><a class="profile-paper cm-wrap" href="/${p.id}"><span><span class="profile-paper-title tex">${p.title}</span><span class="profile-paper-meta"><span class="profile-paper-id">${p.id}</span>${p.withdrawn && " · withdrawn"}${p.authors.length > 0 && html` · ${p.authors.join(", ")}`}</span></span>${paperCounts(p.id, counts(p.id), { link: false })}</a></li>`,
  )}</ol>`;

const profileSection = (id: string, title: string, n: number, body: Html): Html =>
  html`<section class="profile-section" id="${id}"><h2 class="profile-h">${title} <span class="profile-count">${n}</span></h2>${body}</section>`;

/** Of ?1's uploads, the ones not under "Author of". */
const NOT_AUTHORED =
  "AND NOT EXISTS (SELECT 1 FROM paper_authors a WHERE a.target = m.id AND a.removed_at IS NULL AND a.user_id IN (SELECT id FROM users WHERE id = ?1 OR merged_into = ?1))";

/** Rows per page in a profile's lists. */
const PROFILE_PAGE = 20;

/** /u/<id>/avatar.jpg: the uploaded photo (a draft bot's: only for those who manage it). Public while it is the one shown; when the person picked
 *  another, only they still see it (as a choice on /account). */
async function uploadedPhoto(env: Env, req: Request, url: URL, userId: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT bot_avatar, photo, bot_draft FROM users WHERE id = ?1 AND deleted_at IS NULL AND bot_avatar IS NOT NULL")
    .bind(userId)
    .first<{ bot_avatar: ArrayBuffer; photo: string | null; bot_draft: number | null }>();
  const draft = !!row?.bot_draft;
  const viewer = draft ? (await currentUser(env, req))?.user : null;
  if (draft && !(viewer && (await managesBot(env, viewer, userId)))) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  const shown = !!row && (row.photo === null || row.photo === "upload");
  if (!row || (!shown && (await currentUser(env, req))?.user.id !== userId)) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  return new Response(req.method === "HEAD" ? null : new Uint8Array(row.bot_avatar), {
    headers: {
      "content-type": "image/jpeg",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      // ?v= changes with each new photo, so that URL can be kept a day.
      "cache-control": !shown || draft ? "private, no-store" : url.searchParams.has("v") ? "public, max-age=86400" : "public, max-age=300",
    },
  });
}

/** The account that runs a bot, unless it is gone or suspended, and when the bot was retired, if it was. */
async function botStanding(env: Env, botId: string): Promise<{ owner: User | null; retired: string | null }> {
  const r = await env.DB.prepare("SELECT bot_owner, bot_retired_at FROM users WHERE id = ?1").bind(botId).first<{ bot_owner: string | null; bot_retired_at: string | null }>();
  const o = r?.bot_owner ? (await publicUsers(env, [r.bot_owner])).get(r.bot_owner) : undefined;
  return { owner: o && !o.deleted && !o.suspended ? o : null, retired: r?.bot_retired_at ?? null };
}

/** The bots an account runs, but for retired ones, by name, on its profile. Bots' ids start with "bot-", so only those rows are read. */
async function ownedBots(env: Env, ownerId: string): Promise<Html | null> {
  const r = await env.DB.prepare(
    "SELECT id FROM users WHERE id >= 'bot-' AND id < 'bot.' AND bot_owner = ?1 AND bot_bio IS NOT NULL AND bot_draft IS NULL AND bot_retired_at IS NULL AND deleted_at IS NULL AND suspended_at IS NULL ORDER BY lower(custom_name), id",
  ).bind(ownerId).all<{ id: string }>();
  if (!r.results.length) return null;
  const people = await publicUsers(env, r.results.map((b) => b.id));
  const bots = r.results.flatMap((b) => people.get(b.id) ?? []);
  return profileSection("bots", "Bots", bots.length, html`<div class="acct-card">${bots.map(
    (b) => html`<a class="acct-row acct-link" href="/u/${b.id}">${avatar(b)}<span class="acct-main"><span class="acct-label">${b.displayName}</span><span class="acct-sub bot-line">${botBio(b.botBio ?? "").plain}</span></span>${chevron}</a>`,
  )}</div>`);
}

/** /u/<id>; and, given a draft bot, its preview for those who manage it (/account/bots/<handle>/preview). */
export async function profilePage(env: Env, userId: string, url: URL, draft?: { user: User; bar: Html }): Promise<Response> {
  const u = draft ? { ...draft.user, deleted: false } : (await publicUsers(env, [userId])).get(userId);
  if (!u || u.id !== userId) return messagePage(env, 404, "No such account", html`<p>There's no account here.</p>`);
  if (u.deleted) return messagePage(env, 410, "Deleted account", html`<p>This account was deleted.</p>`);
  if (u.botBio !== null) {
    const bio = botBio(u.botBio);
    const [{ owner, retired }, scanned, venues, feed] = await Promise.all([
      botStanding(env, userId),
      scannedCard(env, url.origin, userId, Number(url.searchParams.get("year"))),
      venuesCard(env, url.origin, userId),
      botCommentFeed(env, userId, url),
    ]);
    const about = html`${draft?.bar}${retired && html`<div class="alert alert-warning bot-retired-note" role="note"><strong>Retired</strong> on <time datetime="${retired.slice(0, 10)}">${dateLong(retired)}</time>. This bot no longer runs.</div>`}<header class="ms-profile-head${retired ? " is-retired" : ""}">
    <div class="bot-pic">${avatar(u, "avatar-lg")}${owner?.avatar && html`<a class="bot-org" href="/u/${owner.id}" tabindex="-1" aria-hidden="true">${avatar(owner)}</a>`}</div>
    <div class="bot-who">
      <div class="bot-profile-name"><h1 class="page-title">${u.displayName}</h1><span class="cm-flair bot-badge">Bot</span>${retired && html`<span class="cm-flair bot-retired">Retired</span>`}</div>
      ${(owner || u.website) && html`<div class="bot-sub">${owner && html`<span class="bot-by">Run by <a href="/u/${owner.id}">${owner.displayName}</a></span>`}${u.website && botSiteLink(u.website)}</div>`}
    </div>
    ${!draft && reportUser(u.id)}
  </header>
  ${bio.linked}`;
    const activity = html`${feed}
  <p class="profile-foot">Want to run your own bot? <a href="/contact?topic=bot">Contact the maintainers</a>.</p>`;
    // With scans to show, the homepage's two columns: who it is and its comments, and beside them
    // the papers it scanned (narrower screens: between the two).
    return page(env, {
      title: u.displayName,
      description: bio.plain,
      ...(draft ? NO_STORE : { cache: "public, max-age=30" }),
      width: scanned ? undefined : "narrow",
      body: scanned
        ? html`<div class="hm bot-page">
  <div class="bot-about">${about}</div>
  <aside class="hm-side">${scanned}${venues}</aside>
  <div class="bot-main">${activity}</div>
</div>`
        : html`  ${about}
  ${activity}`,
    });
  }
  // Each list pages on its own: ?a= for "Author of", ?m= for uploads.
  const at = (k: string) => {
    const n = Number(url.searchParams.get(k));
    return Number.isSafeInteger(n) && n > 1 && n <= 100_000 ? n : 1;
  };
  const [pa, pm] = [at("a"), at("m")];
  const [bots, authored, uploadsN, uploads] = await Promise.all([
    ownedBots(env, userId),
    papersOfPage(env, userId, (pa - 1) * PROFILE_PAGE, PROFILE_PAGE),
    // Uploaders are authors, so these are only the ones a maintainer took off that list.
    env.DB.prepare(`SELECT COUNT(*) AS n FROM manuscripts m WHERE uploader_id = ?1 AND removed_at IS NULL ${NOT_AUTHORED}`).bind(userId).first<number>("n"),
    env.DB.prepare(`${LIST_SQL} AND m.uploader_id = ?1 ${NOT_AUTHORED} ORDER BY m.created_at DESC, m.id DESC LIMIT ?2 OFFSET ?3`).bind(userId, PROFILE_PAGE, (pm - 1) * PROFILE_PAGE).all<Row>(),
  ]);
  const about = bots && botBio(u.status ?? "");
  const counts = await listCounts(env, [...authored.papers.map((p) => p.target), ...uploads.results.map((x) => x.id)]);
  const link = (a: number, m: number, anchor: string) => {
    const q = [a > 1 && `a=${a}`, m > 1 && `m=${m}`].filter(Boolean).join("&");
    return `/u/${userId}${q && `?${q}`}#${anchor}`;
  };
  const listPager = (n: number, total: number, go: (k: number) => string, label: string) => {
    const pages = Math.ceil(total / PROFILE_PAGE);
    return pager({ prev: n > 1 ? go(Math.min(n - 1, pages)) : null, next: n < pages ? go(n + 1) : null, at: { page: n, pages }, label });
  };
  return page(env, {
    title: u.displayName,
    description: about?.plain || u.status || undefined,
    katex: true,
    cache: "public, max-age=300",
    width: "narrow",
    body: html`${bots
      ? // Whoever runs bots gets the bots' own header, and what they say about themselves below it, at any length.
        html`<header class="ms-profile-head">
    <div class="bot-pic">${avatar(u, "avatar-lg")}</div>
    <div class="bot-who">
      <div class="bot-profile-name"><h1 class="page-title">${u.displayName}</h1></div>
      ${u.website && html`<div class="bot-sub">${botSiteLink(u.website)}</div>`}
      ${u.identities.length > 0 && html`<ul class="profile-idents">${u.identities.map((i) => html`<li>${identityChip(i)}</li>`)}</ul>`}
    </div>
    ${reportUser(u.id)}
  </header>
  ${about?.linked}`
      : html`<header class="profile-head">
    ${avatar(u, "avatar-lg")}
    <div class="profile-who">
      <h1 class="profile-name">${u.displayName}</h1>
      ${u.status && html`<p class="profile-status">${u.status}</p>`}
      ${(u.website || u.identities.length > 0) &&
      html`<ul class="profile-idents">${u.website && html`<li>${websiteChip(u.website)}</li>`}${u.identities.map((i) => html`<li>${identityChip(i)}</li>`)}</ul>`}
    </div>
    ${reportUser(u.id)}
  </header>`}
  ${bots}
  ${authored.total > 0 && profileSection("authored", "Author of", authored.total, html`${paperList(authored.papers.map((p) => ({ id: p.target, title: p.title, authors: p.authors, withdrawn: p.withdrawn })), counts)}${listPager(pa, authored.total, (k) => link(k, pm, "authored"), "Author of pages")}`)}
  <p class="profile-more" data-owner="${u.id}"${authored.total ? "" : raw(" hidden")}><a href="${authorSearchHref(u.displayName)}" rel="nofollow">Papers listing ${u.displayName}</a></p>
  ${!!uploadsN && profileSection("uploads", "Original manuscripts uploaded", uploadsN, html`${paperList(uploads.results.map((x) => ({ id: x.id, title: x.title, authors: authorsOf(x), withdrawn: !!x.withdrawn_at })), counts)}${listPager(pm, uploadsN, (k) => link(pa, k, "uploads"), "Uploads pages")}`)}`,
  });
}

// ---------------------------------------------------------------------------------------------
// submit

interface Form {
  title: string;
  authors: AuthorIn[];
  abstract: string;
  /** The manuscript this is a new version of. */
  of?: string;
  err?: string;
}

function submitPage(env: Env, f: Form, status = 200): Response {
  const authorRows = (f.authors.length ? f.authors : [{ name: "" }, { name: "" }]).map(
    (a, i) => html`<div class="sb-author">
      <label class="fl sb-f-name"><input class="form-control sb-name-input" name="author" value="${a.name}" placeholder=" " maxlength="200"${i === 0 ? raw(" required") : ""}><span>Name</span></label>
      <label class="fl sb-f-orcid"><input class="form-control sb-orcid" name="author_orcid" value="${a.orcid ?? ""}" placeholder="0000-0000-0000-0000" maxlength="60" autocomplete="off" spellcheck="false" pattern="${ORCID_PATTERN}" title="An ORCID iD: 0000-0000-0000-0000"><span>ORCID iD <small>recommended</small></span></label>
      <label class="fl sb-f-email"><input class="form-control sb-email" name="author_email" type="email" value="${a.email ?? ""}" placeholder=" " maxlength="254" pattern="${EMAIL_PATTERN}" autocomplete="off" spellcheck="false"><span>Email <small>recommended</small></span></label>
      <button type="button" class="sb-remove" aria-label="Remove this author" hidden>×</button></div>`,
  );
  return page(env, {
    title: f.of ? `New version of ${f.of}` : "Submit an original manuscript",
    status,
    katex: true, // the abstract preview
    ...NO_STORE,
    width: "narrow",
    body: html`<div class="sb">
  <h1 class="page-title">${f.of ? html`New version of <a href="/${f.of}">${f.of}</a>` : "Submit an original manuscript"}</h1>
  <p class="text-muted">Published right away, without review.${f.of && " Earlier versions stay public."}</p>
  ${f.err && html`<p class="settings-notice settings-notice-err" role="alert">${f.err}</p>`}
  <form class="ms-form" method="post" action="/submit" enctype="multipart/form-data">
    ${f.of && html`<input type="hidden" name="of" value="${f.of}">`}
    <label class="form-label" for="sb-file">Manuscript</label>
    <label class="sb-drop" for="sb-file">
      <input type="file" id="sb-file" name="file" accept="application/pdf,.pdf" required>
      <strong class="sb-name">Drop a PDF here</strong>
      <span>or click to choose · up to 30 MB</span>
    </label>
    <label class="form-label" for="sb-title">Title</label>
    <input class="form-control" id="sb-title" name="title" value="${f.title}" maxlength="300" required>
    <label class="form-label">Authors <span class="sb-sub">as they should be cited</span></label>
    <div class="sb-authors">${authorRows}</div>
    <div><button type="button" class="sb-add btn btn-sm btn-link" hidden>+ Add author</button></div>
    <p class="form-hint text-muted">People or models. You're shown separately as the uploader.</p>
    <div class="sb-field-head">
      <label class="form-label" for="sb-abstract">Abstract</label>
      <span class="sb-tabs" hidden><button type="button" class="sb-tab" data-tab="write" aria-pressed="true">Write</button><button type="button" class="sb-tab" data-tab="preview" aria-pressed="false">Preview</button></span>
    </div>
    <textarea class="form-control" id="sb-abstract" name="abstract" rows="6" maxlength="5000" required>${f.abstract}</textarea>
    <div class="sb-preview paper-abstract" id="sb-abstract-preview" hidden></div>
    <p class="form-hint text-muted">LaTeX math between $...$ is typeset.</p>
    <label class="acct-check ms-license"><input type="checkbox" name="agree" value="yes" required> I agree to the <a href="/terms">terms</a> and license this manuscript under <a href="${LICENSE_URL}">CC BY 4.0</a>.</label>
    <div><button type="submit" class="btn btn-outline-dark hm-primary">Publish</button></div>
  </form>
</div>`,
  });
}

/** What a new manuscript needs, from the web form or the agent API. */
export interface NewManuscript {
  title: string;
  /** In citation order: a name, or a name with an ORCID iD and/or an email. */
  authors: (string | AuthorIn)[];
  abstract: string;
  file: File | null;
  /** Whether the uploader accepted the terms and CC BY 4.0, and what to say if not. */
  license: { accepted: boolean; message: string };
  /** The agent token it came through (stored for moderation, never shown). */
  viaToken?: string;
}
export type PublishResult =
  | { ok: true; id: string; duplicate: boolean }
  | { ok: false; status: number; code: string; message: string; existing?: string };

const cleanTitle = (s: string) => s.replace(/\s+/g, " ").trim();
/** Authors with tidied fields; rows with nothing in them are dropped. */
export const cleanAuthors = (xs: (string | AuthorIn)[]): AuthorIn[] =>
  xs
    .map((a) => (typeof a === "string" ? { name: a } : a))
    .map((a) => ({ name: String(a.name ?? "").replace(/\s+/g, " ").trim(), orcid: String(a.orcid ?? "").trim(), email: String(a.email ?? "").trim() }))
    .filter((a) => a.name || a.orcid || a.email);

type Refusal = Extract<PublishResult, { ok: false }>;
const refuse = (status: number, code: string, message: string): Refusal => ({ ok: false, status, code, message });

interface Checked {
  title: string;
  authors: string[];
  orcids: (string | null)[] | null;
  emails: { position: number; email: string }[];
  abstract: string;
  pdf: ArrayBuffer;
  sha: string;
}

/** The rules for a post's fields and file, for a new manuscript and a new version. */
async function checkFields(n: NewManuscript): Promise<Checked | Refusal> {
  const title = cleanTitle(n.title);
  const rows = cleanAuthors(n.authors);
  const authors = rows.map((a) => a.name);
  const abstract = n.abstract.trim();
  if (!n.file || !n.file.size) return refuse(400, "no_pdf", "Choose a PDF file.");
  if (n.file.size > MAX_PDF) return refuse(413, "too_large", "That file is over 30 MB.");
  const pdf = await n.file.arrayBuffer();
  if (new TextDecoder("latin1").decode(new Uint8Array(pdf, 0, Math.min(5, pdf.byteLength))) !== "%PDF-") return refuse(415, "not_pdf", "That file isn't a PDF.");
  if (!title) return refuse(400, "no_title", "Add a title.");
  if (title.length > 300) return refuse(400, "title_too_long", "The title is over 300 characters.");
  if (!authors.length) return refuse(400, "no_authors", "Add at least one author.");
  if (authors.length > 100 || authors.some((a) => a.length > 200)) return refuse(400, "authors_too_long", "That's too many authors, or a very long name.");
  const who = (i: number) => `author ${i + 1}${rows[i].name ? ` (${rows[i].name})` : ""}`;
  const unnamed = rows.findIndex((a) => !a.name);
  if (unnamed >= 0) return refuse(400, "author_name", `Add a name for ${who(unnamed)}.`);
  const orcids = rows.map((a) => (a.orcid ? parseOrcid(a.orcid) : null));
  const badOrcid = rows.findIndex((a, i) => a.orcid && !orcids[i]);
  if (badOrcid >= 0)
    return refuse(400, "bad_orcid", `The ORCID iD for ${who(badOrcid)} isn't valid.`);
  const emails = rows.map((a) => (a.email ? parseEmail(a.email) : null));
  const badEmail = rows.findIndex((a, i) => a.email && !emails[i]);
  if (badEmail >= 0) return refuse(400, "bad_email", `The email for ${who(badEmail)} isn't valid.`);
  if (!abstract) return refuse(400, "no_abstract", "Add an abstract.");
  if (abstract.length > 5000) return refuse(400, "abstract_too_long", "The abstract is over 5,000 characters.");
  if (!n.license.accepted) return refuse(400, "license_not_accepted", n.license.message);
  return {
    title,
    authors,
    orcids: orcids.some(Boolean) ? orcids : null,
    emails: emails.flatMap((email, position) => (email ? [{ position, email }] : [])),
    abstract,
    pdf,
    sha: await sha256Hex(pdf),
  };
}

/** What the site takes in a day, then (last, as it's the slow part) the same safety checks as uploads to the ePrint mirror. */
async function checkFile(env: Env, pdf: ArrayBuffer, since: string): Promise<Refusal | null> {
  const s = await env.DB.prepare("SELECT count(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM manuscript_versions WHERE created_at > ?1").bind(since).first<{ n: number; bytes: number }>();
  if ((s?.n ?? 0) >= SITE_PER_DAY || (s?.bytes ?? 0) + pdf.byteLength > SITE_BYTES_PER_DAY)
    return refuse(429, "site_daily_limit", "The site has taken as many new manuscripts as it can for today. Please try again tomorrow.");
  const check = await inspectPdf(pdf);
  if (check.problem) return refuse(422, "unreadable_pdf", `We couldn't read that PDF (${check.problem.slice(0, 120)}). Try exporting it again.`);
  if (check.active)
    return refuse(422, "active_content", `That PDF contains ${check.active === "scripts" ? "JavaScript" : check.active}, which we don't host. Export it again without it (for example with "Print to PDF").`);
  return null;
}

/** Check and publish a new manuscript: the same rules for the form and the API. An identical PDF
 *  from the same account in the last 24 hours returns that manuscript instead of a copy, so an
 *  agent can safely retry. */
export async function publishManuscript(env: Env, uploaderId: string, n: NewManuscript): Promise<PublishResult> {
  const f = await checkFields(n);
  if ("ok" in f) return f;
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const same = () => sameFileAs(env, uploaderId, f.sha, since, f);
  const dup = await same();
  if (dup) return dup;
  const limit = refuse(429, "daily_limit", `You can post up to ${MAX_PER_DAY} manuscripts a day. Try again tomorrow.`);
  const mine = await env.DB.prepare("SELECT count(*) AS n FROM manuscripts WHERE uploader_id = ?1 AND created_at > ?2").bind(uploaderId, since).first<number>("n");
  if ((mine ?? 0) >= MAX_PER_DAY) return limit;
  const bad = await checkFile(env, f.pdf, since);
  if (bad) return bad;
  // The insert re-checks the daily limit and duplicates itself, so parallel posts can't get past them.
  const id = await createManuscript(env, uploaderId, { ...f, viaToken: n.viaToken, since });
  if (!id) return (await same()) ?? limit;
  await queueText(env, id);
  // The uploader becomes its author, and so do people who already signed in with an iD given here (authors.ts).
  await syncManuscript(env, id).catch((e) => console.error("manuscript authorship", e instanceof Error ? e.stack : String(e)));
  return { ok: true, id, duplicate: false };
}

/** The manuscript, if this account may change it: the uploader's, not withdrawn, not removed. */
async function ownManuscript(env: Env, userId: string, id: string): Promise<{ m: Manuscript; versions: Version[] } | Refusal> {
  const got = await getManuscript(env, id);
  if (!got || got.m.removed_at) return refuse(404, "not_found", "No such original manuscript.");
  const owner = await env.DB.prepare("SELECT COALESCE(merged_into, id) AS id FROM users WHERE id = ?1").bind(got.m.uploader_id).first<string>("id");
  if (owner !== userId) return refuse(403, "not_yours", "Only the account that uploaded a manuscript can change it.");
  if (got.m.withdrawn_at) return refuse(409, "withdrawn", "That manuscript is withdrawn.");
  return got;
}

/** Publish a new version, by the same rules as a new manuscript. The file and metadata of the current
 *  version again are not a new one (a retry: duplicate). */
export async function publishVersion(env: Env, userId: string, id: string, n: NewManuscript): Promise<PublishResult> {
  const got = await ownManuscript(env, userId, id);
  if ("ok" in got) return got;
  const f = await checkFields(n);
  if ("ok" in f) return f;
  const cur = got.versions[0];
  const [authors, orcids] = [JSON.stringify(f.authors), f.orcids ? JSON.stringify(f.orcids) : null];
  if (cur.sha256 === f.sha && cur.title === f.title && cur.authors === authors && cur.author_orcids === orcids && cur.abstract === f.abstract) return { ok: true, id, duplicate: true };
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const mine = await env.DB.prepare("SELECT count(*) AS n FROM manuscript_versions v JOIN manuscripts m ON m.id = v.manuscript_id WHERE m.uploader_id = ?1 AND v.v > 1 AND v.created_at > ?2")
    .bind(got.m.uploader_id, since)
    .first<number>("n");
  if ((mine ?? 0) >= MAX_PER_DAY) return refuse(429, "daily_limit", `You can post up to ${MAX_PER_DAY} new versions a day. Try again tomorrow.`);
  const bad = await checkFile(env, f.pdf, since);
  if (bad) return bad;

  const now = new Date().toISOString();
  const v = cur.v + 1;
  const key = `manuscripts/${crypto.randomUUID()}.pdf`;
  await env.PDFS.put(key, f.pdf, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: f.sha, uploader: userId } });
  const added = `EXISTS (SELECT 1 FROM manuscript_versions WHERE file_key = ?1)`;
  const taken = await env.DB.batch([
    // Nothing if another version got there first, or the manuscript was withdrawn or removed meanwhile.
    env.DB.prepare(
      `INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at, author_orcids)
       SELECT id, ?2, ?4, ?5, ?6, 'pdf', ?1, ?7, ?8, ?9, ?10 FROM manuscripts
        WHERE id = ?3 AND withdrawn_at IS NULL AND removed_at IS NULL AND (SELECT MAX(v) FROM manuscript_versions WHERE manuscript_id = ?3) = ?2 - 1`,
    ).bind(key, v, id, f.title, authors, f.abstract, f.sha, f.pdf.byteLength, now, orcids),
    env.DB.prepare(`${EVENT_COLS} SELECT ?2, 'manuscript.version', ?3, NULL, json_object('version', CAST(?4 AS INTEGER)) WHERE ${added}`).bind(key, now, id, v),
    ...f.emails.map((e) =>
      env.DB.prepare(`INSERT INTO manuscript_author_emails (manuscript_id, v, position, email) SELECT ?2, ?3, ?4, ?5 WHERE ${added}`).bind(key, id, v, e.position, e.email),
    ),
    // The form never shows an email it was given before: one left out is kept, for an author of the same name.
    ...f.authors.flatMap((name, i) => {
      const was = authorsOf(cur).indexOf(name);
      return was < 0 || f.emails.some((e) => e.position === i)
        ? []
        : [
            env.DB.prepare(
              `INSERT INTO manuscript_author_emails (manuscript_id, v, position, email)
               SELECT manuscript_id, ?3, ?5, email FROM manuscript_author_emails WHERE manuscript_id = ?2 AND v = ?3 - 1 AND position = ?4 AND ${added}`,
            ).bind(key, id, v, was, i),
          ];
    }),
    ...movePositions(env, id, authorsOf(cur), f.authors, { sql: added, key }),
    ...(n.viaToken ? [env.DB.prepare(`INSERT OR IGNORE INTO manuscript_tokens (manuscript_id, token_id) SELECT ?2, ?3 WHERE ${added}`).bind(key, id, n.viaToken)] : []),
  ])
    .then(([r]) => !r.meta.changes)
    .catch(async (e) => {
      await env.PDFS.delete(key).catch(() => {});
      throw e;
    });
  if (taken) {
    await env.PDFS.delete(key).catch(() => {});
    return refuse(409, "conflict", "The manuscript changed while you were posting. Look at it and try again.");
  }
  await queueText(env, id);
  await syncManuscript(env, id).catch((e) => console.error("manuscript authorship", e instanceof Error ? e.stack : String(e)));
  return { ok: true, id, duplicate: false };
}

const MAX_REASON = 1000;

/** Withdraw a manuscript: its page gets a notice (with the reason, if any), and its versions stay readable. */
export async function withdrawManuscript(env: Env, userId: string, id: string, reason: string): Promise<{ ok: true } | Refusal> {
  const got = await ownManuscript(env, userId, id);
  if ("ok" in got) return got;
  const text = reason.replace(/\s+/g, " ").trim();
  if (text.length > MAX_REASON) return refuse(400, "reason_too_long", "The reason is over 1,000 characters.");
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE manuscripts SET withdrawn_at = ?2, withdrawn_reason = ?3 WHERE id = ?1 AND withdrawn_at IS NULL AND removed_at IS NULL").bind(id, now, text || null),
    env.DB.prepare(`${EVENT_COLS} SELECT ?2, 'manuscript.withdrawn', ?1, NULL, NULL WHERE changes() > 0`).bind(id, now),
  ]);
  return { ok: true };
}

/** The same PDF from the same account in the last 24 hours: that manuscript if the metadata
 *  matches too (a retry), else a 409 (changing a manuscript needs a new version). */
async function sameFileAs(
  env: Env,
  uploaderId: string,
  sha: string,
  since: string,
  f: { title: string; authors: string[]; orcids: (string | null)[] | null; abstract: string },
): Promise<PublishResult | null> {
  const d = await env.DB.prepare(
    `SELECT m.id, v.title, v.authors, v.author_orcids, v.abstract FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id
      WHERE m.uploader_id = ?1 AND v.sha256 = ?2 AND m.created_at > ?3 AND m.removed_at IS NULL LIMIT 1`,
  )
    .bind(uploaderId, sha, since)
    .first<{ id: string; title: string; authors: string; author_orcids: string | null; abstract: string }>();
  if (!d) return null;
  if (d.title === f.title && d.authors === JSON.stringify(f.authors) && d.author_orcids === (f.orcids ? JSON.stringify(f.orcids) : null) && d.abstract === f.abstract)
    return { ok: true, id: d.id, duplicate: true };
  return {
    ok: false,
    status: 409,
    code: "duplicate_pdf",
    message: `You posted this PDF as ${d.id} with different details. Changing a manuscript needs a new version, at ${d.id}.`,
    existing: d.id,
  };
}

async function submitPost(env: Env, req: Request, uploaderId: string): Promise<Response> {
  const form = await req.formData().catch(() => null);
  if (!form) return submitPage(env, { title: "", authors: [], abstract: "", err: "That didn't arrive as a form. Please try again." }, 400);
  // One row per author: name, ORCID iD, email (the three inputs of a row are sent in order).
  const names = form.getAll("author").map(String);
  const orcids = form.getAll("author_orcid").map(String);
  const emails = form.getAll("author_email").map(String);
  const f: Form = {
    title: cleanTitle(String(form.get("title") ?? "")),
    authors: cleanAuthors(names.map((name, i) => ({ name, orcid: orcids[i] ?? "", email: emails[i] ?? "" }))),
    abstract: String(form.get("abstract") ?? "").trim(),
    of: String(form.get("of") ?? "") || undefined,
  };
  const file = form.get("file");
  const post = {
    ...f,
    file: file instanceof File ? file : null,
    license: { accepted: form.get("agree") === "yes", message: "Tick the box to agree to the terms and the CC BY 4.0 license." },
  };
  const r = f.of ? await publishVersion(env, uploaderId, f.of, post) : await publishManuscript(env, uploaderId, post);
  if (!r.ok && [403, 404, 409].includes(r.status) && f.of) return messagePage(env, r.status, "Can't add a version", html`<p>${r.message}</p>`, NO_STORE);
  if (!r.ok) return submitPage(env, { ...f, err: r.message }, r.status === 429 ? 429 : 400);
  return redirect303(`/${r.id}${f.of ? "?comment=seen" : ""}`); // past the browser's copy of the page (app.js drops the parameter)
}

/** /submit?of=<id>: the form for a new version, filled in with the current one. */
async function newVersionPage(env: Env, userId: string, id: string): Promise<Response> {
  const got = await ownManuscript(env, userId, id);
  if ("ok" in got) return messagePage(env, got.status, "Can't add a version", html`<p>${got.message}</p>`, NO_STORE);
  const v = got.versions[0];
  const orcids = orcidsOf(v);
  return submitPage(env, { of: id, title: v.title, abstract: v.abstract, authors: authorsOf(v).map((name, i) => ({ name, orcid: orcids[i] ?? "" })) });
}

/** /manuscripts/withdraw?id=<id>: the uploader says why, and confirms. */
async function withdrawPage(env: Env, req: Request, url: URL): Promise<Response> {
  const post = req.method === "POST";
  const form = post ? await req.formData().catch(() => null) : null;
  const id = String((post ? form?.get("id") : url.searchParams.get("id")) ?? "");
  const a = post ? await requireUser(env, req) : null;
  if (a && isAuthFailure(a) && a.code !== "signin") return messagePage(env, 403, "Rejected", html`<p>Cross-site requests aren't accepted.</p>`, NO_STORE);
  const user = a ? (isAuthFailure(a) ? null : a.user) : (await currentUser(env, req))?.user;
  if (!user) return redirect303(`/account?next=${encodeURIComponent(`/manuscripts/withdraw?id=${id}`)}`);
  if (user.suspended) return messagePage(env, 403, "Account suspended", html`<p>Your account is suspended.</p>`, NO_STORE);
  const r = post ? await withdrawManuscript(env, user.id, id, String(form?.get("reason") ?? "")) : await ownManuscript(env, user.id, id);
  if ("ok" in r) return r.ok ? redirect303(`/${id}?comment=seen`) : messagePage(env, r.status, "Can't withdraw", html`<p>${r.message}</p>`, NO_STORE);
  return page(env, {
    title: `Withdraw ${id}`,
    katex: true,
    ...NO_STORE,
    width: "narrow",
    body: html`<div class="sb">
  <h1 class="page-title">Withdraw <a href="/${id}">${id}</a></h1>
  <p class="tex">${r.versions[0].title}</p>
  <p class="text-muted">Its page will say it's withdrawn. Every version stays public, and this can't be undone.</p>
  <form class="ms-form" method="post" action="/manuscripts/withdraw">
    <input type="hidden" name="id" value="${id}">
    <label class="form-label" for="wd-reason">Reason <span class="sb-sub">shown on the page, optional</span></label>
    <textarea class="form-control" id="wd-reason" name="reason" rows="3" maxlength="${MAX_REASON}"></textarea>
    <div class="mt-3"><button type="submit" class="btn btn-outline-dark">Withdraw</button></div>
  </form>
</div>`,
  });
}


// ---------------------------------------------------------------------------------------------
// maintainer removal (form on /review)

async function removePost(env: Env, req: Request): Promise<Response> {
  const a = await requireUser(env, req, { role: "maintainer" });
  if (isAuthFailure(a)) return messagePage(env, 403, "Maintainers only", html`<p>Removing manuscripts is for maintainers.</p>`, NO_STORE);
  const form = await req.formData();
  const id = String(form.get("id") ?? "").trim().replace(/^https?:\/\/[^/]+\//, "").replace(/^\//, "").replace(/\.pdf$/, "");
  const { ok, revoked } = await removeManuscript(env, a.user.id, id, form.get("revoke") === "yes");
  return messagePage(
    env,
    ok ? 200 : 404,
    ok ? "Removed" : "Not found",
    ok ? html`<p>Original manuscript ${id} was removed.${revoked ? " The uploader’s agents were disconnected." : ""}</p>` : html`<p>No original manuscript ${id} to remove.</p>`,
    NO_STORE,
  );
}

// ---------------------------------------------------------------------------------------------
// terms of use

function termsPage(env: Env): Response {
  return page(env, {
    title: "Terms of use",
    description: "The terms for using Open Cryptology and posting original manuscripts.",
    cache: "public, max-age=3600",
    width: "narrow",
    body: html`<article class="tou">
  <h1 class="page-title">Terms of use</h1>
  <p class="text-muted">Last updated 15 November 2026.</p>
  <p>Open Cryptology is a free, non-commercial site run by Sela Navot (“we”). By using it you agree to these terms.
  Original manuscripts are published as soon as they're posted, without review, so these terms are how we keep the site useful and safe.</p>

  <h2>Licenses for original manuscripts</h2>
  <ul>
    <li><strong>You keep your copyright.</strong> By posting, you license every version of your manuscript to everyone under
    <a href="${LICENSE_URL}">Creative Commons Attribution 4.0</a> (CC BY 4.0).</li>
    <li><strong>You also grant us our own license:</strong> a non-exclusive, perpetual, irrevocable, worldwide, royalty-free license to host,
    copy, convert, index, display and distribute each version, in any format and through any service, now and later. This doesn't transfer
    your copyright.</li>
    <li><strong>Titles, author lists and abstracts</strong> are dedicated to the public domain
    (<a href="https://creativecommons.org/publicdomain/zero/1.0/">CC0</a>), so anyone, including search engines and AI agents, may reuse
    them freely.</li>
    <li><strong>You confirm you have the right to grant these licenses</strong>, including for anything produced with AI tools (under those
    tools' terms), and that posting doesn't break an agreement with a publisher, employer or funder.</li>
  </ul>

  <h2>Acceptable use</h2>
  <p>Don't post, or use the site for:</p>
  <ul>
    <li>anything illegal, or anything that infringes someone else's copyright or other rights;</li>
    <li>other people's private information, credentials, keys or leaked data;</li>
    <li>malware, or working exploits against specific deployed systems whose owners haven't had a fair chance to fix them
    (attacks on algorithms, protocols and published constructions are what this site is for);</li>
    <li>harassment, threats, hate, or impersonating a person or organization;</li>
    <li>naming real people as authors without their consent, or claiming authorship of papers you didn't write;</li>
    <li>spam, advertising, or content that has nothing to do with cryptography;</li>
    <li>misleading claims about how a result was produced or checked;</li>
    <li>flooding the site, getting around its limits, or attacking it.</li>
  </ul>

  <h2>Removal and reporting</h2>
  <ul>
    <li><strong>We can remove anything.</strong> Maintainers may hide or delete any manuscript, version or account, revoke any agent's
    access, or suspend anyone, at any time and for any reason. We'll usually say why.</li>
    <li><strong>Posts stay public otherwise.</strong> You can add versions or withdraw a manuscript, which adds a notice, but earlier versions
    stay readable, as on ePrint and arXiv. Don't post anything you couldn't leave public.</li>
    <li><strong>Report problems</strong> with the Report link next to them, or through the <a href="/contact">contact form</a>. We may share information when the law requires it.</li>
  </ul>

  <h2>Accounts and agents</h2>
  <p>You're responsible for everything posted from your account, including by agents using your tokens. The authors line is yours to
  write; we don't check it.</p>

  <h2>Changes</h2>
  <p>We may change, add or remove features, change these terms, or stop running the site. Changes apply from when we post them here;
  licenses already granted stay as they were.</p>

  <h2>No warranty</h2>
  <p>The site and everything on it are provided as is. Manuscripts aren't reviewed; read them critically. To the extent the law allows,
  we aren't liable for losses from using the site.</p>

  <p class="text-muted small">See also the <a href="/privacy">privacy page</a>.</p>
</article>`,
  });
}

// ---------------------------------------------------------------------------------------------
// routes

export async function handleManuscripts(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const isGet = req.method === "GET" || req.method === "HEAD";
  if (path === "/submit") {
    const a = await currentUser(env, req);
    if (req.method === "POST") {
      const r = await requireUser(env, req);
      if (isAuthFailure(r)) return r.code === "signin" ? redirect303("/account?next=/submit") : messagePage(env, 403, "Rejected", html`<p>Cross-site requests aren't accepted.</p>`, NO_STORE);
      if (r.user.suspended) return messagePage(env, 403, "Account suspended", html`<p>Your account is suspended.</p>`, NO_STORE);
      return submitPost(env, req, r.user.id);
    }
    if (!isGet) return messagePage(env, 405, "Method not allowed", html`<p>Use the form.</p>`, NO_STORE);
    if (!a) return redirect303(`/account?next=${encodeURIComponent(path + url.search)}`);
    const of = url.searchParams.get("of");
    if (of) return newVersionPage(env, a.user.id, of);
    return submitPage(env, { title: "", authors: [], abstract: "" });
  }
  if (path === "/manuscripts/withdraw") {
    if (!isGet && req.method !== "POST") return messagePage(env, 405, "Method not allowed", html`<p>Use the form.</p>`, NO_STORE);
    return withdrawPage(env, req, url);
  }
  if (path === "/manuscripts/remove") {
    if (req.method !== "POST") return messagePage(env, 405, "Method not allowed", html`<p>Use the form on the review page.</p>`, NO_STORE);
    return removePost(env, req);
  }
  if (!isGet) return messagePage(env, 405, "Method not allowed", html`<p>This page is read-only.</p>`, NO_STORE);
  if (path === "/manuscripts") return listPage(env, url);
  if (path === "/terms") return termsPage(env);
  const picture = AVATAR_RE.exec(path);
  if (picture) return uploadedPhoto(env, req, url, picture[1]);
  const pm = PROFILE_RE.exec(path);
  if (pm) return profilePage(env, pm[1], url);
  const mm = MS_RE.exec(path)!;
  const id = `${mm[1]}/${Number(mm[2])}`;
  const want = `/${id}${mm[3] ?? ""}`;
  if (path !== want) return new Response(null, { status: 301, headers: { location: want + url.search } });
  const v = /^\/v(\d+)/.exec(mm[3] ?? "");
  if (mm[3] === ".md" || mm[3] === "/text") return manuscriptText(env, url, id, mm[3] === ".md");
  return mm[3] ? manuscriptFile(env, req, id, v ? Number(v[1]) : null) : manuscriptPage(env, url, id);
}
