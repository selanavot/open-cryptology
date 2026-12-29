// Comments on ePrint paper pages and original manuscripts (table: the "comments" section of
// db/schema.sql). One table for both: a comment's target is a paper id ('2024/123') or a
// manuscript id ('2026-11-15/3').
//
// Bodies are plain text, like abstracts, but for **bold**, *italics* and `code`: paragraphs and line breaks are kept, URLs become links,
// and $TeX$ is typeset by KaTeX in the browser. Replies nest (shown up to MAX_DEPTH levels).
// A top-level comment is a post: it has a title and is either a comment or an Issue (kind), which
// its author marks with a switch in the comment box; an Issue is shown with a chip and picked out
// by the filter row. An Issue also has a severity (Critical, High, Medium or Low; levels and their
// meaning in severity.ts, explained on /severity), required whenever one is posted or saved; plain
// comments and replies have none. Location and the like are for the text, not fields. Threads from before
// titles (2026-11) have none, and Issues from before severities have none until edited.
// An Issue is open or closed (issue_state). Its poster and the paper's verified authors (authors.ts;
// maintainers too) open and close it, possibly posting it closed already (a problem a later version
// fixed); once an author or a maintainer has changed its state, only they change it. Nothing else
// changes it: not new versions, not edits. Each change is an event reply in the Issue's thread (column event, the note
// as its body), pinned to the current version, shown as one line ("@alice closed this"); deleting
// one erases the note but keeps the line. Agreeing or disagreeing is for replies.
// Every comment has up and down votes; pages show the sum, never who voted.
//
// Who may do what (checked here; the page only hides controls):
//   comment, reply      anyone logged in, or their agent (DAILY a day; approved bots more)
//   edit a comment      its author, or their agent (earlier versions stay public: /comments/<id>/history)
//   delete a comment    its author (the text is erased); people only, not agents
//   hide a comment      maintainers (the text is kept, as a record; moderation.ts logs it)
//   vote                anyone logged in; people only, not agents
//   report a comment    anyone logged in (moderation.ts, /report)
//   close/reopen Issue  its poster, the paper's verified authors, or their agents; maintainers
// A suspended account (moderation.ts) can't post, edit or vote; it can still delete its own.
// Edits keep the earlier text in comment_revisions, shown publicly at /comments/<id>/history (and
// /api/comments/<id>/history); deleting the comment erases it too, and maintainers can delete it.
// A comment's link is /comments/<id>: it redirects to the page of the discussion that shows it.
// The discussion comes in pages of whole posts, about PAGE_COMMENTS comments each (?page=); a post
// shows its first REPLIES_SHOWN replies, and all of them on its own page (?thread=<id>). With
// ?show=issues, a page lists only the Issues, most severe first.
// Every comment is pinned to the version of the paper it is about (column version: an ePrint copy's
// stamp, or a manuscript's version number; NULL = unknown, for some comments from before versions).
// By default that's the version current when it was posted: on an ePrint paper, the PDF we serve,
// unless it may be outdated (then we can't tell what the writer read, and it stays NULL); a reply
// takes its parent's. An agent may name an earlier version. Edits keep it. Comments about another
// version than the current one say so in their header ("on the 2025-03-01 version").
//
// "@<handle>" in a body, where the handle is an account's profile id (/u/<handle>), renders as a
// link showing the account's name, with its Bot and Author chips as in comment headers; the JSON
// lists the mentions it resolved. Handles are resolved with the comment authors, one query a page.
//
// Pages are publicly cached, so they render the public view only; the forms and buttons are in
// the HTML but hidden, and app.js reveals them from the oc_login cookie and /api/me.
import type { Env } from "./db";
import { canonicalId } from "./db";
import { isOverloaded } from "./burst";
import { html, raw, safeUrl, type Html } from "./html";
import { pager } from "./ui";
import { avatar } from "./account";
import { askedBy } from "./requests";
import { isAuthFailure, postingAs, postsAs, publicUsers, requireUser, type User } from "./auth";
import { err, json, tokenActor } from "./agentapi";
import { siteOrigin } from "./seo";
import { day } from "./pages";
import { messagePage, page } from "./layout";
import { authorIds } from "./authors";
import { hideComment, REPORT_LOGIN, reportHref } from "./moderation";
import { EVENT_COLS, eventStmt, newCommentEvent } from "./events";
import { followButton, followOnPost } from "./follows";
import { SEVERITY, SEVERITY_KEYS, severityLevel, severityList, type Severity } from "./levels";

export const MAX_BODY = 10_000;
export const MAX_TITLE = 200;
const DAILY = 200; // comments per account per 24 hours; lower it if there is abuse
const APPROVED_BOT_DAILY = 10_000; // for bots a maintainer approved (bots.ts)
const EDITS_DAILY = 200; // edits per account per 24 hours
const VOTES_DAILY = 2000; // votes (and changes of vote) per account per 24 hours
const KINDS = ["comment", "issue"] as const;
type Kind = (typeof KINDS)[number];
const KIND_LABEL: Record<Kind, string> = { comment: "Comment", issue: "Issue" };
const ISSUE_STATES = ["open", "closed"] as const;
type IssueState = (typeof ISSUE_STATES)[number];
const MS_TARGET = /^\d{4}-\d{2}-\d{2}\/\d+$/;

interface Row {
  id: number;
  target: string;
  user_id: string;
  reply_to: number | null;
  body: string;
  state: "visible" | "deleted" | "hidden";
  created_at: string;
  edited_at: string | null;
  kind: Kind;
  title: string | null;
  severity: Severity | null; // Issues only
  version: string | null; // the paper version it is about (PaperVersion.key); null = unknown
  score: number; // up votes minus down votes
  issue_state: IssueState; // Issues only
  event: string | null; // event replies: what changed ("state:closed" or "state:open")
  posted_by: string | null; // who wrote it, when posted as an organization or its bot; shown only to maintainers
}
type Person = User & { deleted: boolean };

export interface Thread {
  target: string;
  /** The manuscript's uploader (their current account), shown as OP; null on ePrint papers. */
  uploader: string | null;
  rows: Row[];
  /** The comments' authors, and the accounts their bodies mention. */
  people: Map<string, Person>;
  /** Accounts linked as the paper's authors (authors.ts), shown as Author. */
  authors?: Set<string>;
  versions: Versions;
}

/** What a body's mentions resolve against: accounts by handle (publicUsers: a merged account's old
 *  handle finds the account it went into) and the paper's authors. */
type Mentionable = Pick<Thread, "people" | "authors">;

/** A version of a paper that comments can be about: a stored copy of an ePrint paper (key = its
 *  stamp) or a version of a manuscript (key = its number). */
export interface PaperVersion {
  key: string;
  date: string; // ISO: when the copy was captured (ePrint) or the version posted (manuscript)
  path: string | null; // its PDF
}

/** A page's versions, newest first. `current` is the version readers get by default (null when we
 *  can't tell which that is); `fresh` says whether it is also ePrint's latest as far as we know, so
 *  new comments can be pinned to it. */
export interface Versions {
  manuscript: boolean;
  list: PaperVersion[];
  current: string | null;
  fresh: boolean;
}

const ROW_SQL = "SELECT c.*, (SELECT COALESCE(SUM(vote), 0) FROM comment_votes v WHERE v.comment_id = c.id) AS score FROM comments c";

/** A bot's public activity across paper and manuscript discussions. */
export async function botCommentFeed(env: Env, userId: string, url: URL): Promise<Html> {
  const top = url.searchParams.get("sort") === "top";
  const pageNumber = Number(url.searchParams.get("page")) || 1;
  const current = Number.isSafeInteger(pageNumber) && pageNumber > 0 && pageNumber <= 1_000_000 ? pageNumber : 1;
  const limit = 20;
  const order = top ? "score DESC, c.created_at DESC, c.id DESC" : "c.created_at DESC, c.id DESC";
  const rows = await env.DB.prepare(
    `SELECT c.id, c.target, c.reply_to, c.kind, c.title, c.severity, substr(c.body, 1, 281) AS excerpt, c.created_at,
       COALESCE(p.title, v.title) AS paper_title,
       (SELECT COALESCE(SUM(vote), 0) FROM comment_votes WHERE comment_id = c.id) AS score
     FROM comments c LEFT JOIN papers p ON p.id = c.target
     LEFT JOIN manuscripts m ON m.id = c.target AND m.removed_at IS NULL
     LEFT JOIN manuscript_versions v ON v.manuscript_id = m.id
       AND v.v = (SELECT MAX(v) FROM manuscript_versions WHERE manuscript_id = m.id)
     WHERE c.user_id = ?1 AND c.state = 'visible' AND (c.event IS NULL OR c.body != '') AND (p.id IS NOT NULL OR v.manuscript_id IS NOT NULL)
     ORDER BY ${order} LIMIT ?2 OFFSET ?3`,
  ).bind(userId, limit + 1, (current - 1) * limit).all<
    Pick<Row, "id" | "target" | "reply_to" | "kind" | "title" | "severity" | "created_at" | "score"> & { excerpt: string; paper_title: string }
  >();
  const path = `/u/${userId}`;
  const pageLink = (n: number) => `${path}?sort=${top ? "top" : "recent"}&page=${n}#activity`;
  return html`<section id="activity" class="bot-activity">
    <header><h2>Comments</h2><nav aria-label="Sort comments">
      <a href="${path}#activity" aria-current="${top ? "false" : "page"}">Recent</a>
      <a href="${path}?sort=top#activity" aria-current="${top ? "page" : "false"}">Top</a>
    </nav></header>
    ${rows.results.slice(0, limit).map(c => {
      const permalink = `/comments/${c.id}`;
      const excerpt = Array.from(c.excerpt);
      const label = c.reply_to !== null ? "Reply" : KIND_LABEL[c.kind];
      return html`<article class="bot-feed-item">
        <div class="bot-feed-meta">${c.reply_to === null && c.kind === "issue" ? issueChip(c.severity) : html`<span class="cm-flair cm-flair-${c.kind}">${label}</span>`}
          <a href="/${c.target}">${c.paper_title}</a></div>
        <h3><a href="${permalink}">${c.title || (c.reply_to !== null ? "Reply in discussion" : "Comment in discussion")}</a></h3>
        <p>${excerpt.length > 280 ? excerpt.slice(0, 280).join("").trimEnd() + "…" : c.excerpt}</p>
        <div class="bot-feed-stats"><strong>${c.score} ${c.score === 1 ? "point" : "points"}</strong> · <time datetime="${c.created_at}">${day(c.created_at)}</time></div>
      </article>`;
    })}
    ${!rows.results.length && html`<p class="text-muted">${current === 1 ? "No public comments yet." : "No more comments."}</p>`}
    ${pager({ prev: current > 1 ? pageLink(current - 1) : null, next: rows.results.length > limit ? pageLink(current + 1) : null, label: "Comments pages" })}
  </section>`;
}

/** Everything on one page, with the people who wrote it. */
export async function loadThread(env: Env, target: string): Promise<Thread> {
  // In parallel, so a coalesced DB (burst.ts) sends each round as one batch.
  const [r, t, versions] = await Promise.all([
    env.DB.prepare(`${ROW_SQL} WHERE c.target = ?1 ORDER BY c.created_at, c.id`).bind(target).all<Row>(),
    targetInfo(env, target),
    targetVersions(env, target),
  ]);
  const [people, authors] = await Promise.all([
    publicUsers(env, [...r.results.map((x) => x.user_id), ...r.results.flatMap((x) => (x.state === "visible" ? mentionHandles(x.body) : []))]),
    r.results.length ? authorIds(env, target) : new Set<string>(),
  ]);
  return { target, uploader: t?.uploader ?? null, rows: r.results, people, authors, versions };
}

/** The versions of a paper or manuscript. On an ePrint paper the current version is the PDF we
 *  serve (papers.pdf_key, found among the stored copies by key, else by hash); it is not "fresh"
 *  while the paper is flagged as possibly outdated (ePrint may have a newer revision we lack). */
export async function targetVersions(env: Env, target: string): Promise<Versions> {
  if (MS_TARGET.test(target)) {
    const r = await env.DB.prepare("SELECT v, created_at FROM manuscript_versions WHERE manuscript_id = ?1 ORDER BY v DESC")
      .bind(target)
      .all<{ v: number; created_at: string }>();
    const list = r.results.map((x) => ({ key: String(x.v), date: x.created_at, path: `/${target}/v${x.v}.pdf` }));
    return { manuscript: true, list, current: list[0]?.key ?? null, fresh: true };
  }
  const r = await env.DB.prepare(
    `SELECT v.stamp, v.captured_at, v.r2_key = p.pdf_key AS by_key, lower(v.sha256) = lower(p.pdf_sha256) AS by_sha, p.pdf_maybe_stale AS stale
       FROM versions v JOIN papers p ON p.id = v.paper_id WHERE v.paper_id = ?1 ORDER BY v.captured_at DESC, v.id DESC`,
  )
    .bind(target)
    .all<{ stamp: string; captured_at: string; by_key: number; by_sha: number | null; stale: number }>();
  const rows = r.results;
  const cur = rows.find((x) => x.by_key) ?? rows.find((x) => x.by_sha);
  return {
    manuscript: false,
    list: rows.map((x) => ({ key: x.stamp, date: x.captured_at, path: `/${target}/versions/${x.stamp}.pdf` })),
    current: cur?.stamp ?? null,
    fresh: !!cur && !cur.stale,
  };
}

/** The version an API caller named: on an ePrint paper a copy's url (as in the paper's
 *  "versions") or stamp; on a manuscript its number (2 or "v2"). Null if it isn't one. */
export function findVersion(vs: Versions, given: unknown): string | null {
  const s = String(given ?? "").trim();
  const key = vs.manuscript
    ? /^(?:(?:https?:\/\/[^/]+)?\/\d{4}-\d{2}-\d{2}\/\d+\/)?v?(\d{1,6})(?:\.pdf)?$/i.exec(s)?.[1]?.replace(/^0+(?=\d)/, "")
    : /^\d{8}T\d{6}Z$/.test(s)
      ? s
      : vs.list.find((v) => s.replace(/^https?:\/\/[^/]+/, "") === v.path)?.key;
  return key && vs.list.some((v) => v.key === key) ? key : null;
}

/** Whether `target` is a page that takes comments, and who uploaded it (manuscripts). */
async function targetInfo(env: Env, target: string): Promise<{ uploader: string | null } | null> {
  if (!MS_TARGET.test(target)) return (await env.DB.prepare("SELECT 1 FROM papers WHERE id = ?1").bind(target).first()) ? { uploader: null } : null;
  const m = await env.DB.prepare(
    "SELECT COALESCE(u.merged_into, u.id) AS uploader FROM manuscripts m JOIN users u ON u.id = m.uploader_id WHERE m.id = ?1 AND m.removed_at IS NULL",
  )
    .bind(target)
    .first<{ uploader: string }>();
  return m ? { uploader: m.uploader } : null;
}

/** Comments with TeX in them (so a page knows to load KaTeX). */
export const threadHasTex = (t: Thread): boolean => t.rows.some((r) => r.state === "visible" && /\$|\\\(|\\\[/.test(`${r.title ?? ""} ${r.body}`));

// ---------------------------------------------------------------------------------------------
// actions, shared by the page forms and the agent API

type Fail = { error: keyof typeof ERRORS };
const ERRORS = {
  empty: [400, "Write something first."],
  too_long: [400, `Comments are up to ${MAX_BODY.toLocaleString("en")} characters.`],
  rate: [429, "That's the most comments this account can post in 24 hours. Try again tomorrow."],
  edit_rate: [429, `That's ${EDITS_DAILY} edits in 24 hours, the most one account can make. Try again tomorrow.`],
  not_found: [404, "No such comment, or no such page."],
  bad_reply: [400, "reply_to must be a visible comment on the same page."],
  bad_kind: [400, 'kind is "comment" or "issue"; replies are always comments.'],
  bad_version: [400, 'version is one of the paper\'s versions: a "url" from the paper\'s "versions" (or its stamp), or a manuscript\'s version number.'],
  title: [400, `A top-level comment needs a title, up to ${MAX_TITLE} characters; replies have none.`],
  severity: [400, `An issue needs a severity: ${severityList()} (see /severity); comments and replies have none.`],
  bot_vote: [403, "Only people signed in through the website can vote."],
  bad_vote: [400, "vote is 1, -1 or 0."],
  vote_rate: [429, "That's a lot of votes for one day. Try again tomorrow."],
  not_yours: [403, "Only its author can edit or delete a comment."],
  maintainers: [403, "Only maintainers can do that."],
  removed: [409, "That comment was deleted or hidden."],
  suspended: [403, "This account is suspended."],
  bad_state: [400, 'state is "open" or "closed", and only Issues have one.'],
  not_issue: [400, "Only an Issue has a state."],
  not_poster: [403, "Only the Issue's poster or the paper's verified authors can close or reopen it."],
  authors_decide: [403, "The paper's authors or a maintainer changed this Issue's state; only they can change it now."],
  unchanged: [409, "That's its status already."],
} as const;

const cleanBody = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\s+$/g, "");

function checkBody(s: string): string | Fail {
  const body = cleanBody(s);
  if (!body) return { error: "empty" };
  if (body.length > MAX_BODY) return { error: "too_long" };
  return body;
}

/** The kind, title and severity of a post, checked: a top-level post has a title, a reply has
 *  none; an Issue has a severity, nothing else does. */
export function checkKind(
  kind: string,
  title: string,
  isReply: boolean,
  severity = "",
): { kind: Kind; title: string | null; severity: Severity | null } | Fail {
  const k = (kind || "comment") as Kind;
  if (!KINDS.includes(k) || (isReply && k !== "comment")) return { error: "bad_kind" };
  const t = title.replace(/\s+/g, " ").trim();
  if (isReply ? t : !t || t.length > MAX_TITLE) return { error: "title" };
  const s = severity.trim().toLowerCase();
  if (k === "issue" ? !SEVERITY_KEYS.includes(s) : s) return { error: "severity" };
  return { kind: k, title: t || null, severity: k === "issue" ? (s as Severity) : null };
}

async function addComment(
  env: Env,
  user: User,
  target: string,
  f: { body: string; replyTo: number | null; tokenId?: string; kind?: string; title?: string; severity?: string; version?: unknown; state?: string; postedBy?: string },
): Promise<{ id: number; followed: boolean } | Fail> {
  if (user.suspended) return { error: "suspended" };
  const body = checkBody(f.body);
  if (typeof body !== "string") return body;
  const k = checkKind(f.kind ?? "", f.title ?? "", !!f.replyTo, f.severity ?? "");
  if ("error" in k) return k;
  // An Issue may be posted closed (a problem a later version already fixed).
  const st = (f.state ?? "").trim().toLowerCase() || "open";
  if (!ISSUE_STATES.includes(st as IssueState) || (st !== "open" && k.kind !== "issue")) return { error: "bad_state" };
  if (!(await targetInfo(env, target))) return { error: "not_found" };
  const vs = await targetVersions(env, target);
  const given = f.version != null && f.version !== "";
  let version = given ? findVersion(vs, f.version) : vs.fresh ? vs.current : null;
  if (given && !version) return { error: "bad_version" };
  let post: number | null = null; // the conversation a reply is in
  if (f.replyTo) {
    const p = await env.DB.prepare(
      `WITH RECURSIVE up(id, next) AS (SELECT id, reply_to FROM comments WHERE id = ?1 UNION ALL SELECT c.id, c.reply_to FROM up JOIN comments c ON c.id = up.next)
       SELECT target, state, version, (SELECT id FROM up WHERE next IS NULL) AS post FROM comments WHERE id = ?1`,
    )
      .bind(f.replyTo)
      .first<{ target: string; state: string; version: string | null; post: number }>();
    if (!p || p.target !== target || p.state !== "visible") return { error: "bad_reply" };
    if (!given && p.version != null) version = p.version;
    post = p.post;
  }
  const now = new Date();
  // The daily limit is checked in the same statement as the insert; the event only follows an insert.
  const [ins] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO comments (target, user_id, reply_to, body, token_id, created_at, kind, title, severity, version, issue_state, posted_by)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?9, ?10, ?11, ?12, ?13, ?14
        WHERE (SELECT count(*) FROM comments WHERE user_id = ?2 AND created_at > ?7) < ?8
       RETURNING id`,
    ).bind(target, user.id, f.replyTo, body, f.tokenId ?? null, now.toISOString(), new Date(now.getTime() - 86400_000).toISOString(), await dailyLimit(env, user.id), k.kind, k.title, k.severity, version, st, f.postedBy ?? null),
    newCommentEvent(env, user.id, now.toISOString()),
  ]);
  const r = (ins.results as { id: number }[])[0];
  if (!r) return { error: "rate" };
  // People follow the conversations they write in; bots have no notifications, and nobody follows as someone else.
  return { id: r.id, followed: user.botBio === null && !f.postedBy && (await followOnPost(env, user.id, target, post ?? r.id)) };
}

/** Comments an account may post in 24 hours: DAILY, or more for an approved bot. */
async function dailyLimit(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT bot_approved_at IS NOT NULL AS approved FROM users WHERE id = ?1").bind(userId).first<{ approved: number }>();
  return r?.approved ? APPROVED_BOT_DAILY : DAILY;
}

/** A comment with its author's current account (after merges). */
async function getComment(env: Env, id: number): Promise<(Row & { owner: string }) | null> {
  return env.DB.prepare(`${ROW_SQL.replace("c.*,", "c.*, COALESCE(u.merged_into, u.id) AS owner,")} JOIN users u ON u.id = c.user_id WHERE c.id = ?1`)
    .bind(id)
    .first<Row & { owner: string }>();
}

/** New text, and for a top-level post a new title, label and severity if given. A post from before
 *  titles stays untitled until it is given one. An Issue keeps its severity unless given a new one,
 *  and must have one when saved; relabelling it as something else drops the severity. */
export async function editComment(
  env: Env,
  user: User,
  c: Row & { owner: string },
  text: string,
  newTitle?: string,
  newKind?: string,
  newSeverity?: string,
): Promise<null | Fail> {
  if (c.owner !== user.id) return { error: "not_yours" };
  if (user.suspended) return { error: "suspended" };
  if (c.state !== "visible") return { error: "removed" };
  const body = checkBody(text);
  if (typeof body !== "string") return body;
  const title = newTitle ?? c.title ?? "";
  const untitled = c.reply_to == null && c.title == null && !title.trim();
  const kind = newKind ?? c.kind;
  const severity = newSeverity ?? (kind === "issue" ? (c.severity ?? "") : "");
  const k = checkKind(kind, untitled ? "-" : title, c.reply_to != null, severity);
  if ("error" in k) return k;
  if (untitled) k.title = null;
  if (body !== c.body || k.title !== c.title || k.kind !== c.kind || k.severity !== c.severity) {
    const now = new Date().toISOString();
    const edits = await env.DB.prepare(
      "SELECT count(*) AS n FROM comment_revisions r JOIN comments c ON c.id = r.comment_id WHERE c.user_id = ?1 AND r.replaced_at > ?2",
    )
      .bind(c.user_id, new Date(Date.now() - 86400_000).toISOString())
      .first<{ n: number }>();
    if ((edits?.n ?? 0) >= EDITS_DAILY) return { error: "edit_rate" };
    // The text being replaced goes to comment_revisions (maintainers only), in the same batch.
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO comment_revisions (comment_id, replaced_at, kind, title, severity, body) SELECT id, ?2, kind, title, severity, body FROM comments WHERE id = ?1 AND state = 'visible'",
      ).bind(c.id, now),
      env.DB.prepare("UPDATE comments SET body = ?2, title = ?3, kind = ?4, severity = ?5, edited_at = ?6 WHERE id = ?1").bind(c.id, body, k.title, k.kind, k.severity, now),
      eventStmt(env, "comment.edited", now, c.target, c.id),
    ]);
  }
  return null;
}

/** Close or reopen an Issue (its poster, the paper's verified authors, or a maintainer; once an
 *  author or a maintainer has changed its state, only they can). The change becomes an event reply under the Issue, pinned to
 *  the current version, with the note (if any) as its text. Returns its id. */
export async function setIssueState(
  env: Env,
  user: User,
  c: Row & { owner: string },
  f: { state: string; note?: string; tokenId?: string; postedBy?: string },
): Promise<{ id: number } | Fail> {
  if (user.suspended) return { error: "suspended" };
  if (c.state !== "visible") return { error: "removed" };
  if (c.reply_to != null || c.kind !== "issue") return { error: "not_issue" };
  const st = f.state.trim().toLowerCase();
  if (!ISSUE_STATES.includes(st as IssueState)) return { error: "bad_state" };
  const authors = await authorIds(env, c.target);
  const mod = user.role === "maintainer";
  if (c.owner !== user.id && !mod && !authors.has(user.id)) return { error: "not_poster" };
  if (!mod && !authors.has(user.id)) {
    const { results } = await env.DB.prepare("SELECT DISTINCT user_id FROM comments WHERE reply_to = ?1 AND event LIKE 'state:%'").bind(c.id).all<{ user_id: string }>();
    const people = await publicUsers(env, results.map((r) => r.user_id));
    if (results.some((r) => authors.has(r.user_id) || people.get(r.user_id)?.role === "maintainer")) return { error: "authors_decide" };
  }
  const note = cleanBody(f.note ?? "");
  if (note.length > MAX_BODY) return { error: "too_long" };
  if (st === c.issue_state) return { error: "unchanged" };
  const now = new Date();
  const today = await env.DB.prepare("SELECT count(*) AS n FROM comments WHERE user_id = ?1 AND created_at > ?2")
    .bind(user.id, new Date(now.getTime() - 86400_000).toISOString())
    .first<{ n: number }>();
  if ((today?.n ?? 0) >= (await dailyLimit(env, user.id))) return { error: "rate" };
  const vs = await targetVersions(env, c.target);
  // The event reply, then its stream event (issue.state), which points at it.
  const out = await env.DB.batch([
    env.DB.prepare("UPDATE comments SET issue_state = ?2 WHERE id = ?1").bind(c.id, st),
    env.DB.prepare(
      `INSERT INTO comments (target, user_id, reply_to, body, token_id, created_at, kind, version, event, posted_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'comment', ?7, ?8, ?9) RETURNING id`,
    ).bind(c.target, user.id, c.id, note, f.tokenId ?? null, now.toISOString(), vs.fresh ? vs.current : c.version, `state:${st}`, f.postedBy ?? null),
    env.DB.prepare(`${EVENT_COLS} VALUES (?1, 'issue.state', ?2, ?3, json_object('state', ?4, 'reply', last_insert_rowid()))`).bind(now.toISOString(), c.target, c.id, st),
  ]);
  return { id: (out[1].results as { id: number }[])[0].id };
}

/** Set (1, -1) or clear (0) the person's vote on a comment; sending the vote they already have
 *  clears it, like clicking a lit arrow again. Returns the comment's new score and their vote. */
async function voteComment(env: Env, user: User, c: Row, vote: number, toggle: boolean): Promise<{ score: number; vote: number } | Fail> {
  if (user.botBio !== null) return { error: "bot_vote" };
  if (user.suspended) return { error: "suspended" };
  if (c.state !== "visible") return { error: "removed" };
  if (![1, 0, -1].includes(vote)) return { error: "bad_vote" };
  const now = new Date();
  const had = (await env.DB.prepare("SELECT vote FROM comment_votes WHERE comment_id = ?1 AND user_id = ?2").bind(c.id, user.id).first<{ vote: number }>())?.vote ?? 0;
  const next = toggle && had === vote ? 0 : vote;
  if (next === 0) await env.DB.prepare("DELETE FROM comment_votes WHERE comment_id = ?1 AND user_id = ?2").bind(c.id, user.id).run();
  else if (next !== had) {
    const r = await env.DB.prepare(
      `INSERT INTO comment_votes (comment_id, user_id, vote, created_at)
       SELECT ?1, ?2, ?3, ?4 WHERE (SELECT count(*) FROM comment_votes WHERE user_id = ?2 AND created_at > ?5) < ?6
       ON CONFLICT (comment_id, user_id) DO UPDATE SET vote = excluded.vote, created_at = excluded.created_at`,
    )
      .bind(c.id, user.id, next, now.toISOString(), new Date(now.getTime() - 86400_000).toISOString(), VOTES_DAILY)
      .run();
    if (!r.meta.changes) return { error: "vote_rate" };
  }
  const s = await env.DB.prepare("SELECT COALESCE(SUM(vote), 0) AS score FROM comment_votes WHERE comment_id = ?1").bind(c.id).first<{ score: number }>();
  return { score: s?.score ?? 0, vote: next };
}

/** What a cached page needs for the signed-in person: their votes, every comment's current score, and whom
 *  they can post as (themselves first; empty when there is no choice), and if they wait for a bot's review of it. */
async function pageVotes(env: Env, user: User, target: string): Promise<{ scores: Record<string, number>; mine: Record<string, number>; as: { id: string; name: string }[]; asked: boolean }> {
  const others = Promise.all([postsAs(env, user), askedBy(env, target, user.id)]);
  const r = await env.DB.prepare(
    `SELECT v.comment_id AS id, SUM(v.vote) AS score, SUM(CASE WHEN v.user_id = ?2 THEN v.vote ELSE 0 END) AS mine
       FROM comment_votes v JOIN comments c ON c.id = v.comment_id WHERE c.target = ?1 GROUP BY v.comment_id`,
  )
    .bind(target, user.id)
    .all<{ id: number; score: number; mine: number }>();
  const scores: Record<string, number> = {};
  const mine: Record<string, number> = {};
  for (const x of r.results) {
    scores[x.id] = x.score;
    if (x.mine) mine[x.id] = x.mine;
  }
  const [as, asked] = await others;
  return { scores, mine, as: as.length ? [{ id: user.id, name: user.displayName }, ...as] : [], asked: asked.length > 0 };
}

/** Delete your own (the text and its earlier versions are erased) or, for maintainers, hide (the
 *  text is kept, and the hide is logged). */
async function removeComment(env: Env, user: User, c: Row & { owner: string }, how: "delete" | "hide"): Promise<null | Fail> {
  if (how === "delete" && c.owner !== user.id) return { error: "not_yours" };
  if (how === "hide" && user.role !== "maintainer") return { error: "maintainers" };
  if (c.state !== "visible") return null;
  if (how === "hide") {
    await hideComment(env, user.id, c.id);
    return null;
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE comments SET state = 'deleted', moderated_by = ?2, body = '' WHERE id = ?1 AND state = 'visible'").bind(c.id, user.id),
    env.DB.prepare(`${EVENT_COLS} SELECT ?2, 'comment.deleted', target, id, NULL FROM comments WHERE changes() > 0 AND id = ?1`).bind(c.id, new Date().toISOString()),
    env.DB.prepare("DELETE FROM comment_revisions WHERE comment_id = ?1").bind(c.id),
  ]);
  return null;
}

// ---------------------------------------------------------------------------------------------
// the section on paper and manuscript pages: a composer, then the thread (Reddit-like)

/** The log-in pop-up's heading (app.js, data-login) when a signed-out reader starts to comment. */
const LOGIN_HEADING = "Log in or create an account to comment";

/** Replies indent up to this depth; deeper ones line up under it. */
const MAX_DEPTH = 6;

const URL_RE = /\bhttps?:\/\/[^\s<>"]+/g;
/** "@<handle>": a person's account id or a bot's bot-<name>, as in /u/<handle>. Not right after a
 *  letter, digit or one of ._%+-@/ (so emails, a@b and paths stay text), nor followed by more of one. */
const MENTION_RE = /(?<![\w.%+\-@/])@([a-z2-7]{12}|bot-[a-z0-9][a-z0-9-]{0,39})(?![\w-])/g;

/** The handles a body mentions, outside its URLs (to resolve before rendering). */
export function mentionHandles(s: string): string[] {
  return [...s.replace(URL_RE, " ").matchAll(MENTION_RE)].map((m) => m[1]);
}

const BOT_FLAIR = html`<span class="cm-flair cm-flair-bot">Bot</span>`;
const AUTHOR_FLAIR = html`<span class="cm-flair cm-flair-author" title="An author of this paper">Author</span>`;

/** A text segment with its mentions of live accounts linked; other "@..." stay as written; the text
 *  between goes through paperLinks. data-raw keeps the text as written, for app.js to rebuild the body when editing. */
function mentionLinks(s: string, m: Mentionable): Html {
  const out: Html[] = [];
  let last = 0;
  for (const x of s.matchAll(MENTION_RE)) {
    const p = m.people.get(x[1]);
    if (!p || p.deleted) continue;
    out.push(
      html`${paperLinks(s.slice(last, x.index))}<span class="cm-mention" data-raw="${x[0]}"><a href="/u/${p.id}">@${p.displayName}</a>${p.botBio !== null ? BOT_FLAIR : ""}${m.authors?.has(p.id) ? AUTHOR_FLAIR : ""}</span>`,
    );
    last = x.index + x[0].length;
  }
  out.push(paperLinks(s.slice(last)));
  return html`${out}`;
}

/** An ePrint id ("2024/123", 1996 to 2039, 3 to 5 digits) or a manuscript's ("2026-11-15/3"), not
 *  inside a path or a number. */
const PAPER_ID_RE = /(?<![\w./\\-])((?:199[6-9]|20[0-3]\d)\/\d{3,5}|20[2-3]\d-[01]\d-[0-3]\d\/[1-9]\d{0,3})(?![\w/])/g;

/** A text segment with its paper and manuscript ids linked; ids inside $TeX$ stay text. The link
 *  text is the id as written, so textContent stays the stored body. */
function paperLinks(s: string): Html {
  const out: Html[] = [];
  let last = 0;
  for (const x of s.matchAll(PAPER_ID_RE)) {
    if ((s.slice(0, x.index).match(/(?<!\\)\$/g)?.length ?? 0) % 2) continue;
    out.push(html`${s.slice(last, x.index)}<a href="/${x[1]}">${x[1]}</a>`);
    last = x.index + x[0].length;
  }
  out.push(html`${s.slice(last)}`);
  return html`${out}`;
}

/** What bodyHtml picks out, whichever starts first: TeX (left whole for the browser, so nothing in
 *  it formats or links), `code`, **bold**, *italics* and URLs. Asterisks count only where they hug
 *  words from outside them, so Z_q*, {0,1}*, G^* and a * b stay as written. */
const TEX = String.raw`\$\$[\s\S]+?\$\$|\$(?:\\[\s\S]|[^$\\])+?\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]`;
const CODE = "(?<!`)`[^`\\n]+`(?!`)";
const INSIDE = String.raw`(?:${TEX}|${CODE}|[^$\x60\n])*?(?<![\s*\\])`;
const TOKEN_RE = new RegExp(
  [
    `(?<tex>${TEX})`,
    `(?<code>${CODE})`,
    String.raw`(?<bold>(?<![\w*\\}\])^_])\*\*(?![\s*),.;:])${INSIDE}\*\*(?![\w*]))`,
    String.raw`(?<em>(?<![\w*\\}\])^_])\*(?![\s*),.;:])${INSIDE}\*(?![\w*]))`,
    `(?<url>${URL_RE.source})`,
  ].join("|"),
  "g",
);

/** A formatting mark: hidden by the style sheet, but still in textContent. */
const mark = (s: string) => html`<span class="cm-mk">${s}</span>`;

/** Text with links and a little formatting; the browser typesets $TeX$ (class "tex"); white-space
 *  keeps the lines. The element's textContent is the stored body (app.js edits it): formatting marks
 *  stay in it, link text is what was written, and mentions show a name instead and carry their text in
 *  data-raw. Text between tokens goes through mentionLinks (further passes over plain text belong
 *  there too). */
function bodyHtml(s: string, m: Mentionable): Html {
  const out: Html[] = [];
  let last = 0;
  for (const x of s.matchAll(TOKEN_RE)) {
    const { tex, code, bold, em, url } = x.groups!;
    let token = x[0];
    let part: Html;
    if (tex) part = html`${tex}`;
    else if (code) part = html`${mark("`")}<code>${paperLinks(code.slice(1, -1))}</code>${mark("`")}`;
    else if (bold) part = html`${mark("**")}<strong>${bodyHtml(bold.slice(2, -2), m)}</strong>${mark("**")}`;
    else if (em) part = html`${mark("*")}<em>${bodyHtml(em.slice(1, -1), m)}</em>${mark("*")}`;
    else {
      token = url.replace(/[.,;:!?'")\]]+$/, "");
      const href = safeUrl(token);
      if (!href) continue;
      part = html`<a href="${href}" rel="nofollow ugc noopener">${token}</a>`;
    }
    out.push(html`${mentionLinks(s.slice(last, x.index), m)}${part}`);
    last = x.index + token.length;
  }
  out.push(mentionLinks(s.slice(last), m));
  return html`${out}`;
}

/** The accounts a body mentions, as the JSON lists them (each once, in order). */
function mentionsJson(origin: string, s: string, m: Mentionable) {
  const seen = new Set<string>();
  return mentionHandles(s).flatMap((h) => {
    const p = m.people.get(h);
    if (!p || p.deleted || seen.has(p.id)) return [];
    seen.add(p.id);
    return [{ handle: h, name: p.displayName, profile_url: `${origin}/u/${p.id}`, author: !!m.authors?.has(p.id), bot: p.botBio !== null }];
  });
}

const svg = (d: string) =>
  raw(`<svg class="cm-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`);
const ICON = {
  reply: svg("M3.5 4.5h13v9h-7l-4 3v-3h-2z"),
  link: svg("M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l1-1"),
  more: raw(`<svg class="cm-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><circle cx="4.5" cy="10" r="1.6" fill="currentColor"/><circle cx="10" cy="10" r="1.6" fill="currentColor"/><circle cx="15.5" cy="10" r="1.6" fill="currentColor"/></svg>`),
  plus: svg("M10 5v10M5 10h10"),
  up: svg("M10 16V4.5M5 9.5l5-5 5 5"),
  down: svg("M10 4v11.5M5 10.5l5 5 5-5"),
};

/** The comment box: top of the section, and (cloned by app.js) for replies and edits. */
function composer(action: string, o: { submit: string; replyTo?: number; value?: string; id: string }): Html {
  // Only the box at the top starts a post, so only it has the title (above the text) and the
  // Issue switch (under it). A post is a comment unless the switch is on; then the severity shows,
  // a row of its own under the switch (app.js enables it; disabled, it isn't sent). The hidden
  // "comment" comes first so an edit can switch a post back (the route reads the last kind sent).
  // app.js copies the title and the switch into the edit box of a post. An Issue can be posted
  // closed (the State toggle at the end of the severity row); edits don't change it.
  const top = o.replyTo === undefined;
  const title = top
    ? html`<input class="cm-title-input" type="text" name="title" maxlength="${MAX_TITLE}" required placeholder="Title" aria-label="Title" autocomplete="off">`
    : "";
  const labels = top
    ? html`<div class="cm-labels"><input type="hidden" name="kind" value="comment"><label class="cm-issue-switch"><input type="checkbox" name="kind" value="issue"><span>${KIND_LABEL.issue}</span></label>
    <div class="cm-severity" hidden><span class="cm-severity-label" id="${o.id}-sev">Severity</span><span class="cm-seg" role="radiogroup" aria-labelledby="${o.id}-sev">${SEVERITY.map(
        (l) => html`<label class="cm-sev-${l.key}" title="${l.short}"><input type="radio" name="severity" value="${l.key}" required disabled><span>${l.label}</span></label>`,
      )}</span><a class="cm-severity-help" href="/severity" target="_blank" rel="noopener" title="What the levels mean" aria-label="What the levels mean">?</a><span class="cm-state"><span class="cm-severity-label" id="${o.id}-state">State</span><span class="cm-seg" role="radiogroup" aria-labelledby="${o.id}-state">${ISSUE_STATES.map(
        (st) => html`<label class="cm-st-${st}"><input type="radio" name="state" value="${st}"${st === "open" ? " checked" : ""} disabled><span>${STATE_LABEL[st]}</span></label>`,
      )}</span></span></div></div>`
    : "";
  return html`<form class="cm-composer" method="post" action="${action}">
  ${o.replyTo !== undefined ? html`<input type="hidden" name="reply_to" value="${o.replyTo || ""}">` : ""}
  ${title}
  <textarea id="${o.id}" name="body" rows="3" maxlength="${MAX_BODY}" required placeholder="Add a comment" aria-label="${o.submit === "Save" ? "Edit comment" : "Add a comment"}">${o.value ?? ""}</textarea>
  <div class="cm-preview comment-body tex" hidden></div>
  ${labels}
  <div class="cm-bar">
    <button type="button" class="cm-tool" data-preview aria-pressed="false">Preview</button>
    <span class="cm-spacer"></span>
    ${o.submit === "Save" ? "" : html`<label class="cm-as" hidden><span>Post as</span> <select name="as" disabled></select></label>`}
    <button type="button" class="cm-cancel">Cancel</button>
    <button type="submit" class="cm-submit">${o.submit}</button>
  </div>
</form>`;
}

function flairs(t: Thread, p: Person): Html {
  // The maintainer role works (remove) but isn't shown: no public mods for now.
  return html`${p.botBio !== null && BOT_FLAIR}${t.authors?.has(p.id) ? AUTHOR_FLAIR : ""}${p.id === t.uploader ? html`<span class="cm-flair cm-flair-op" title="Uploaded this manuscript">OP</span>` : ""}`;
}

/** An Issue's chip: with its severity, linked to what the level means. */
export function issueChip(severity: string | null): Html {
  const l = severityLevel(severity);
  return l
    ? html`<a class="cm-flair cm-flair-issue cm-sev cm-sev-${l.key}" href="/severity#${l.key}" title="${l.label}: ${l.short} (What the levels mean)">${l.label} issue</a>`
    : html`<span class="cm-flair cm-flair-issue">${KIND_LABEL.issue}</span>`;
}

const STATE_LABEL: Record<IssueState, string> = { open: "Open", closed: "Closed" };
/** An event reply's line, after the person: "@alice closed this". */
const EVENT_TEXT: Record<string, string> = {
  "state:closed": "closed this",
  "state:open": "reopened this",
};

/** An Issue's line under its title, in words: "High issue · Open". The severity links to what the
 *  level means; the history page shows it alone. Next to the state is its toggle, hidden: app.js
 *  shows it (and hides the word) to the poster, the paper's authors and maintainers, but not to
 *  the poster once an author or a maintainer changed the state (data-locked). A click asks first
 *  (app.js). */
function issueLine(severity: string | null, c?: Pick<Row, "issue_state">, locked = false): Html {
  const l = severityLevel(severity);
  const sev = l
    ? html`<a class="cm-sev-word cm-sev-${l.key}" href="/severity#${l.key}" title="${l.label}: ${l.short} (What the levels mean)">${l.label} issue</a>`
    : html`<span class="cm-sev-word">${KIND_LABEL.issue}</span>`;
  if (!c) return html`<div class="cm-issue-line">${sev}</div>`;
  const st = c.issue_state === "closed" ? "closed" : "open";
  return html`<div class="cm-issue-line">${sev}<span class="cm-dot">·</span><span class="cm-st cm-st-${st}" data-st="state">${STATE_LABEL[st]}</span><span class="cm-st-ctl" data-ctl="poster"${locked ? " data-locked" : ""} hidden><span class="cm-seg cm-st-seg" role="group" aria-label="State">${ISSUE_STATES.map(
    (x) => html`<button type="button" class="cm-st-${x}" data-status="state" data-to="${x}" aria-pressed="${x === st ? "true" : "false"}">${STATE_LABEL[x]}</button>`,
  )}</span></span></div>`;
}

/** Whether an author or a maintainer has changed this Issue's state (then only they can). */
function lockedForPoster(t: Thread, c: Row): boolean {
  return t.rows.some(
    (x) => x.reply_to === c.id && x.event?.startsWith("state:") && (t.authors?.has(x.user_id) || t.people.get(x.user_id)?.role === "maintainer"),
  );
}

/** A post's title: the header line says who, the title what (an Issue's line under it).
 *  app.js reads the title's text from .cm-post-text. */
function postTitle(title: string): Html {
  return html`<h3 class="cm-post-title"><span class="cm-post-text tex">${title}</span></h3>`;
}

/** "on the 2025-03-01 version" (linked to that copy) or "on v1", when a comment is about another
 *  version than the current one; a reply says it only where it differs from its parent. */
function versionNote(t: Thread, c: Row, parent: Row | undefined): Html | "" {
  const vs = t.versions;
  if (c.version == null || vs.current == null || c.version === vs.current || (parent && parent.version === c.version)) return "";
  const v = vs.list.find((x) => x.key === c.version);
  if (!v) return "";
  const label = vs.manuscript ? `on v${v.key}` : html`on the <time datetime="${v.date}">${day(v.date)}</time> version`;
  return html`<span class="cm-dot">·</span>${v.path ? html`<a class="cm-ver" href="${v.path}" rel="nofollow">${label}</a>` : html`<span class="cm-ver">${label}</span>`}`;
}

// ---------------------------------------------------------------------------------------------
// pages of the discussion

const PAGE_COMMENTS = 100; // a page holds whole posts up to about this many comments
const PAGE_POSTS = 25; // and at most this many posts
const REPLIES_SHOWN = 50; // replies under a post on a page; the rest on the post's own page
const THREAD_MAX = 1000; // replies on a post's own page
const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

type Lite = Pick<Row, "id" | "reply_to" | "state" | "kind" | "severity" | "issue_state">;

/** The thread as a tree (rows oldest first): what to show (visible and deleted comments, and
 *  removed ones that still hold replies), each comment's replies, and the posts. */
function treeOf<T extends Lite>(rows: T[]) {
  const byId = new Map(rows.map((c) => [c.id, c]));
  const kids = new Map<number, T[]>();
  for (const c of rows) if (c.reply_to != null) kids.set(c.reply_to, [...(kids.get(c.reply_to) ?? []), c]);
  const keep = new Set<number>();
  for (const c of rows.filter((x) => x.state !== "hidden")) {
    for (let x: T | undefined = c; x && !keep.has(x.id); x = x.reply_to != null ? byId.get(x.reply_to) : undefined) keep.add(x.id);
  }
  const top = rows.filter((c) => c.reply_to == null && keep.has(c.id));
  return { byId, kids, keep, top };
}
type Tree<T extends Lite> = ReturnType<typeof treeOf<T>>;

/** A post and the first `max` of its replies, in the order shown; `more` counts the rest. */
function threadOf<T extends Lite>(tr: Tree<T>, post: number, max: number): { ids: number[]; more: number } {
  const ids: number[] = [post];
  let more = 0;
  const walk = (id: number) => {
    for (const k of tr.kids.get(id) ?? []) {
      if (!tr.keep.has(k.id)) continue;
      if (ids.length > max) more++;
      else ids.push(k.id);
      walk(k.id);
    }
  };
  walk(post);
  return { ids, more };
}

/** The posts in order: all, or (show = "issues") the visible Issues, open ones first, then most severe first. */
function postsOf<T extends Lite>(tr: Tree<T>, show: string): T[] {
  if (show !== "issues") return tr.top;
  const rank = (c: T) => (c.issue_state === "closed" ? 5 : 0) + (SEV_RANK[c.severity ?? ""] ?? 4);
  return tr.top.filter((c) => c.kind === "issue" && c.state === "visible").sort((a, b) => rank(a) - rank(b));
}

/** The posts split into pages: whole posts, up to PAGE_COMMENTS comments and PAGE_POSTS posts. */
function pagesOf<T extends Lite>(tr: Tree<T>, posts: T[]): T[][] {
  const pages: T[][] = [];
  let cur: T[] = [];
  let n = 0;
  for (const p of posts) {
    const size = threadOf(tr, p.id, REPLIES_SHOWN).ids.length;
    if (cur.length && (n + size > PAGE_COMMENTS || cur.length >= PAGE_POSTS)) {
      pages.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(p);
    n += size;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

/** Where a comment is shown: "?page=3", "?thread=12", or "" (the first page). */
function placeOf<T extends Lite>(tr: Tree<T>, id: number): string {
  let c = tr.byId.get(id);
  while (c && c.reply_to != null) c = tr.byId.get(c.reply_to);
  if (!c) return "";
  if (id !== c.id && !threadOf(tr, c.id, REPLIES_SHOWN).ids.includes(id) && tr.keep.has(id)) return `?thread=${c.id}`;
  const i = pagesOf(tr, tr.top).findIndex((pg) => pg.some((x) => x.id === c!.id));
  return i > 0 ? `?page=${i + 1}` : "";
}

/** A comment's place on its page, as a path: /2024/123?page=2#comment-45. */
export async function commentPath(env: Env, target: string, id: number): Promise<string> {
  const r = await env.DB.prepare("SELECT id, reply_to, state, kind, severity, issue_state FROM comments WHERE target = ?1 ORDER BY created_at, id").bind(target).all<Lite>();
  return `/${target}${placeOf(treeOf(r.results), id)}#comment-${id}`;
}

function commentHtml(t: Thread, c: Row, kids: Map<number, Row[]>, keep: Set<number>, depth: number, more?: Map<number, number>, fold = false): Html[] {
  const children = (kids.get(c.id) ?? []).filter((x) => keep.has(x.id));
  const nested = depth < MAX_DEPTH;
  const childHtml = children.flatMap((x) => commentHtml(t, x, kids, keep, nested ? depth + 1 : depth));
  const line = children.length && nested ? html`<button type="button" class="cm-line" aria-label="Collapse thread"></button>` : "";
  const tail: Html[] = nested ? [] : childHtml;
  const inner = nested && childHtml.length ? html`<div class="cm-children">${childHtml}</div>` : "";
  const time = html`<a class="cm-time" href="#comment-${c.id}"><time datetime="${c.created_at}">${day(c.created_at)}</time></a>`;

  if (c.state === "hidden") {
    return [
      html`<article class="cm cm-gone" id="comment-${c.id}">
  <div class="cm-gutter"><span class="avatar avatar-xs cm-avatar-gone" aria-hidden="true"></span>${line}</div>
  <div class="cm-content">
    <div class="cm-head">${time}</div>
    <div class="cm-body cm-body-gone">Comment removed</div>
    ${inner}
  </div>
</article>`,
      ...tail,
    ];
  }
  const p = t.people.get(c.user_id);
  const live = p && !p.deleted ? p : null;
  const owner = live?.id ?? c.user_id;
  const login = `/account?next=${encodeURIComponent(`/comments/${c.id}`)}`;
  const deleted = c.state === "deleted";
  const post = c.reply_to == null && !deleted;
  const issue = post && c.kind === "issue";
  const parent = c.reply_to != null ? t.rows.find((x) => x.id === c.reply_to) : undefined;
  const gutter = html`<div class="cm-gutter">
    ${live ? html`<a class="cm-avatar" href="/u/${live.id}" tabindex="-1"${live.owner ? html` title="${live.displayName}, run by ${live.owner.displayName}"` : ""}>${avatar(live, "avatar-xs")}${live.owner?.avatar && avatar(live.owner, "cm-org")}</a>` : html`<span class="avatar avatar-xs cm-avatar-gone" aria-hidden="true"></span>`}
    <button type="button" class="cm-expand" aria-label="Expand thread"${fold ? "" : " hidden"}>${ICON.plus}</button>
    ${line}
  </div>`;
  const actions = () => html`<div class="cm-actions">
      <form class="cm-vote" method="post" action="/comments/${c.id}/vote">
        <button class="cm-act cm-up" name="vote" value="1" aria-label="Upvote" aria-pressed="false">${ICON.up}</button>
        <span class="cm-score" aria-label="Score">${c.score}</span>
        <button class="cm-act cm-down" name="vote" value="-1" aria-label="Downvote" aria-pressed="false">${ICON.down}</button>
      </form>
      <a class="cm-act" href="${login}" rel="nofollow" data-reply="${c.id}" data-login="${LOGIN_HEADING}">${ICON.reply}<span>Reply</span></a>
      ${post ? followButton(t.target, c.id, { style: "act" }) : ""}
      <button type="button" class="cm-act" data-share>${ICON.link}<span>Copy link</span></button>
      <details class="cm-menu">
        <summary class="cm-act" aria-label="More options">${ICON.more}</summary>
        <div class="cm-menu-list">
          <button type="button" class="cm-menu-item" data-edit data-can="own" hidden>Edit</button>
          <form method="post" action="/comments/${c.id}/delete" data-can="own" hidden><button class="cm-menu-item" type="submit">Delete</button></form>
          <form method="post" action="/comments/${c.id}/hide" data-can="moderate" hidden><button class="cm-menu-item" type="submit">Remove</button></form>
          <a class="cm-menu-item" href="${reportHref("comment", String(c.id))}" rel="nofollow" data-can="other" data-login="${REPORT_LOGIN}">Report</a>
          <a class="cm-menu-item" href="/review/comments/${c.id}" rel="nofollow" data-can="moderate" hidden>Moderate</a>
        </div>
      </details>
    </div>`;

  // A change to an Issue's status: one line, and the note (if any) under it. A deleted one keeps its line.
  if (c.event) {
    const note = !deleted && c.body !== "";
    const who = live
      ? html`<span class="cm-mention"><a class="cm-name" href="/u/${live.id}">@${live.displayName}</a>${flairs(t, live)}</span>`
      : html`<span class="cm-name cm-name-gone">deleted user</span>`;
    return [
      html`<article class="cm cm-event${note ? "" : " cm-event-bare"}" id="comment-${c.id}"${note ? html` data-owner="${owner}"` : ""}>
  ${gutter}
  <div class="cm-content">
    <div class="cm-head"><span class="cm-ev">${who} ${EVENT_TEXT[c.event] ?? c.event}</span><span class="cm-dot">·</span>${time}${c.edited_at && note ? html`<span class="cm-dot">·</span><a class="cm-edited" href="/comments/${c.id}/history" rel="nofollow" title="${day(c.edited_at)}: see earlier versions">edited</a>` : ""}${versionNote(t, c, parent)}</div>
    ${note ? html`<div class="cm-body tex">${bodyHtml(c.body, t)}</div>
    ${actions()}` : ""}
    ${inner}
  </div>
</article>`,
      ...tail,
    ];
  }
  return [
    html`<article class="cm${deleted ? " cm-deleted" : ""}${fold ? " is-collapsed" : ""}" id="comment-${c.id}"${c.reply_to == null ? html` data-kind="${c.kind}"` : ""}${c.reply_to == null && c.severity ? html` data-severity="${c.severity}"` : ""}${issue ? html` data-state="${c.issue_state === "closed" ? "closed" : "open"}"` : ""}${deleted ? "" : html` data-owner="${owner}"`}>
  ${gutter}
  <div class="cm-content">
    <div class="cm-head">${live ? html`<a class="cm-name" href="/u/${live.id}">${live.displayName}</a>${flairs(t, live)}` : html`<span class="cm-name cm-name-gone">deleted user</span>`}<span class="cm-dot">·</span>${time}${c.edited_at && !deleted ? html`<span class="cm-dot">·</span><a class="cm-edited" href="/comments/${c.id}/history" rel="nofollow" title="${day(c.edited_at)}: see earlier versions">edited</a>` : ""}${versionNote(t, c, parent)}</div>
    ${deleted ? html`<div class="cm-body cm-body-gone">Comment deleted</div>` : html`${post && c.title ? postTitle(c.title) : ""}${issue ? issueLine(c.severity, c, lockedForPoster(t, c)) : ""}<div class="cm-body tex">${bodyHtml(c.body, t)}</div>
    ${actions()}`}
    ${inner}${more?.get(c.id) ? html`<a class="cm-more" href="/${t.target}?thread=${c.id}#comment-${c.id}">${more.get(c.id)} more ${more.get(c.id) === 1 ? "reply" : "replies"}</a>` : ""}
  </div>
</article>`,
    ...tail,
  ];
}

export type CommentRow = Row;

/** One account's visible comments among `ids` (a JSON array), oldest first: a statement, for the
 *  caller to send in a batch with its other reads (scans.ts). A merged account's count as its owner's. */
export function commentsByIdQuery(env: Env, ids: string, userId: string): D1PreparedStatement {
  return env.DB.prepare(
    `${ROW_SQL} JOIN users a ON a.id = c.user_id
      WHERE c.state = 'visible' AND COALESCE(a.merged_into, a.id) = ?2 AND c.id IN (SELECT value FROM json_each(?1)) ORDER BY c.id`,
  ).bind(ids, userId);
}

/** A post as a card outside its thread (the Bot scans box, scans.ts): where it is, its title and
 *  text, the vote arrows (app.js posts them; `mine` is the reader's own vote) and a way to its
 *  discussion. Mentions stay as written: there is no thread here to resolve them against. */
export function commentCard(c: Row, o: { where: Html | ""; mine: number; replies: number }): Html {
  const l = severityLevel(c.severity);
  const st = c.issue_state === "closed" ? "closed" : "open";
  // An Issue's line as in its thread, without the controls that change its state.
  const issue = html`<div class="cm-issue-line">${l
    ? html`<a class="cm-sev-word cm-sev-${l.key}" href="/severity#${l.key}" title="${l.label}: ${l.short} (What the levels mean)">${l.label} issue</a>`
    : html`<span class="cm-sev-word">${KIND_LABEL.issue}</span>`}<span class="cm-dot">·</span><span class="cm-st cm-st-${st}">${STATE_LABEL[st]}</span></div>`;
  return html`<article class="scan-card" data-comment="${c.id}">
      <div class="scan-card-where tex">${o.where || "On this paper"}</div>
      <h3 class="cm-post-title"><a class="cm-post-text tex" href="/comments/${c.id}">${c.title || "Comment"}</a></h3>
      ${c.kind === "issue" ? issue : ""}
      <div class="cm-body tex">${bodyHtml(c.body, { people: new Map() })}</div>
      <div class="cm-actions">
        <form class="cm-vote${o.mine > 0 ? " is-up" : o.mine < 0 ? " is-down" : ""}" method="post" action="/comments/${c.id}/vote">
          <button class="cm-act cm-up" name="vote" value="1" aria-label="Upvote" aria-pressed="${o.mine > 0 ? "true" : "false"}">${ICON.up}</button>
          <span class="cm-score" aria-label="Score">${c.score}</span>
          <button class="cm-act cm-down" name="vote" value="-1" aria-label="Downvote" aria-pressed="${o.mine < 0 ? "true" : "false"}">${ICON.down}</button>
        </form>
        <a class="cm-act" href="/comments/${c.id}">${ICON.reply}<span>${o.replies ? `${o.replies} ${o.replies === 1 ? "reply" : "replies"}` : "Reply"}</span></a>
        <time class="scan-card-date" datetime="${c.created_at}">${day(c.created_at)}</time>
      </div>
    </article>`;
}

/** After a redirect, errors only; success just shows the comment. */
const PAGE_ERRORS: Record<string, string> = {
  origin: "Couldn’t post that. Try again.",
  empty: "Comment can’t be empty.",
  too_long: `Comments are limited to ${MAX_BODY.toLocaleString("en")} characters.`,
  rate: "You’ve reached today’s comment limit.",
  not_found: "That comment no longer exists.",
  bad_reply: "That comment no longer exists.",
  bad_kind: "Couldn’t post that. Try again.",
  title: `Give your comment a title, up to ${MAX_TITLE} characters.`,
  severity: "Choose a severity for the issue.",
  bot_vote: ERRORS.bot_vote[1],
  bad_vote: "Couldn’t count that vote. Try again.",
  vote_rate: "You’ve reached today’s voting limit.",
  edit_rate: "You’ve reached today’s edit limit.",
  removed: "That comment was deleted.",
  not_yours: "You can’t do that.",
  maintainers: "You can’t do that.",
  suspended: "Your account is suspended.",
  bad_state: "Couldn’t do that. Try again.",
  not_issue: "Couldn’t do that. Try again.",
  not_poster: "You can’t do that.",
  authors_decide: "The authors or a maintainer changed this; only they can change it now.",
  unchanged: "Nothing changed.",
};

/** The comments section of a paper or manuscript page: one page of it (see "pages of the discussion"). */
export function commentsSection(t: Thread, url: URL): Html {
  const error = PAGE_ERRORS[url.searchParams.get("comment") ?? ""];
  const q = url.searchParams;
  const tr = treeOf(t.rows);
  const count = t.rows.filter((c) => c.state === "visible" && !(c.event && !c.body)).length;
  const issues = tr.top.filter((c) => c.kind === "issue" && c.state === "visible").length;
  const base = `/${t.target}`;

  // One post on its own page, or a page of posts.
  const solo = tr.top.find((c) => c.id === Number(q.get("thread")));
  const show = !solo && q.get("show") === "issues" && issues ? "issues" : "";
  const pages = solo ? [[solo]] : pagesOf(tr, postsOf(tr, show));
  const n = Math.min(Math.max(1, Math.floor(Number(q.get("page")) || 1)), Math.max(1, pages.length));
  const posts = pages[n - 1] ?? [];
  const shown = new Set<number>();
  const more = new Map<number, number>();
  for (const p of posts) {
    const th = threadOf(tr, p.id, solo ? THREAD_MAX : REPLIES_SHOWN);
    th.ids.forEach((id) => shown.add(id));
    if (th.more && !solo) more.set(p.id, th.more);
  }
  const link = (o: { page?: number; show?: string }) => {
    const u = new URLSearchParams();
    if (o.show) u.set("show", o.show);
    if (o.page && o.page > 1) u.set("page", String(o.page));
    return `${base}${u.size ? `?${u}` : ""}#comments`;
  };

  // The filter row: buttons that filter in place (app.js) when the whole discussion is on this
  // page, otherwise links to the server's filtered pages.
  const paged = pages.length > 1 || !!show || !!solo;
  const filters = !issues
    ? ""
    : paged
      ? html`<div class="cm-filters" role="group" aria-label="Show" hidden>
    <a class="cm-filter" href="${link({})}" aria-pressed="${!show && !solo ? "true" : "false"}">All</a>
    <a class="cm-filter" href="${link({ show: "issues" })}" aria-pressed="${show ? "true" : "false"}" title="Most severe first">Issues <span class="cm-count">${issues}</span></a>
  </div>`
      : html`<div class="cm-filters" role="group" aria-label="Show" hidden>
    <button type="button" class="cm-filter" data-filter="" aria-pressed="true">All</button>
    <button type="button" class="cm-filter" data-filter="issue" aria-pressed="false" title="Most severe first">Issues <span class="cm-count">${issues}</span></button>
  </div>`;
  const pageNav =
    pages.length > 1
      ? pager({
          prev: n > 1 ? link({ page: n - 1, show }) : null,
          next: n < pages.length ? link({ page: n + 1, show }) : null,
          at: { page: n, pages: pages.length },
          label: "Discussion pages",
        })
      : solo
        ? html`<nav class="pager" aria-label="Discussion pages"><a href="${base}${placeOf(tr, solo.id)}#comment-${solo.id}">All posts</a></nav>`
        : "";
  return html`<section id="comments" class="cm-section" data-target="${t.target}" data-login-heading="${LOGIN_HEADING}"${issues ? html` data-authors="${[...(t.authors ?? [])].join(" ")}"` : ""}>
  <h2 class="cm-title">Discussion${count ? html` <span class="cm-count">${count}</span>` : ""}</h2>
  ${error && html`<div class="cm-error" role="alert">${error}</div>`}
  ${composer(`/${t.target}/comments`, { submit: "Post", id: "comment-new" })}
  <template id="cm-reply-template">${composer(`/${t.target}/comments`, { submit: "Reply", replyTo: 0, id: "" })}</template>
  ${filters}
  <div class="cm-thread">${posts.flatMap((c) => commentHtml(t, c, tr.kids, shown, 1, more, !solo && c.kind === "issue" && c.issue_state === "closed" && c.state === "visible"))}</div>
  ${pageNav}
</section>`;
}

// ---------------------------------------------------------------------------------------------
// routes: page forms (POST, then back to the page) and the agent API (JSON)

const PAGE_TARGET = String.raw`(\d{4})\/(\d{1,6})|(\d{4}-\d{2}-\d{2})\/(\d{1,4})`;
const FORM_NEW_RE = new RegExp(`^\\/(?:${PAGE_TARGET})\\/comments$`);
const FORM_ACT_RE = /^\/comments\/(\d+)\/(edit|delete|hide|vote|status)$/;
/** GET: the signed-in person's votes on the page, and current scores (app.js; never cached). */
const VOTES_RE = new RegExp(`^\\/(?:${PAGE_TARGET})\\/comments\\/votes$`);
const API_LIST_RE = new RegExp(`^\\/api\\/(?:papers\\/(\\d{4})\\/(\\d{1,6})|manuscripts\\/(\\d{4}-\\d{2}-\\d{2})\\/(\\d{1,4}))\\/comments\\/?$`);
const API_ONE_RE = /^\/api\/comments\/(\d+)\/?$/;
/** GET: a comment's versions, newest first (page and JSON). */
const HISTORY_RE = /^\/comments\/(\d+)\/history$/;
const LINK_RE = /^\/comments\/(\d+)\/?$/;
const API_HISTORY_RE = /^\/api\/comments\/(\d+)\/history\/?$/;

const targetFrom = (m: RegExpExecArray): string => (m[1] ? canonicalId(Number(m[1]), Number(m[2])) : `${m[3]}/${Number(m[4])}`);

export const isCommentsPath = (path: string): boolean =>
  FORM_NEW_RE.test(path) ||
  FORM_ACT_RE.test(path) ||
  VOTES_RE.test(path) ||
  API_LIST_RE.test(path) ||
  API_ONE_RE.test(path) ||
  HISTORY_RE.test(path) ||
  LINK_RE.test(path) ||
  API_HISTORY_RE.test(path);

export async function handleComments(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const isApi = path.startsWith("/api/");
  const hm = HISTORY_RE.exec(path) ?? API_HISTORY_RE.exec(path);
  if (hm) {
    if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET" } });
    return isApi ? historyJson(env, url, Number(hm[1])) : historyPage(env, url, Number(hm[1]));
  }
  const lm = LINK_RE.exec(path);
  if (lm) {
    // A comment's short link: its place on the paper's page.
    if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET" } });
    const c = await getComment(env, Number(lm[1]));
    if (!c) return messagePage(env, 404, "No such comment", html`<p>That comment was deleted or removed.</p>`);
    return new Response(null, { status: 302, headers: { location: await commentPath(env, c.target, c.id), "cache-control": "public, max-age=60" } });
  }
  try {
    return isApi ? await api(req, env, url) : await form(req, env, path);
  } catch (e) {
    if (!isApi || isOverloaded(e)) throw e; // overloaded: a 503 to retry (index.ts)
    console.error("comments API", path, e);
    return err(500, "server_error", "Something went wrong on our side. Try again in a minute; if it keeps happening, tell the person.");
  }
}

/** Back to the page, with ?comment=<code> (an error, or what was done, which also skips the cache);
 *  with a comment id, to the page that shows it. `followed`: posting it made the person follow the
 *  conversation, which app.js says. */
async function back(env: Env, target: string, code: string, id?: number, followed = false): Promise<Response> {
  const path = id ? await commentPath(env, target, id) : `/${target}#comments`;
  const [where, hash] = path.split("#");
  const location = `${where}${where.includes("?") ? "&" : "?"}comment=${code}${followed ? "&followed=1" : ""}#${hash}`;
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
}

async function form(req: Request, env: Env, path: string): Promise<Response> {
  const noStore = { "cache-control": "no-store" };
  const vm = VOTES_RE.exec(path);
  if (vm) {
    if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
    const who = await requireUser(env, req);
    return isAuthFailure(who) ? json({ scores: {}, mine: {}, as: [] }, 200, noStore) : json(await pageVotes(env, who.user, targetFrom(vm)), 200, noStore);
  }
  if (req.method !== "POST") return new Response("Use the form on the page.\n", { status: 405, headers: { allow: "POST" } });
  const am = FORM_ACT_RE.exec(path);
  if (am?.[2] === "vote" && req.headers.has("authorization")) return fail({ error: "bot_vote" });
  const f = await req.formData().catch(() => new FormData());
  const field = (k: string) => String(f.get(k) ?? "");
  // The comment box sends a hidden "comment" and, when the Issue switch is on, "issue" after it.
  const kindField = () => String(f.getAll("kind").pop() ?? "");
  const nm = FORM_NEW_RE.exec(path);
  const c = am ? await getComment(env, Number(am[1])) : null;
  const target = nm ? targetFrom(nm) : c?.target;
  if (!target) return new Response("No such comment.\n", { status: 404 });
  const a = await requireUser(env, req);
  // The arrows post with fetch (app.js) and get JSON back; without JavaScript they are plain forms.
  if (am?.[2] === "vote" && (req.headers.get("accept") ?? "").includes("application/json")) {
    if (isAuthFailure(a)) return json({ error: a.code }, a.status, noStore);
    const v = await voteComment(env, a.user, c!, Number(field("vote")), true);
    return "error" in v ? json({ error: v.error, message: PAGE_ERRORS[v.error] }, ERRORS[v.error][0], noStore) : json(v, 200, noStore);
  }
  if (isAuthFailure(a))
    return a.code === "signin"
      ? new Response(null, { status: 303, headers: { location: `/account?next=${encodeURIComponent(`/${target}#comments`)}`, "cache-control": "no-store" } })
      : back(env, target, a.code);
  if (nm) {
    const replyTo = Number(field("reply_to")) || null;
    const kind = replyTo ? "comment" : kindField() || "comment";
    const severity = kind === "issue" ? field("severity") : "";
    const state = kind === "issue" ? field("state") : "";
    const user = await postingAs(env, a.user, field("as") || a.user.id);
    if (!user) return back(env, target, a.user.suspended ? "suspended" : "not_yours");
    const r = await addComment(env, user, target, { body: field("body"), replyTo, kind, title: replyTo ? "" : field("title"), severity, state, postedBy: user.id === a.user.id ? undefined : a.user.id });
    return "error" in r ? back(env, target, r.error) : back(env, target, "posted", r.id, r.followed);
  }
  const action = am![2];
  // What an organization or its bot posted, its people edit, delete, close and reopen as that account.
  const poster = action === "vote" || action === "hide" ? a.user : ((await postingAs(env, a.user, c!.owner)) ?? a.user);
  if (action === "status") {
    // Maintainers and the paper's authors change it as themselves: theirs is the last word.
    const user = a.user.role === "maintainer" || (await authorIds(env, target)).has(a.user.id) ? a.user : poster;
    const r = await setIssueState(env, user, c!, { state: field("state"), note: field("body"), postedBy: user.id === a.user.id ? undefined : a.user.id });
    return "error" in r ? back(env, target, r.error, c!.id) : back(env, target, "status", r.id);
  }
  if (action === "vote") {
    const v = await voteComment(env, a.user, c!, Number(field("vote")), true);
    return back(env, target, "error" in v ? v.error : "voted", c!.id);
  }
  const r =
    action === "edit"
      ? await editComment(
          env,
          poster,
          c!,
          field("body"),
          f.has("title") ? field("title") : undefined,
          f.has("kind") ? kindField() : undefined,
          f.has("severity") ? field("severity") : undefined,
        )
      : await removeComment(env, poster, c!, action as "delete" | "hide");
  const done = { edit: "edited", delete: "deleted", hide: "hidden" }[action]!;
  return back(env, target, r ? r.error : done, c!.id);
}

const fail = (f: Fail) => err(ERRORS[f.error][0], f.error, ERRORS[f.error][1]);

// ---------------------------------------------------------------------------------------------
// edit history: every version of a visible comment, newest first

interface Version {
  kind: Kind;
  title: string | null;
  severity: Severity | null;
  body: string;
  since: string; // when this text was posted or saved
  until: string | null; // when an edit replaced it; null for the current text
}

const HISTORY_PAGE = 50; // versions per page of the history

/** One page of a visible comment's versions, newest first (null if it is gone), and the number of
 *  pages. Edits from before versions were kept (2026-11) left nothing behind: then the current
 *  text runs from its last edit, and `lost` is set. */
async function loadHistory(
  env: Env,
  id: number,
  url: URL,
): Promise<{ c: Row & { owner: string }; versions: Version[]; lost: boolean; page: number; pages: number; first: number; total: number } | null> {
  const c = await getComment(env, id);
  if (!c || c.state !== "visible") return null;
  // When each edit happened (light), then the text of the ones on this page.
  const all = (
    await env.DB.prepare("SELECT rowid AS rid, replaced_at FROM comment_revisions WHERE comment_id = ?1 ORDER BY replaced_at, rowid")
      .bind(id)
      .all<{ rid: number; replaced_at: string }>()
  ).results;
  const lost = !!c.edited_at && !all.length;
  const total = all.length + 1;
  const pages = Math.ceil(total / HISTORY_PAGE);
  const page = Math.min(Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)), pages);
  // Newest first: index 0 is the current text, index i (i >= 1) is revision all[all.length - i].
  const first = (page - 1) * HISTORY_PAGE;
  const idx = Array.from({ length: Math.min(HISTORY_PAGE, total - first) }, (_, k) => first + k);
  const want = idx.filter((i) => i > 0).map((i) => all[all.length - i].rid);
  const text = new Map<number, { kind: Kind; title: string | null; severity: Severity | null; body: string }>();
  if (want.length) {
    const r = await env.DB.prepare("SELECT rowid AS rid, kind, title, severity, body FROM comment_revisions WHERE rowid IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(want))
      .all<{ rid: number; kind: Kind; title: string | null; severity: Severity | null; body: string }>();
    for (const x of r.results) text.set(x.rid, x);
  }
  const versions: Version[] = idx.map((i) => {
    if (i === 0) return { kind: c.kind, title: c.title, severity: c.severity, body: c.body, since: lost ? c.edited_at! : (all.at(-1)?.replaced_at ?? c.created_at), until: null };
    const k = all.length - i;
    const t = text.get(all[k].rid)!;
    return { ...t, since: k > 0 ? all[k - 1].replaced_at : c.created_at, until: all[k].replaced_at };
  });
  return { c, versions, lost, page, pages, first, total };
}

/** "?page=n" links around a history page. */
function historyPager(path: string, page: number, pages: number): Html | "" {
  if (pages < 2) return "";
  return pager({
    prev: page > 1 ? `${path}${page > 2 ? `?page=${page - 1}` : ""}` : null,
    next: page < pages ? `${path}?page=${page + 1}` : null,
    at: { page, pages },
    label: "Pages of the history",
    prevText: "Newer",
    nextText: "Older",
  });
}

async function historyPage(env: Env, url: URL, id: number): Promise<Response> {
  const h = await loadHistory(env, id, url);
  if (!h) return messagePage(env, 404, "No such comment", html`<p>That comment was deleted or removed.</p>`);
  const { c, versions } = h;
  const people = await publicUsers(env, [c.user_id, ...versions.flatMap((v) => mentionHandles(v.body))]);
  const authors = await authorIds(env, c.target);
  const p = people.get(c.user_id);
  const top = c.reply_to == null;
  return page(env, {
    title: `Edit history of a comment on ${c.target}`,
    katex: true,
    noindex: true,
    cache: "public, max-age=60",
    body: html`<section class="cm-history">
  <h1 class="page-title">Edit history</h1>
  <p class="text-muted"><a class="tex" href="/comments/${c.id}">${top && c.title ? c.title : "A comment"}</a>${p && !p.deleted ? ` by ${p.displayName}` : ""}</p>
  ${versions.map((v, k) => {
    const i = h.first + k;
    return html`<article class="cm-version">
    <div class="cm-head"><span class="cm-version-when">${i === 0 ? "Current" : i === h.total - 1 && !h.lost ? "Original" : "Earlier"} · <time datetime="${v.since}">${day(v.since)}</time></span></div>
    ${top && v.title ? postTitle(v.title) : ""}${top && v.kind === "issue" ? issueLine(v.severity) : ""}<div class="cm-body tex">${bodyHtml(v.body, { people, authors })}</div>
  </article>`;
  })}
  ${h.lost && html`<p class="text-muted small">Earlier versions weren’t kept.</p>`}
  ${historyPager(url.pathname, h.page, h.pages)}
  <a class="report-link" href="${reportHref("comment", String(c.id))}" rel="nofollow" data-login="${REPORT_LOGIN}">Report</a>
</section>`,
  });
}

async function historyJson(env: Env, url: URL, id: number): Promise<Response> {
  const h = await loadHistory(env, id, url);
  if (!h) return fail({ error: "not_found" });
  const origin = siteOrigin(env, url);
  return json(
    {
      id,
      url: `${origin}/comments/${id}`,
      total: h.total,
      page: h.page,
      pages: h.pages,
      next: h.page < h.pages ? `${origin}${url.pathname}?page=${h.page + 1}` : null,
      versions: h.versions.map((v) => ({ title: v.title, kind: v.kind, severity: v.severity, body: v.body, since: v.since, until: v.until })),
      earlier_versions_lost: h.lost,
    },
    200,
    { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" },
  );
}

function personJson(origin: string, p: Person | undefined) {
  return p && !p.deleted ? { name: p.displayName, profile_url: `${origin}/u/${p.id}` } : { name: "deleted user" };
}

/** The version a comment is about: {stamp, captured_at, url, current} on an ePrint paper,
 *  {v, created_at, url, current} on a manuscript; null if unknown. current is null when we can't tell. */
function versionJson(origin: string, t: Thread, c: Row) {
  const v = c.version == null ? undefined : t.versions.list.find((x) => x.key === c.version);
  if (!v) return null;
  const current = t.versions.current == null ? null : v.key === t.versions.current;
  return t.versions.manuscript
    ? { v: Number(v.key), created_at: v.date, url: `${origin}${v.path}`, current }
    : { stamp: v.key, captured_at: v.date, url: `${origin}${v.path}`, current };
}

function commentJson(origin: string, t: Thread, c: Row) {
  const issue = c.reply_to == null && c.kind === "issue";
  const base = {
    id: c.id,
    url: `${origin}/comments/${c.id}`,
    reply_to: c.reply_to,
    kind: c.kind,
    severity: c.severity ?? null,
    state: issue ? c.issue_state : null,
    ...(c.event ? { event: c.event } : {}),
  };
  if (c.state === "hidden") return { ...base, removed: true };
  const p = t.people.get(c.user_id);
  const version = versionJson(origin, t, c);
  if (c.state === "deleted") return { ...base, author: { ...personJson(origin, p), uploader: !!p && p.id === t.uploader }, deleted: true, created_at: c.created_at, version };
  return {
    ...base,
    author: { ...personJson(origin, p), uploader: !!p && p.id === t.uploader },
    title: c.title,
    body: c.body,
    mentions: mentionsJson(origin, c.body, t),
    score: c.score,
    created_at: c.created_at,
    edited_at: c.edited_at,
    version,
    ...(c.edited_at ? { history_url: `${origin}/api/comments/${c.id}/history` } : {}),
  };
}

/** The page's comments as JSON: visible and deleted ones (deleted: true, no body), plus {removed: true}
 *  for ones a maintainer removed that still hold replies. */
const API_PAGE = 200;

/** One page of a discussion as JSON, oldest first: API_PAGE comments, and the next page's url. */
function threadJson(origin: string, t: Thread, url: URL) {
  const { keep } = treeOf(t.rows);
  const all = t.rows.filter((c) => keep.has(c.id));
  const pages = Math.max(1, Math.ceil(all.length / API_PAGE));
  const n = Math.min(Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)), pages);
  const next = new URL(url);
  next.searchParams.set("page", String(n + 1));
  return {
    target: t.target,
    url: `${origin}/${t.target}#comments`,
    total: all.length,
    page: n,
    pages,
    next: n < pages ? `${origin}${next.pathname}${next.search}` : null,
    comments: all.slice((n - 1) * API_PAGE, n * API_PAGE).map((c) => commentJson(origin, t, c)),
  };
}

/** The request's JSON object (or form-encoded fields), or the error to send. */
export async function readFields(req: Request): Promise<Record<string, unknown> | Response> {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  try {
    if (type.includes("multipart/form-data")) return Object.fromEntries((await req.formData()).entries());
    const text = await req.text();
    // curl -d calls JSON a form unless told otherwise.
    if (type.includes("form") && !/^\s*[{[]/.test(text)) return Object.fromEntries(new URLSearchParams(text));
    const o = JSON.parse(text);
    if (o && typeof o === "object" && !Array.isArray(o)) return o as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return err(400, "bad_json", "The request's body must be a JSON object. Check its quotes, commas and backslashes (write \\\\ for each \\ in TeX).");
}

async function api(req: Request, env: Env, url: URL): Promise<Response> {
  const origin = siteOrigin(env, url);
  const isGet = req.method === "GET" || req.method === "HEAD";
  const pub = { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" };
  const lm = API_LIST_RE.exec(url.pathname);
  if (lm) {
    const target = targetFrom(lm);
    if (isGet) {
      if (!(await targetInfo(env, target))) return fail({ error: "not_found" });
      return json(threadJson(origin, await loadThread(env, target), url), 200, pub);
    }
    if (req.method !== "POST") return err(405, "method_not_allowed", "GET lists the comments; POST adds one.");
    const who = await tokenActor(env, req, origin, "comments");
    if (who instanceof Response) return who;
    const f = await readFields(req);
    if (f instanceof Response) return f;
    const r = await addComment(env, who.user, target, {
      state: typeof f.state === "string" ? f.state : f.state == null ? undefined : "?",
      body: typeof f.body === "string" ? f.body : "",
      replyTo: Number(f.reply_to) || null,
      tokenId: who.token.id,
      kind: typeof f.kind === "string" ? f.kind : "",
      title: typeof f.title === "string" ? f.title : "",
      severity: typeof f.severity === "string" ? f.severity : "",
      version: typeof f.version === "string" || typeof f.version === "number" ? f.version : f.version == null ? undefined : "?",
    });
    if ("error" in r) return fail(r);
    const t = await loadThread(env, target);
    return json(commentJson(origin, t, t.rows.find((x) => x.id === r.id)!), 201, { location: `${origin}/comments/${r.id}` });
  }
  const id = Number(API_ONE_RE.exec(url.pathname)![1]);
  const c = await getComment(env, id);
  if (!c) return fail({ error: "not_found" });
  if (isGet) {
    const t = await loadThread(env, c.target);
    return json(commentJson(origin, t, t.rows.find((x) => x.id === id)!), 200, pub);
  }
  if (req.method !== "PATCH") return err(405, "method_not_allowed", "GET reads a comment; PATCH edits it.");
  const who = await tokenActor(env, req, origin, "comments");
  if (who instanceof Response) return who;
  const f = await readFields(req);
  if (f instanceof Response) return f;
  const edit = f.body !== undefined || f.title !== undefined || f.kind !== undefined || f.severity !== undefined;
  const status = f.state !== undefined;
  if (!edit && !status)
    return err(
      400,
      "nothing_to_do",
      'Send {"body": "..."} with the new text ("title", "kind" and "severity" retitle, relabel and rerate a top-level comment), or an Issue\'s new "state" with an optional "note".',
    );
  if (edit) {
    const r = await editComment(
      env,
      who.user,
      c,
      typeof f.body === "string" ? f.body : c.body,
      typeof f.title === "string" ? f.title : undefined,
      typeof f.kind === "string" ? f.kind : undefined,
      typeof f.severity === "string" ? f.severity : undefined,
    );
    if (r) return fail(r);
  }
  let events: number[] = [];
  if (status) {
    const r = await setIssueState(env, who.user, edit ? ((await getComment(env, id)) ?? c) : c, {
      state: typeof f.state === "string" ? f.state : "?",
      note: typeof f.note === "string" ? f.note : "",
      tokenId: who.token.id,
    });
    if ("error" in r) return fail(r);
    events = [r.id];
  }
  const t = await loadThread(env, c.target);
  const one = (x: number) => commentJson(origin, t, t.rows.find((y) => y.id === x)!);
  return json(status ? { ...one(id), events: events.map(one) } : one(id));
}
