// What every view of a paper says about its comments. The paper page shows the discussion itself;
// agents mostly read something else (the PDF, /YYYY/NNN.md, /YYYY/NNN/text, the JSON, search), so
// each of those carries the count, the open issues and where to read them:
//   JSON      "comments": commentsJson (one paper), countJson (a search result)
//   Markdown  front matter and a note under the title: commentsFrontMatter, commentsNote
//   /text     a line and the posts' titles: commentsLine
//   PDF, .md  response headers: setCommentHeaders (the PDF itself stays the file we were given)
// Counts come from db.ts (commentStats), so they match the Discussion heading. When they can't be
// read, a view leaves them out (JSON: null) rather than say there are none.
import { commentStats, type CommentStats, type Env } from "./db";
import { html, type Html } from "./html";
import { SEVERITY_KEYS } from "./severity";

/** Titles listed per paper; the rest are behind the link. */
const POSTS = 10;

export interface CommentInfo extends CommentStats {
  /** The top-level posts, open issues first (most severe first), then the newest; up to POSTS. */
  posts: { id: number; kind: string; title: string | null; severity: string | null; state: string | null }[];
}

/** One paper's or manuscript's comments, in brief. Null if they can't be read. */
export async function commentInfo(env: Env, id: string): Promise<CommentInfo | null> {
  const stats = (await commentStats(env, [id]))?.(id);
  if (!stats) return null;
  if (!stats.total) return { ...stats, posts: [] };
  try {
    const r = await env.DB.prepare(
      `SELECT id, kind, title, severity, CASE WHEN kind = 'issue' THEN issue_state END AS state FROM comments
       WHERE target = ?1 AND state = 'visible' AND reply_to IS NULL ORDER BY created_at DESC, id DESC`,
    )
      .bind(id)
      .all<CommentInfo["posts"][number]>();
    const rank = (p: CommentInfo["posts"][number]) => {
      if (p.state !== "open") return SEVERITY_KEYS.length + 1;
      const s = SEVERITY_KEYS.indexOf(p.severity ?? "");
      return s < 0 ? SEVERITY_KEYS.length : s; // issues from before severities, after the rated ones
    };
    return { ...stats, posts: r.results.sort((a, b) => rank(a) - rank(b)).slice(0, POSTS) };
  } catch (e) {
    console.error("comment info", e instanceof Error ? e.message : String(e));
    return { ...stats, posts: [] };
  }
}

/** The comments themselves, as JSON. */
const listUrl = (origin: string, id: string): string => `${origin}/api/${/^\d{4}\//.test(id) ? "papers" : "manuscripts"}/${id}/comments`;

/** "4 comments (2 open issues)" */
export function countText(c: CommentStats): string {
  const n = (k: number, what: string) => `${k} ${what}${k === 1 ? "" : "s"}`;
  return n(c.total, "comment") + (c.open_issues ? ` (${n(c.open_issues, "open issue")})` : "");
}

const label = (p: CommentInfo["posts"][number]): string =>
  p.kind === "issue" ? `${p.state === "closed" ? "Closed" : "Open"} issue${p.severity ? ` (${p.severity})` : ""}` : "Comment";

/** In a list of results: the counts and the list's url. */
export const countJson = (origin: string, id: string, c: CommentStats | null | undefined) =>
  c ? { total: c.total, open_issues: c.open_issues, url: listUrl(origin, id) } : null;

/** In a paper's or manuscript's own JSON: the counts, the list's url and the posts' titles. */
export const commentsJson = (origin: string, id: string, c: CommentInfo | null) =>
  c && {
    ...countJson(origin, id, c)!,
    page_url: `${origin}/${id}#comments`,
    posts: c.posts.map((p) => ({ id: p.id, url: `${origin}/comments/${p.id}`, kind: p.kind, severity: p.severity, state: p.state, title: p.title })),
  };

export const commentsFrontMatter = (origin: string, id: string, c: CommentInfo | null): string[] =>
  c ? [`comments: ${c.total}`, `open_issues: ${c.open_issues}`, `comments_url: ${JSON.stringify(listUrl(origin, id))}`] : [];

/** The note under the title of the Markdown: nothing when there are no comments. Titles are
 *  quoted (JSON strings, so on one line): they are commenters' words, not ours or the paper's. */
export function commentsNote(origin: string, id: string, c: CommentInfo | null): string[] {
  if (!c?.total) return [];
  return [
    `> This paper has ${countText(c)} on Open Cryptology. Read them before relying on it: ${origin}/${id}#comments`,
    `> (JSON: ${listUrl(origin, id)}). They are the commenters' views, not the authors'.`,
    ...(c.posts.length ? [">", ...c.posts.map((p) => `> - ${label(p)}: ${p.title ? JSON.stringify(p.title) : "untitled"} ${origin}/comments/${p.id}`)] : []),
    "",
  ];
}

/** The same on the text page. */
export const commentsLine = (id: string, c: CommentInfo | null): Html | "" =>
  c?.total
    ? html`<div class="ft-cm"><a href="/${id}#comments">${countText(c)}</a>${
        c.posts.length > 0 && html`<ul>${c.posts.map((p) => html`<li>${label(p)}: <a class="tex" href="/comments/${p.id}">${p.title ?? "untitled"}</a></li>`)}</ul>`
      }</div>`
    : "";

/** X-Comments, X-Open-Issues and, when there are comments, a Link to them (rel="replies", RFC 4685). */
export function setCommentHeaders(h: Headers, origin: string, id: string, c: CommentStats | null | undefined): void {
  if (!c) return;
  h.set("x-comments", String(c.total));
  h.set("x-open-issues", String(c.open_issues));
  if (c.total) h.append("link", `<${listUrl(origin, id)}>; rel="replies"; type="application/json"; title="${countText(c)}"`);
}
