// Search over comments, on every paper and manuscript at once (table comments_fts, the "comment
// search" section of db/schema.sql: titles and text, kept in step with comments by triggers).
//   /comments?q=&show=issues|open&page=      a page: every match, or with no query the newest comments
//   /api/comments?q=&kind=&state=&severity=  the same as JSON (docs: llms.txt, "Comments")
//   /search and /api/search                  the first matches, above the papers ("comment_matches")
// A query is words, "phrases" and prefix*, as in paper search. A comment must hold every word
// (stopwords aside, in its title or text); when none does, /comments and /api/comments list the
// ones holding some of them instead ("match": "some"), and /search shows none: a paper's title
// typed into the search box shares a word with hundreds of comments. Best match first (bm25, a title word counting four times a
// text word), then newest. Hidden and deleted comments, open/close events and comments on removed
// manuscripts are never listed. title:, author: and abstract: are about papers: a query with one
// finds no comments.
import { queryTerms, STOP, type Env } from "./db";
import { publicUsers } from "./auth";
import { issueChip } from "./comments";
import { HL_CLOSE, HL_OPEN, highlighted, html, stripMarks, type Html } from "./html";
import { hasTex, messagePage, page } from "./layout";
import { SEVERITY_KEYS } from "./levels";
import { day, json } from "./pages";
import { siteOrigin } from "./seo";
import { pageTitle, pager, pills, row, rows } from "./ui";

/** Comments on a page of /comments and of /api/comments. */
export const PER_PAGE = 20;
/** Comment matches shown above the papers in /search and /api/search. */
export const INLINE = 3;
const MAX_PAGE = 500;

export interface CommentFilter {
  /** Only Issues (top-level posts of kind "issue"). */
  issues?: boolean;
  state?: "open" | "closed";
  severity?: string;
}

interface Row {
  id: number;
  target: string;
  reply_to: number | null;
  kind: string;
  title: string | null;
  severity: string | null;
  issue_state: string;
  user_id: string;
  created_at: string;
  score: number;
  on_title: string | null;
  /** The matching text, with the words marked (HL_OPEN/HL_CLOSE); without a query, its start. */
  snip: string;
  title_hl: string | null;
}

export interface CommentHit extends Row {
  author: { name: string; id: string | null; bot: boolean };
  /** For a reply: the post it is under (null if that post was removed). */
  post: { id: number; title: string | null } | null;
}

export interface CommentResults {
  total: number;
  hits: CommentHit[];
  /** "all": every word; "some": no comment had them all; null: no query. */
  match: "all" | "some" | null;
}

/** The FTS5 expressions for a query: every term, and any term. Null for a query about paper
 *  fields or with nothing to look for. Terms are quoted, so FTS syntax in them is inert. */
export function commentExprs(q: string): { all: string; any: string } | null {
  const terms = queryTerms(q);
  if (!terms.length || terms.some((t) => t.col)) return null;
  const words = terms.filter((t) => t.quoted || t.prefix || t.text.includes(" ") || !STOP.has(t.text.toLowerCase()));
  const parts = (words.length ? words : terms).map((t) => `"${t.text}"${t.prefix ? "*" : ""}`);
  return { all: parts.join(" "), any: parts.length > 1 ? parts.join(" OR ") : "" };
}

// Comments that can be listed, with what they are on: an ePrint paper, or a manuscript that wasn't removed.
const FROM = `comments c
  LEFT JOIN papers p ON p.id = c.target
  LEFT JOIN manuscripts m ON m.id = c.target AND m.removed_at IS NULL
  LEFT JOIN manuscript_versions v ON v.manuscript_id = m.id AND v.v = (SELECT MAX(v) FROM manuscript_versions WHERE manuscript_id = m.id)`;
const LISTED = "c.state = 'visible' AND c.event IS NULL AND (p.id IS NOT NULL OR v.manuscript_id IS NOT NULL)";
const COLS = `c.id, c.target, c.reply_to, c.kind, c.title, c.severity, c.issue_state, c.user_id, c.created_at,
  COALESCE(p.title, v.title) AS on_title, (SELECT COALESCE(SUM(vote), 0) FROM comment_votes WHERE comment_id = c.id) AS score`;

/** Comments matching `q` (or, with no query, the newest), a page at a time. Null when the query
 *  is about paper fields; throws if the index can't be read (callers that only add comments to
 *  something else catch it). */
export async function searchComments(
  env: Env,
  q: string,
  f: CommentFilter,
  pageNo: number,
  perPage: number,
  o: { some?: boolean } = { some: true },
): Promise<CommentResults | null> {
  const cond: string[] = [LISTED];
  const args: unknown[] = [];
  if (f.issues || f.state || f.severity) cond.push("c.kind = 'issue' AND c.reply_to IS NULL");
  if (f.state) cond.push(`c.issue_state = ?${args.push(f.state) + 1}`);
  if (f.severity) cond.push(`c.severity = ?${args.push(f.severity) + 1}`);
  const where = cond.join(" AND ");
  const offset = (Math.max(1, pageNo) - 1) * perPage;

  const run = async (expr: string | null) => {
    // ?1 is the expression, when there is one; the filters' values follow.
    const from = expr === null ? FROM : `comments_fts JOIN ${FROM.replace("comments c", "comments c ON c.id = comments_fts.rowid")}`;
    const match = expr === null ? "?1 IS NULL" : "comments_fts MATCH ?1";
    const n = args.length + 1;
    const [count, list] = await env.DB.batch([
      env.DB.prepare(`SELECT count(*) AS n FROM ${from} WHERE ${match} AND ${where}`).bind(expr, ...args),
      env.DB.prepare(
        expr === null
          ? `SELECT ${COLS}, substr(c.body, 1, 241) AS snip, NULL AS title_hl FROM ${from} WHERE ${match} AND ${where}
             ORDER BY c.created_at DESC, c.id DESC LIMIT ?${n + 1} OFFSET ?${n + 2}`
          : `SELECT ${COLS}, snippet(comments_fts, 1, ?${n + 3}, ?${n + 4}, '…', 30) AS snip, highlight(comments_fts, 0, ?${n + 3}, ?${n + 4}) AS title_hl
             FROM ${from} WHERE ${match} AND ${where}
             ORDER BY bm25(comments_fts, 4.0, 1.0), c.created_at DESC, c.id DESC LIMIT ?${n + 1} OFFSET ?${n + 2}`,
      ).bind(expr, ...args, perPage, offset, ...(expr === null ? [] : [HL_OPEN, HL_CLOSE])),
    ]);
    return { total: Number((count.results[0] as { n: number }).n), rows: list.results as unknown as Row[] };
  };

  let match: CommentResults["match"] = null;
  let r: Awaited<ReturnType<typeof run>>;
  if (q.trim()) {
    const e = commentExprs(q);
    if (!e) return queryTerms(q).length ? null : { total: 0, hits: [], match: "all" };
    r = await run(e.all);
    match = "all";
    if (!r.total && e.any && o.some) {
      r = await run(e.any);
      match = "some";
    }
  } else r = await run(null);

  // Who wrote them, and for replies the post they are under.
  const replies = r.rows.filter((x) => x.reply_to != null).map((x) => x.id);
  const [people, posts] = await Promise.all([
    publicUsers(env, r.rows.map((x) => x.user_id)),
    replies.length
      ? env.DB.prepare(
          `WITH RECURSIVE up(start, id, next) AS (
             SELECT id, id, reply_to FROM comments WHERE id IN (SELECT value FROM json_each(?1))
             UNION ALL SELECT up.start, c.id, c.reply_to FROM up JOIN comments c ON c.id = up.next)
           SELECT up.start, c.id, c.title, c.state FROM up JOIN comments c ON c.id = up.id WHERE up.next IS NULL`,
        )
          .bind(JSON.stringify(replies))
          .all<{ start: number; id: number; title: string | null; state: string }>()
      : null,
  ]);
  const postOf = new Map((posts?.results ?? []).filter((x) => x.state === "visible").map((x) => [x.start, { id: x.id, title: x.title }]));
  return {
    total: r.total,
    match,
    hits: r.rows.map((x) => {
      const u = people.get(x.user_id);
      const snip = match ? x.snip : [...x.snip].length > 240 ? [...x.snip].slice(0, 240).join("").trimEnd() + "…" : x.snip;
      return { ...x, snip, author: u && !u.deleted ? { name: u.displayName, id: u.id, bot: u.botBio !== null } : { name: "deleted user", id: null, bot: false }, post: postOf.get(x.id) ?? null };
    }),
  };
}

/** The same, for a caller that shows comments beside something else: null if they can't be read. */
export async function tryComments(env: Env, q: string, perPage: number): Promise<CommentResults | null> {
  try {
    return await searchComments(env, q, {}, 1, perPage, { some: false });
  } catch (e) {
    console.error("comment search", e instanceof Error ? e.message : String(e));
    return null;
  }
}

// ---------------------------------------------------------------------------- JSON

const isPaper = (id: string): boolean => /^\d{4}\//.test(id);

export function hitJson(origin: string, h: CommentHit) {
  const issue = h.reply_to == null && h.kind === "issue";
  const on = { id: h.target, title: h.on_title, url: `${origin}/${h.target}`, api_url: `${origin}/api/${isPaper(h.target) ? "papers" : "manuscripts"}/${h.target}` };
  return {
    id: h.id,
    url: `${origin}/comments/${h.id}`,
    api_url: `${origin}/api/comments/${h.id}`,
    ...(isPaper(h.target) ? { paper: on } : { manuscript: on }),
    kind: h.kind,
    severity: issue ? h.severity : null,
    state: issue ? h.issue_state : null,
    title: h.title,
    reply_to: h.reply_to,
    post: h.reply_to == null ? null : h.post && { id: h.post.id, url: `${origin}/comments/${h.post.id}`, title: h.post.title },
    snippet: stripMarks(h.snip),
    author: h.author.id ? { name: h.author.name, profile_url: `${origin}/u/${h.author.id}` } : { name: h.author.name },
    score: h.score,
    created_at: h.created_at,
  };
}

/** "comment_matches" of /api/search: the first matches and where the rest are. */
export function matchesJson(origin: string, q: string, r: CommentResults | null) {
  return r && { total: r.total, match: r.match, url: `${origin}/api/comments?${new URLSearchParams({ q })}`, results: r.hits.map((h) => hitJson(origin, h)) };
}

const bad = (message: string) => json({ error: "bad_request", message }, 400, "public, max-age=60");

/** GET /api/comments */
export async function apiComments(env: Env, url: URL): Promise<Response> {
  const origin = siteOrigin(env, url);
  const p = url.searchParams;
  const q = (p.get("q") ?? "").slice(0, 300);
  const kind = (p.get("kind") ?? "").toLowerCase();
  const state = (p.get("state") ?? "").toLowerCase();
  const severity = (p.get("severity") ?? "").toLowerCase();
  if (kind && kind !== "issue") return bad('kind is "issue", or left out for every comment.');
  if (state && state !== "open" && state !== "closed") return bad('state is "open" or "closed" (issues only).');
  if (severity && !SEVERITY_KEYS.includes(severity)) return bad(`severity is one of ${SEVERITY_KEYS.join(", ")} (issues only).`);
  const n = Math.max(1, Math.floor(Number(p.get("page")) || 1));
  if (n > MAX_PAGE) return bad(`page is 1 to ${MAX_PAGE}.`);
  const f: CommentFilter = { issues: kind === "issue", state: (state || undefined) as CommentFilter["state"], severity: severity || undefined };
  let r: CommentResults | null;
  try {
    r = await searchComments(env, q, f, n, PER_PAGE);
  } catch (e) {
    console.error("comment search", e instanceof Error ? e.message : String(e));
    return json({ error: "unavailable", message: "Comment search isn't available right now." }, 503, "no-store");
  }
  if (!r) return bad('Comment search takes words, "phrases" and prefix*; title:, author: and abstract: are for /api/search.');
  const pages = Math.min(MAX_PAGE, Math.max(1, Math.ceil(r.total / PER_PAGE)));
  const next = new URL(`${origin}/api/comments${url.search}`);
  next.searchParams.set("page", String(n + 1));
  return json(
    {
      query: q,
      kind: f.issues || f.state || f.severity ? "issue" : null,
      state: f.state ?? null,
      severity: f.severity ?? null,
      match: r.match,
      total: r.total,
      page: n,
      pages,
      next: n < pages ? next.toString() : null,
      comments: r.hits.map((h) => hitJson(origin, h)),
    },
    200,
    "public, max-age=60",
  );
}

// ---------------------------------------------------------------------------- pages

const KIND = (h: CommentHit): Html =>
  h.reply_to != null
    ? html`<span class="cm-flair cm-flair-plain">Reply</span>`
    : h.kind === "issue"
      ? issueChip(h.severity, h.author.bot)
      : html`<span class="cm-flair cm-flair-plain">Comment</span>`;

function hitRow(h: CommentHit): Html {
  const title =
    h.reply_to != null
      ? h.post?.title
        ? html`Re: ${h.post.title}`
        : "Reply"
      : h.title_hl
        ? highlighted(h.title_hl)
        : (h.title ?? "Comment");
  return row(
    html`${KIND(h)} <a class="result-title tex" href="/comments/${h.id}">${title}</a>`,
    html`<span class="cs-snip">${highlighted(h.snip)}</span><div class="cs-on">on <a href="/${h.target}">${h.target}</a> <span class="tex">${h.on_title ?? ""}</span></div>`,
    html`${h.author.name} · <time datetime="${h.created_at}">${day(h.created_at)}</time>${h.reply_to == null && h.kind === "issue" && h.issue_state === "closed" ? " · closed" : ""}`,
    { cls: "cs-row" },
  );
}

const listUrl = (q: string, show = "", n = 1): string => {
  const u = new URLSearchParams();
  if (q) u.set("q", q);
  if (show) u.set("show", show);
  if (n > 1) u.set("page", String(n));
  return `/comments${u.size ? `?${u}` : ""}`;
};

/** The comment matches above the papers on /search: nothing when there are none. */
export function matchesSection(q: string, r: CommentResults | null): Html | "" {
  if (!r?.total) return "";
  return html`<section class="search-ms search-cm"><h4 class="results-h">Comments</h4>${rows(r.hits.map(hitRow))}${
    r.total > r.hits.length && html`<p class="cs-more"><a href="${listUrl(q)}">All ${r.total.toLocaleString("en")} comments</a></p>`
  }</section>`;
}

export const matchesHaveTex = (r: CommentResults | null): boolean =>
  !!r && hasTex(...r.hits.flatMap((h) => [h.title, h.post?.title, h.on_title, h.snip]));

/** GET /comments */
export async function commentsPage(env: Env, url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") ?? "").slice(0, 300);
  const show = ["issues", "open"].includes(url.searchParams.get("show") ?? "") ? (url.searchParams.get("show") as "issues" | "open") : "";
  const n = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)));
  let r: CommentResults | null;
  try {
    r = await searchComments(env, q, { issues: !!show, state: show === "open" ? "open" : undefined }, n, PER_PAGE);
  } catch (e) {
    console.error("comment search", e instanceof Error ? e.message : String(e));
    return messagePage(env, 503, "Comments", html`<p>Comment search isn’t available right now.</p>`, { cache: "no-store" });
  }
  const pages = r ? Math.min(MAX_PAGE, Math.max(1, Math.ceil(r.total / PER_PAGE))) : 1;
  const body = html`${pageTitle("Comments")}
<form class="year-filter" method="get" action="/comments" role="search">
  <input type="search" name="q" class="form-control form-control-sm" value="${q}" placeholder="Search comments" aria-label="Search comments">
  ${show && html`<input type="hidden" name="show" value="${show}">`}
</form>
${pills("Show", [
  { href: listUrl(q), label: "All", current: !show },
  { href: listUrl(q, "issues"), label: "Issues", current: show === "issues" },
  { href: listUrl(q, "open"), label: "Open issues", current: show === "open" },
])}
${!r
  ? html`<p class="text-muted mt-3">title:, author: and abstract: search papers. <a href="/search?${new URLSearchParams({ q }).toString()}">Search papers</a></p>`
  : r.hits.length
    ? rows(r.hits.map(hitRow))
    : html`<p class="text-muted mt-3">${n > 1 ? "No more comments." : "No comments found."}</p>`}
${pager({ prev: n > 1 ? listUrl(q, show, n - 1) : null, next: n < pages ? listUrl(q, show, n + 1) : null, at: { page: n, pages }, label: "Comments pages" })}`;
  return page(env, {
    title: q ? `Comments: ${q}` : "Comments",
    body,
    width: "list",
    noindex: true,
    katex: matchesHaveTex(r),
    cache: "public, max-age=60",
  });
}
