// The notifications page and the routes behind the bell and the Follow buttons (follows.ts has what
// people follow, notify.ts writes the notifications). Cookie sessions only; nothing here is cached.
//
//   GET  /notifications              the list: ?show=unread | papers | conversations | following, ?page=
//   GET  /notifications/<id>         marks it read and goes to what it is about; with the key from an
//                                    email (notifymail.ts), goes there signed out too, marking nothing
//   *    /notifications/email        the emails' on/off switch (notifymail.ts)
//   GET  /notifications/panel        the latest few, as a fragment for the bell (app.js)
//   GET  /notifications/state?on=    JSON: how many are unread; what the person follows on one paper
//   POST /notifications/read         id=, or all=1; answers {at}, which /unread takes to undo it. Or,
//                                    seen on the paper's page: target= with bot= (the scan they asked
//                                    for) or seen= (comments' ids; 0 = what is about the paper itself)
//   POST /notifications/unread       at=
//   POST /notifications/follow       target=, post=, on=1 | 0 | "" (forget the choice)
// The POSTs answer JSON to app.js (Accept: application/json) and otherwise go back to the page.
import { isAuthFailure, publicUsers, redirect303, requireUser, safeNext, type User } from "./auth";
import { json } from "./agentapi";
import { commentPath } from "./comments";
import { parseAuthors, type Env } from "./db";
import { followButton, followsPost, followStates, isManuscriptId, OWN_SQL, setFollow, type FollowState } from "./follows";
import { html, raw, type Html } from "./html";
import { hasTex, icons, messagePage, page } from "./layout";
import type { NotificationKind } from "./notify";
import { emailInvite, handleEmailPage, hasEmail, keyOwner } from "./notifymail";
import { day } from "./pages";
import { pager, pageTitle, pills, row, rows, shortAuthors } from "./ui";

const PER_PAGE = 30;
const IN_PANEL = 6;
const NO_STORE = { "cache-control": "no-store" };
const PATH_RE = /^\/notifications(?:\/(panel|state|read|unread|follow|email|\d{1,15}))?\/?$/;
const TARGET_RE = /^(?:\d{4}\/\d{3,6}|\d{4}-\d{2}-\d{2}\/\d{1,4})$/;

export const isNotificationsPath = (path: string): boolean => PATH_RE.test(path);

// ---------------------------------------------------------------------------------------------
// reading them: one entry per group (notifications.grp)

export interface Entry {
  id: number;
  kind: NotificationKind;
  target: string;
  post: number | null;
  comment: number | null;
  actor: string | null;
  data: string | null;
  latest: string;
  n: number; // how many it stands for: the unread ones, or all of them once read
  issues: number; // of those, how many are Issues
  unread: number;
  paper_title: string | null;
  post_title: string | null;
}

const SHOWS = ["", "unread", "papers", "conversations", "following"] as const;
type Show = (typeof SHOWS)[number];

const WHERE: Record<Exclude<Show, "following">, string> = {
  "": "",
  unread: "AND n.read_at IS NULL",
  papers: `AND n.target IN (${OWN_SQL(1)})`,
  conversations: "AND n.kind IN ('reply', 'reply_you', 'mention', 'state')",
};

/** A paper's or manuscript's title (or its authors), for a column `t`. */
const OF = (what: "title" | "authors", t: string) =>
  `COALESCE((SELECT ${what} FROM papers WHERE id = ${t}), (SELECT ${what} FROM manuscript_versions WHERE manuscript_id = ${t} ORDER BY v DESC LIMIT 1))`;

/** Notifications as entries, newest first; `where` narrows them, with `binds` from ?4 on. */
export async function groupsOf(env: Env, userId: string, where: string, binds: unknown[], limit: number, offset = 0): Promise<Entry[]> {
  // A group shows as its newest row; a conversation with unread ones, as the one that matters most
  // to the person (they were mentioned, then answered).
  const r = await env.DB.prepare(
    `SELECT g.*, ${OF("title", "g.target")} AS paper_title, (SELECT title FROM comments WHERE id = g.post AND state = 'visible') AS post_title
       FROM (SELECT n.id, n.kind, n.target, n.post, n.comment, n.actor, n.data,
                    MAX(n.at) OVER (PARTITION BY n.grp) AS latest, SUM(n.read_at IS NULL) OVER (PARTITION BY n.grp) AS unread,
                    COUNT(*) OVER (PARTITION BY n.grp, n.read_at IS NULL) AS n, SUM(COALESCE(c.kind = 'issue', 0)) OVER (PARTITION BY n.grp, n.read_at IS NULL) AS issues,
                    ROW_NUMBER() OVER (PARTITION BY n.grp ORDER BY n.read_at IS NOT NULL, n.read_at IS NULL AND n.kind = 'mention' DESC, n.read_at IS NULL AND n.kind = 'reply_you' DESC, n.at DESC, n.id DESC) AS place
               FROM notifications n LEFT JOIN comments c ON c.id = n.comment WHERE n.user_id = ?1 ${where}) g
      WHERE g.place = 1 ORDER BY g.latest DESC, g.id DESC LIMIT ?2 OFFSET ?3`,
  )
    .bind(userId, limit, offset, ...binds)
    .all<Entry>();
  return r.results;
}

const entries = (env: Env, userId: string, show: Exclude<Show, "following">, limit: number, offset = 0): Promise<Entry[]> =>
  groupsOf(env, userId, WHERE[show], [], limit, offset);

const count = async (env: Env, userId: string, show: Exclude<Show, "following">): Promise<number> =>
  (await env.DB.prepare(`SELECT COUNT(DISTINCT n.grp) AS n FROM notifications n WHERE n.user_id = ?1 ${WHERE[show]}`).bind(userId).first<{ n: number }>())?.n ?? 0;

/** What happened, after the name of who did it. */
function what(e: Entry): string {
  const d = (e.data ? JSON.parse(e.data) : {}) as { state?: string; yours?: boolean; first?: boolean; linked?: boolean };
  switch (e.kind) {
    case "post": {
      const noun = e.issues === e.n ? "Issue" : "comment";
      return e.n > 1 ? `posted ${e.n} ${noun}s` : `posted ${noun === "Issue" ? "an Issue" : "a comment"}`;
    }
    case "reply":
      return "replied";
    case "reply_you":
      return "replied to you";
    case "mention":
      return "mentioned you";
    case "state":
      return `${d.state === "closed" ? "closed" : "reopened"} ${d.yours ? "your" : "this"} Issue`;
    case "scan":
      return d.state === "done" ? "finished your scan" : "couldn’t finish your scan";
    case "ask":
      return "was asked for a review";
    case "version":
      return d.first ? "PDF added" : "New version";
    case "withdrawn":
      return isManuscriptId(e.target) ? "Withdrawn" : "Withdrawn on ePrint";
    case "author":
      return d.linked ? "You’re now linked as an author" : "Your authorship request was declined";
  }
}

/** It stands for several posts on a paper, so it is about the paper. */
const several = (e: Pick<Entry, "kind" | "n">): boolean => e.kind === "post" && e.n > 1;

/** Where an entry leads. A browser keeps a paper's page for some minutes (paper.ts), so the address
 *  skips that copy, as after posting a comment: the copy may be from before what the entry is about.
 *  app.js takes the parameter off again. */
async function hrefOf(env: Env, e: Pick<Entry, "kind" | "target" | "comment" | "data" | "n">): Promise<string> {
  if (e.kind === "author" && !(JSON.parse(e.data ?? "{}") as { linked?: boolean }).linked) return `/${e.target}/authors/claim`;
  const path =
    e.comment && !several(e) ? await commentPath(env, e.target, e.comment) : `/${e.target}${several(e) ? "#comments" : e.kind === "scan" || e.kind === "ask" ? "#bot-scans" : ""}`;
  const [where, hash] = path.split("#");
  return `${where}${where.includes("?") ? "&" : "?"}comment=seen${hash ? `#${hash}` : ""}`;
}

const IN_CONVERSATION = new Set<NotificationKind>(["reply", "reply_you", "mention", "state"]);
const ON_PAPER = new Set<NotificationKind>(["post", "version", "withdrawn"]);

const CHECK = raw(
  `<svg class="bell" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M10 3.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13zM7.2 10.2l1.9 1.9 3.7-3.9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
);

/** What an entry says: its subject, who did what, and the paper it is on (null when that is the subject). */
export async function describe(
  env: Env,
  list: Entry[],
): Promise<{ subject: string; who: string | null; bot: boolean; did: string; more: string; extra: number; paper: string | null }[]> {
  const people = await publicUsers(env, list.flatMap((e) => e.actor ?? []));
  return list.map((e) => {
    const who = e.actor ? people.get(e.actor) : undefined;
    const paper = e.paper_title ?? e.target;
    const subject = !several(e) && e.post_title ? e.post_title : paper;
    const extra = IN_CONVERSATION.has(e.kind) && e.unread > 1 ? e.unread - 1 : 0;
    return {
      subject,
      who: who?.displayName ?? null,
      bot: !!who && !who.deleted && who.botBio !== null,
      did: what(e),
      more: extra ? ` · ${extra} more new` : "",
      extra,
      paper: subject === paper ? null : paper,
    };
  });
}

/** Entries as list rows. With `tools`, each has its buttons: mark as read, and unfollow what it came
 *  from (the conversation, or the paper). */
async function entryRows(env: Env, list: Entry[], tools?: { states: Map<string, FollowState>; next: string }): Promise<Html[]> {
  const said = await describe(env, list);
  return list.map((e, i) => {
    const { subject, who, bot, did, more, paper } = said[i];
    const name = who !== null && html`${who}${bot ? html` <span class="cm-flair cm-flair-bot">Bot</span>` : ""} `;
    const st = tools?.states.get(e.target);
    const follow =
      tools && st
        ? IN_CONVERSATION.has(e.kind) && e.post
          ? followButton(e.target, e.post, { style: "icon", on: followsPost(st, e.post), next: tools.next })
          : ON_PAPER.has(e.kind)
            ? followButton(e.target, 0, { style: "icon", on: st.following, next: tools.next })
            : ""
        : "";
    const read =
      tools && e.unread
        ? html`<form class="read-form" method="post" action="/notifications/read"><input type="hidden" name="id" value="${e.id}"><input type="hidden" name="next" value="${tools.next}"><button class="ib" data-tip="Mark as read" aria-label="Mark as read">${CHECK}</button></form>`
        : "";
    return row(
      html`<a class="result-title tex" href="/notifications/${e.id}" rel="nofollow">${subject}</a>`,
      html`${name}${did}${more}${paper === null ? "" : html` · <span class="tex">${paper}</span>`}`,
      html`<time datetime="${e.latest}">${day(e.latest)}</time>`,
      { cls: e.unread ? "nt is-unread" : "nt", corner: tools ? html`<div class="nt-tools">${read}${follow}</div>` : "" },
    );
  });
}

const markAll = (next: string): Html =>
  html`<form class="read-form" method="post" action="/notifications/read"><input type="hidden" name="all" value="1"><input type="hidden" name="next" value="${next}"><button class="nt-text">Mark all read</button></form>`;

// ---------------------------------------------------------------------------------------------
// the page

/** "Today", "Yesterday" or "Earlier", where the reader is. */
function dayName(iso: string, tz: string): string {
  const on = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, dateStyle: "short" }).format(ms);
  const d = on(Date.parse(iso));
  return d === on(Date.now()) ? "Today" : d === on(Date.now() - 86400_000) ? "Yesterday" : "Earlier";
}

/** Rows under a small heading each time `name` changes. */
function sections<T>(list: T[], name: (x: T) => string, html_: (x: T, i: number) => Html): Html[] {
  const out: Html[] = [];
  for (let i = 0; i < list.length; ) {
    const at = name(list[i]);
    const items: Html[] = [];
    for (; i < list.length && name(list[i]) === at; i++) items.push(html_(list[i], i));
    out.push(html`<h2 class="nt-day">${at}</h2>${rows(items)}`);
  }
  return out;
}

interface Followed {
  target: string;
  post: number;
  state: number;
  title: string | null;
  authors: string | null; // JSON
  post_title: string | null;
}

/** What a person follows: their own papers, then the others, then conversations. */
async function followed(env: Env, userId: string, limit: number, offset: number): Promise<{ list: Followed[]; total: number }> {
  const all = `WITH own AS (${OWN_SQL(1)}), f AS (SELECT * FROM follows WHERE user_id = ?1), list AS (
      SELECT own.target, 0 AS post, COALESCE(f.state, 1) AS state, 0 AS place, COALESCE(f.at, '') AS at FROM own LEFT JOIN f ON f.target = own.target AND f.post = 0
      UNION ALL SELECT target, 0, 1, 1, at FROM f WHERE post = 0 AND state = 1 AND target NOT IN (SELECT target FROM own)
      UNION ALL SELECT f.target, f.post, 1, 2, f.at FROM f JOIN comments c ON c.id = f.post WHERE f.state = 1 AND c.state = 'visible')`;
  const [list, total] = await env.DB.batch([
    env.DB.prepare(
      `${all} SELECT target, post, state, ${OF("title", "list.target")} AS title, ${OF("authors", "list.target")} AS authors, (SELECT title FROM comments WHERE id = list.post) AS post_title
         FROM list ORDER BY place, at DESC, target DESC LIMIT ?2 OFFSET ?3`,
    ).bind(userId, limit, offset),
    env.DB.prepare(`${all} SELECT COUNT(*) AS n FROM list`).bind(userId),
  ]);
  return { list: list.results as unknown as Followed[], total: (total.results as { n: number }[])[0].n };
}

async function notificationsPage(env: Env, req: Request, url: URL, u: User): Promise<Response> {
  const asked = url.searchParams.get("show") ?? "";
  const show = SHOWS.includes(asked as Show) ? (asked as Show) : "";
  const unread = await count(env, u.id, "unread");
  const link = (s: Show, n = 1) => {
    const q = new URLSearchParams({ ...(s ? { show: s } : {}), ...(n > 1 ? { page: String(n) } : {}) });
    return `/notifications${q.size ? `?${q}` : ""}`;
  };
  const wanted = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
  const at = (total: number) => Math.min(wanted, Math.max(1, Math.ceil(total / PER_PAGE)));

  let body: Html[];
  let total: number;
  let tex: boolean;
  if (show === "following") {
    let f = await followed(env, u.id, PER_PAGE, (wanted - 1) * PER_PAGE);
    if (!f.list.length && f.total) f = await followed(env, u.id, PER_PAGE, (at(f.total) - 1) * PER_PAGE);
    total = f.total;
    tex = hasTex(...f.list.flatMap((x) => [x.title, x.post_title]));
    body = sections(
      f.list,
      (x) => (x.post ? "Conversations" : "Papers"),
      (x) =>
        row(
          html`<a class="result-title tex" href="${x.post ? `/comments/${x.post}` : `/${x.target}`}">${(x.post && x.post_title) || x.title || x.target}</a>`,
          x.post && x.post_title ? html`<span class="tex">${x.title}</span>` : shortAuthors(parseAuthors(x.authors ?? "[]")),
          html`<a class="paperlink" href="/${x.target}">${x.target}</a>`,
          { corner: html`<div class="nt-tools">${followButton(x.target, x.post, { style: "link", on: !!x.state, next: link(show, at(f.total)) })}</div>` },
        ),
    );
  } else {
    total = await count(env, u.id, show);
    const list = await entries(env, u.id, show, PER_PAGE, (at(total) - 1) * PER_PAGE);
    tex = hasTex(...list.flatMap((e) => [e.paper_title, e.post_title]));
    const items = await entryRows(env, list, { states: await followStates(env, u.id, list.map((e) => e.target)), next: link(show, at(total)) });
    const tz = typeof req.cf?.timezone === "string" ? req.cf.timezone : "UTC";
    body = sections(list, (e) => dayName(e.latest, tz), (_, i) => items[i]);
  }
  const n = at(total);
  const pages = Math.ceil(total / PER_PAGE);
  const pill = (s: Show, label: string, num?: number) => ({ href: link(s), label, current: s === show, ...(num ? { count: num } : {}) });
  return page(env, {
    title: "Notifications",
    noindex: true,
    cache: "no-store",
    width: "list",
    katex: tex,
    body: html`<div id="notifications">
${pageTitle("Notifications", html`<span class="nt-actions">${unread && show !== "following" ? markAll(link(show, n)) : ""}<a class="nt-text nt-settings" href="/account/notifications">${icons.notifySettings}Notification settings</a></span>`)}
<div class="nt-pills">${pills("Show", [pill("", "All"), pill("unread", "Unread", unread), pill("papers", "Your papers"), pill("conversations", "Conversations"), pill("following", "Following")])}</div>
${await emailInvite(env, u.id, "/notifications")}
${body.length ? body : html`<p class="mt-3 text-muted">${show === "unread" ? "All caught up." : "None yet."}</p>`}
${pager({ prev: n > 1 ? link(show, n - 1) : null, next: n < pages ? link(show, n + 1) : null, at: { page: n, pages }, label: "Notifications pages" })}
</div>`,
  });
}

async function panel(env: Env, u: User): Promise<Response> {
  const list = await entries(env, u.id, "", IN_PANEL);
  const unread = await count(env, u.id, "unread");
  const body = html`<div class="nt-head"><h2>Notifications</h2>${unread ? markAll("/notifications") : ""}</div>
<div class="nt-scroll">${list.length ? rows(await entryRows(env, list, { states: await followStates(env, u.id, list.map((e) => e.target)), next: "/notifications" })) : html`<p class="nt-none">None yet.</p>`}</div>
${await emailInvite(env, u.id, "/account/notifications")}
<a class="nt-foot" href="/notifications">See all</a>`;
  return new Response(body.value, { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", ...NO_STORE } });
}

// ---------------------------------------------------------------------------------------------
// routes

/** What app.js shows: the bell's count, and the Follow buttons of the paper it is on. `scans`: the
 *  unread news of scans of that paper, which its page may be showing already. `noEmail`: the account
 *  has no address to email, which the bell marks until its panel (and the way to add one) is opened. */
async function state(env: Env, userId: string, target: string | null): Promise<Record<string, unknown>> {
  const [unread, email] = await Promise.all([count(env, userId, "unread"), hasEmail(env, userId)]);
  const base = { unread, ...(email ? {} : { noEmail: true }) };
  if (!target || !TARGET_RE.test(target)) return base;
  const s = (await followStates(env, userId, [target])).get(target)!;
  const scans = unread
    ? await env.DB.prepare("SELECT actor AS bot, json_extract(data, '$.state') AS state FROM notifications WHERE user_id = ?1 AND read_at IS NULL AND kind = 'scan' AND target = ?2")
        .bind(userId, target)
        .all<{ bot: string; state: string }>()
    : { results: [] };
  return { ...base, ...s, scans: scans.results, news: unread ? await newsOn(env, userId, target) : [] };
}

/** What is unread about one paper, for its page to mark read as the person sees it: [the comment the
 *  notification is about (0: about the paper itself), the comment that shows it]. A change to an
 *  Issue shows on the Issue, whose thread may be folded. */
async function newsOn(env: Env, userId: string, target: string): Promise<[number, number][]> {
  const r = await env.DB.prepare(
    `SELECT DISTINCT COALESCE(comment, 0) AS c, COALESCE(CASE WHEN kind = 'state' THEN post ELSE comment END, 0) AS shown
       FROM notifications WHERE user_id = ?1 AND read_at IS NULL AND target = ?2 AND kind <> 'scan' LIMIT 500`,
  )
    .bind(userId, target)
    .all<{ c: number; shown: number }>();
  return r.results.map((x) => [x.c, x.shown]);
}

/** The paper (or manuscript) is there, and `post` is the first post of a conversation on it. */
async function followable(env: Env, target: string, post: number): Promise<boolean> {
  if (!TARGET_RE.test(target) || !Number.isInteger(post) || post < 0) return false;
  const r = await env.DB.prepare(
    `SELECT (EXISTS (SELECT 1 FROM papers WHERE id = ?1) OR EXISTS (SELECT 1 FROM manuscripts WHERE id = ?1 AND removed_at IS NULL))
        AND (?2 = 0 OR EXISTS (SELECT 1 FROM comments WHERE id = ?2 AND target = ?1 AND reply_to IS NULL)) AS ok`,
  )
    .bind(target, post)
    .first<{ ok: number }>();
  return !!r?.ok;
}

/** One of a person's notifications, for where it leads. */
const oneEntry = (env: Env, userId: string, id: number) =>
  env.DB.prepare(
    "SELECT n.kind, n.target, n.post, n.comment, n.data, (SELECT COALESCE(NULLIF(SUM(g.read_at IS NULL), 0), COUNT(*)) FROM notifications g WHERE g.user_id = n.user_id AND g.grp = n.grp) AS n FROM notifications n WHERE n.id = ?1 AND n.user_id = ?2",
  )
    .bind(id, userId)
    .first<Pick<Entry, "kind" | "target" | "post" | "comment" | "data" | "n">>();

export async function handleNotifications(req: Request, env: Env, url: URL): Promise<Response> {
  const part = PATH_RE.exec(url.pathname)![1] ?? "";
  if (part === "email") return handleEmailPage(req, env, url);
  const isPost = part === "read" || part === "unread" || part === "follow";
  if (isPost ? req.method !== "POST" : req.method !== "GET" && req.method !== "HEAD")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: isPost ? "POST" : "GET, HEAD", "content-type": "text/plain" } });
  const f = isPost ? await req.formData().catch(() => new FormData()) : new FormData();
  const field = (k: string) => String(f.get(k) ?? "");
  const wantsJson = part === "state" || (isPost && (req.headers.get("accept") ?? "").includes("application/json"));
  const target = field("target");
  const next = f.has("next") ? safeNext(field("next")) : TARGET_RE.test(target) ? `/${target}${field("post") ? `#comment-${Number(field("post"))}` : ""}` : "/notifications";

  const a = await requireUser(env, req);
  // A link in an email, opened where nobody or someone else is signed in.
  const key = /^\d+$/.test(part) ? url.searchParams.get("key") : null;
  const owner = key ? await keyOwner(env, key) : null;
  if (owner && (isAuthFailure(a) || a.user.id !== owner)) {
    const e = await oneEntry(env, owner, Number(part));
    return redirect303(e ? await hrefOf(env, e) : "/notifications");
  }
  if (isAuthFailure(a)) {
    if (wantsJson) return json({ error: a.code }, a.status, NO_STORE);
    if (part === "panel") return new Response(null, { status: a.status, headers: NO_STORE });
    return a.code === "signin"
      ? redirect303(`/account?next=${encodeURIComponent(isPost ? next : `${url.pathname}${url.search}`)}`)
      : messagePage(env, a.status, "Rejected", html`<p>Cross-site requests aren’t accepted.</p>`, { cache: "no-store" });
  }
  const u = a.user;
  if (part === "") return notificationsPage(env, req, url, u);
  if (part === "panel") return panel(env, u);
  if (part === "state") return json(await state(env, u.id, url.searchParams.get("on")), 200, NO_STORE);

  const now = new Date().toISOString();
  const markRead = (where: string, ...v: unknown[]) =>
    env.DB.prepare(`UPDATE notifications SET read_at = ?2 WHERE user_id = ?1 AND read_at IS NULL ${where}`).bind(u.id, now, ...v).run();
  const GROUP_OF = "AND grp = (SELECT grp FROM notifications WHERE id = ?3 AND user_id = ?1)";

  if (!isPost) {
    const id = Number(part);
    const e = await oneEntry(env, u.id, id);
    if (!e) return redirect303("/notifications");
    await markRead(GROUP_OF, id);
    // They are about to see the conversation: whatever else is new in it is read too.
    if (e.post && !several(e)) await markRead("AND post = ?3", e.post);
    return redirect303(await hrefOf(env, e));
  }
  let out: Record<string, unknown> = {};
  if (part === "read") {
    if (field("all")) await markRead("");
    else if (field("bot")) await markRead("AND kind = 'scan' AND target = ?3 AND actor = ?4", target, field("bot"));
    // Seen on the paper's page (app.js): these comments, or (0) what is about the paper itself.
    else if (f.has("seen")) {
      const seen = field("seen").split(",").map(Number).filter((n) => Number.isInteger(n) && n >= 0).slice(0, 500);
      await markRead("AND kind <> 'scan' AND target = ?3 AND COALESCE(comment, 0) IN (SELECT value FROM json_each(?4))", target, JSON.stringify(seen));
    }
    else await markRead(GROUP_OF, Number(field("id")));
    out = { at: now };
  } else if (part === "unread") {
    await env.DB.prepare("UPDATE notifications SET read_at = NULL WHERE user_id = ?1 AND read_at = ?2").bind(u.id, field("at")).run();
  } else {
    const post = Number(field("post") || 0);
    const on = field("on");
    if (!["", "0", "1"].includes(on) || !(await followable(env, target, post)))
      return wantsJson ? json({ error: "not_found" }, 404, NO_STORE) : messagePage(env, 404, "Not found", html`<p>That paper or conversation isn’t here.</p>`, { cache: "no-store" });
    const r = await setFollow(env, u.id, target, post, on === "" ? null : on === "1" ? 1 : 0);
    if (r === "limit") return wantsJson ? json({ error: "limit" }, 429, NO_STORE) : messagePage(env, 429, "Too many", html`<p>You follow as many as one account can.</p>`, { cache: "no-store" });
    out = r;
  }
  return wantsJson ? json({ ...out, ...(await state(env, u.id, target)) }, 200, NO_STORE) : redirect303(next);
}
