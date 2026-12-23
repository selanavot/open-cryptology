// Writes notifications (table notifications, db/schema.sql) from what happened: the public event
// stream (events.ts) and the authorship log (authors.ts). One reader, fanOut(), picks up where it
// left off (meta notify_event, notify_author); index.ts runs it after every request that changed
// something, and every hour for what the metadata harvest adds. Each row's key names what happened, so
// runs that overlap write nothing twice. Who hears of what: docs/NOTIFICATIONS.md.
import { mentionHandles } from "./comments";
import type { Env } from "./db";
import { OWN_SQL } from "./follows";

export type NotificationKind = "post" | "reply" | "reply_you" | "mention" | "state" | "version" | "withdrawn" | "scan" | "ask" | "author";

/** What a person can turn off (Settings → Notifications, users.email_skip). Off, it makes no
 *  notification at all: the bell and the emails show the same. Each notification is one of the first
 *  three; "bots" is whatever a bot did, of any of them. "asks" is a choice only for people who manage bots. */
export type NotifyType = "you" | "papers" | "following" | "bots" | "asks";
export const TYPES: [NotifyType, string][] = [
  ["you", "Replies and mentions"],
  ["papers", "Your papers"],
  ["following", "Papers and conversations you follow"],
  ["bots", "Include comments from bots"],
  ["asks", "Review requests for your bots"],
];
export const skipped = (s: string | null | undefined): Set<NotifyType> => new Set((s ?? "").split(" ").filter((t): t is NotifyType => TYPES.some(([k]) => k === t)));
/** Whether a person who turned `skip` off hears of this: said to them (`yours`: their own Issue, for
 *  a state), on a paper of theirs (`own`), or on something they follow. How their scan or their
 *  authorship request ended they always do: they asked. */
export function wants(skip: Set<NotifyType>, n: { kind: string; own: boolean; yours: boolean; bot: boolean }): boolean {
  if (n.kind === "ask") return !skip.has("asks");
  if (n.kind === "scan" || n.kind === "author") return true;
  const type: NotifyType = n.kind === "reply_you" || n.kind === "mention" || (n.kind === "state" && n.yours) ? "you" : n.own ? "papers" : "following";
  return !skip.has(type) && !(n.bot && skip.has("bots"));
}

interface Note {
  user: string;
  key: string;
  grp?: string; // default: the key, so a row of its own
  kind: NotificationKind;
  target: string;
  post?: number;
  comment?: number;
  actor?: string | null;
  data?: Record<string, unknown>;
  at: string;
  /** For wants(): on a paper of the person's; done by a bot. */
  own?: boolean;
  bot?: boolean;
}

const PAGE = 100; // events read at a time
const PAGES = 20; // and how many times in one run

/** What shows as one notification: everything that happens in one conversation, its first post
 *  included; but a bot's posts on one paper on one day go together, as they come in bursts. */
const postGroup = (target: string, actor: string, at: string) => `p:${target}:${actor}:${at.slice(0, 10)}`;
const threadGroup = (post: number) => `t:${post}`;

const COLS = "(user_id, key, grp, kind, target, post, comment, actor, data, at)";

function insertNotes(env: Env, notes: Note[]): D1PreparedStatement {
  const rows = notes.map((n) => [n.user, n.key, n.grp ?? n.key, n.kind, n.target, n.post ?? null, n.comment ?? null, n.actor ?? null, n.data ? JSON.stringify(n.data) : null, n.at]);
  const cols = Array.from({ length: 10 }, (_, i) => `json_extract(value, '$[${i}]')`).join(", ");
  // Not for a comment deleted since it was read, by a run that has already handled the deletion.
  return env.DB.prepare(
    `INSERT OR IGNORE INTO notifications ${COLS} SELECT ${cols} FROM json_each(?1)
      WHERE json_extract(value, '$[6]') IS NULL OR EXISTS (SELECT 1 FROM comments WHERE id = json_extract(value, '$[6]') AND state = 'visible')`,
  ).bind(JSON.stringify(rows));
}

const moveCursor = (env: Env, key: string, to: number) =>
  env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)",
  ).bind(key, String(to));

/** Turn everything new into notifications. */
export async function fanOut(env: Env): Promise<void> {
  const at = await env.DB.prepare(
    `SELECT (SELECT value FROM meta WHERE key = 'notify_event') AS event, (SELECT value FROM meta WHERE key = 'notify_author') AS author,
            (SELECT MAX(id) FROM events) AS last_event, (SELECT MAX(id) FROM author_log) AS last_author`,
  ).first<{ event: string | null; author: string | null; last_event: number | null; last_author: number | null }>();
  if (!at) return;
  const last = { event: at.last_event ?? 0, author: at.last_author ?? 0 };
  // No cursor: start from here rather than from the beginning.
  let event = Number(at.event ?? last.event);
  let author = Number(at.author ?? last.author);
  for (let i = 0; i < PAGES && event < last.event; i++) event = await fromEvents(env, event);
  for (let i = 0; i < PAGES && author < last.author; i++) author = await fromAuthorLog(env, author);
}

// ---------------------------------------------------------------------------------------------
// the event stream

interface EventRow {
  id: number;
  at: string;
  type: string;
  target: string | null;
  comment: number | null;
  data: string | null;
}
interface CommentRow {
  id: number;
  target: string;
  state: string;
  body: string;
  reply_to: number | null;
  owner: string;
  bot: number; // the owner is one
  root: number;
  root_owner: string;
  parent_owner: string | null;
  posted_by: string | null; // who wrote it, when posted as an organization or its bot
}

/** Comments by id, each with who wrote it, its conversation's first post and whom it answers
 *  (accounts after merges). */
async function loadComments(env: Env, ids: number[]): Promise<Map<number, CommentRow>> {
  if (!ids.length) return new Map();
  const owner = (id: string) => `(SELECT COALESCE(u.merged_into, u.id) FROM comments x JOIN users u ON u.id = x.user_id WHERE x.id = ${id})`;
  const r = await env.DB.prepare(
    `WITH RECURSIVE up(id, root, next) AS (
       SELECT id, id, reply_to FROM comments WHERE id IN (SELECT value FROM json_each(?1))
       UNION ALL SELECT up.id, p.id, p.reply_to FROM up JOIN comments p ON p.id = up.next)
     SELECT c.id, c.target, c.state, c.body, c.reply_to, up.root, ${owner("c.id")} AS owner, (SELECT bot_bio IS NOT NULL FROM users WHERE id = c.user_id) AS bot, ${owner("up.root")} AS root_owner, ${owner("c.reply_to")} AS parent_owner,
            (SELECT COALESCE(merged_into, id) FROM users WHERE id = c.posted_by) AS posted_by
       FROM up JOIN comments c ON c.id = up.id WHERE up.next IS NULL`,
  )
    .bind(JSON.stringify(ids))
    .all<CommentRow>();
  return new Map(r.results.map((c) => [c.id, c]));
}

/** Who follows `targets`, and whose they are. */
async function loadFollowers(env: Env, targets: string[]) {
  const list = JSON.stringify(targets);
  const [rows, own] = await env.DB.batch([
    env.DB.prepare("SELECT user_id, target, post, state FROM follows WHERE target IN (SELECT value FROM json_each(?1))").bind(list),
    env.DB.prepare(
      `SELECT a.target, COALESCE(u.merged_into, u.id) AS user_id FROM paper_authors a JOIN users u ON u.id = a.user_id
        WHERE a.removed_at IS NULL AND a.target IN (SELECT value FROM json_each(?1))
       UNION SELECT m.id, COALESCE(u.merged_into, u.id) FROM manuscripts m JOIN users u ON u.id = m.uploader_id
        WHERE m.removed_at IS NULL AND m.id IN (SELECT value FROM json_each(?1))`,
    ).bind(list),
  ]);
  const choice = new Map<string, boolean>(); // "user target post" -> follows?
  const people = new Map<string, Set<string>>(); // target -> everyone with a row there, and its authors
  const authors = new Set<string>(); // "user target"
  const add = (target: string, user: string) => people.set(target, (people.get(target) ?? new Set()).add(user));
  for (const r of rows.results as { user_id: string; target: string; post: number; state: number }[]) {
    choice.set(`${r.user_id} ${r.target} ${r.post}`, !!r.state);
    add(r.target, r.user_id);
  }
  for (const r of own.results as { user_id: string; target: string }[]) {
    authors.add(`${r.user_id} ${r.target}`);
    add(r.target, r.user_id);
  }
  return {
    people: (target: string) => [...(people.get(target) ?? [])],
    isAuthor: (user: string, target: string) => authors.has(`${user} ${target}`),
    /** The person's own choice for a paper (post 0) or conversation, if they made one. */
    choice: (user: string, target: string, post: number) => choice.get(`${user} ${target} ${post}`),
  };
}

/** One page of events after `cursor`; returns the new cursor. */
async function fromEvents(env: Env, cursor: number): Promise<number> {
  const events = (await env.DB.prepare("SELECT id, at, type, target, comment, data FROM events WHERE id > ?1 ORDER BY id LIMIT ?2").bind(cursor, PAGE).all<EventRow>()).results;
  if (!events.length) return Infinity;
  const data = new Map(events.map((e) => [e.id, (e.data ? JSON.parse(e.data) : {}) as Record<string, unknown>]));
  // The comment an event is about; for an Issue's new state, the line it left in the conversation.
  const about = (e: EventRow) => (e.type === "comment.new" ? e.comment : e.type === "issue.state" ? Number(data.get(e.id)!.reply) : null);
  const comments = await loadComments(env, events.flatMap((e) => about(e) ?? []));
  const f = await loadFollowers(env, [...new Set(events.flatMap((e) => e.target ?? []))]);
  const versions = events.filter((e) => e.type === "paper.version").map((e) => e.target!);
  const first = new Map(
    versions.length
      ? (
          await env.DB.prepare("SELECT paper_id, MIN(stamp) AS stamp FROM versions WHERE paper_id IN (SELECT value FROM json_each(?1)) GROUP BY paper_id")
            .bind(JSON.stringify(versions))
            .all<{ paper_id: string; stamp: string }>()
        ).results.map((v) => [v.paper_id, v.stamp])
      : [],
  );

  const notes: Note[] = [];
  const gone: number[] = []; // comments no longer shown
  const removed: string[] = []; // manuscripts no longer there
  for (const e of events) {
    const target = e.target;
    if (!target) continue;
    const d = data.get(e.id)!;
    if (e.type === "comment.deleted" && e.comment) gone.push(e.comment);
    else if (e.type === "manuscript.removed") removed.push(target);
    else if (e.type === "comment.new" || e.type === "issue.state") {
      const c = comments.get(about(e)!);
      if (!c || c.state !== "visible") continue;
      const state = e.type === "issue.state";
      const mentioned = new Set(mentionHandles(c.body));
      const base = { key: `c:${c.id}`, grp: threadGroup(c.root), target, post: c.root, comment: c.id, actor: c.owner, at: e.at };
      for (const user of new Set([...f.people(target), ...mentioned, ...(c.parent_owner ? [c.parent_owner] : [])])) {
        if (user === c.posted_by) continue;
        const here = f.choice(user, target, c.root);
        const own = f.isAuthor(user, target);
        const follows = here ?? f.choice(user, target, 0) ?? own;
        const answered = user === c.parent_owner && here !== false;
        const note = { ...base, user, own, bot: !!c.bot };
        if (mentioned.has(user)) notes.push({ ...note, kind: "mention" });
        else if (!follows && !answered) continue;
        else if (state) notes.push({ ...note, kind: "state", data: { state: d.state, yours: user === c.root_owner } });
        else if (c.reply_to === null) notes.push({ ...note, kind: "post", ...(c.bot ? { grp: postGroup(target, c.owner, e.at) } : {}) });
        else notes.push({ ...note, kind: answered ? "reply_you" : "reply" });
      }
    } else if (e.type === "paper.version" || e.type === "manuscript.version" || e.type === "paper.withdrawn" || e.type === "manuscript.withdrawn") {
      // News to readers, not to the authors, whose doing it is.
      const kind = e.type.endsWith(".withdrawn") ? "withdrawn" : "version";
      for (const user of f.people(target))
        if (f.choice(user, target, 0) && !f.isAuthor(user, target))
          notes.push({ user, key: `e:${e.id}`, kind, target, at: e.at, ...(kind === "version" ? { data: { first: first.get(target) === d.version } } : {}) });
    }
  }

  const to = events[events.length - 1].id;
  await env.DB.batch([
    ...(notes.length ? [insertNotes(env, await toPeople(env, notes))] : []),
    ...(gone.length ? [env.DB.prepare("DELETE FROM notifications WHERE comment IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(gone))] : []),
    ...(removed.length ? ["notifications", "follows"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE target IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(removed))) : []),
    moveCursor(env, "notify_event", to),
  ]);
  return to;
}

/** The notes that go to a person with a live account (after merges), none about their own doing or
 *  of a kind they turned off. */
async function toPeople(env: Env, notes: Note[]): Promise<Note[]> {
  const r = await env.DB.prepare(
    `SELECT u.id AS asked, e.id, e.email_skip FROM users u JOIN users e ON e.id = COALESCE(u.merged_into, u.id)
      WHERE e.deleted_at IS NULL AND e.bot_bio IS NULL AND u.id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify([...new Set(notes.map((n) => n.user))]))
    .all<{ asked: string; id: string; email_skip: string | null }>();
  const live = new Map(r.results.map((x) => [x.asked, { id: x.id, skip: skipped(x.email_skip) }]));
  return notes.flatMap((n) => {
    const to = live.get(n.user);
    return to && to.id !== n.actor && wants(to.skip, { kind: n.kind, own: !!n.own, yours: !!n.data?.yours, bot: !!n.bot }) ? [{ ...n, user: to.id }] : [];
  });
}

// ---------------------------------------------------------------------------------------------
// the authorship log

/** One page of the log after `cursor`: a new author finds what is already posted on the paper, and
 *  hears of a maintainer's decision, or of being named on a manuscript. Returns the new cursor. */
async function fromAuthorLog(env: Env, cursor: number): Promise<number> {
  const rows = (
    await env.DB.prepare(
      `SELECT l.id, l.at, l.target, l.event, l.via, COALESCE(u.merged_into, u.id) AS user,
              l.id > (SELECT CAST(COALESCE((SELECT value FROM meta WHERE key = 'notify_decisions_after'), '0') AS INTEGER)) AS tell,
              (SELECT COALESCE(o.merged_into, o.id) FROM manuscripts m JOIN users o ON o.id = m.uploader_id WHERE m.id = l.target) AS uploader
         FROM author_log l JOIN users u ON u.id = l.user_id WHERE l.id > ?1 ORDER BY l.id LIMIT ?2`,
    )
      .bind(cursor, PAGE)
      .all<{ id: number; at: string; target: string; event: string; via: string | null; user: string; tell: number; uploader: string | null }>()
  ).results;
  if (!rows.length) return Infinity;
  const notes: Note[] = [];
  const posts: D1PreparedStatement[] = [];
  for (const l of rows) {
    const linked = l.event === "linked" || l.event === "approved";
    if (l.tell && (l.event === "approved" || l.event === "declined" || (l.event === "linked" && l.via === "manuscript-orcid" && l.user !== l.uploader)))
      notes.push({ user: l.user, key: `a:${l.id}`, kind: "author", target: l.target, at: l.at, data: { linked } });
    if (linked)
      posts.push(
        env.DB.prepare(
          // For the bell only: they were posted before the person was an author, so they aren't news to email.
          `INSERT OR IGNORE INTO notifications (user_id, key, grp, kind, target, post, comment, actor, data, at, emailed_at)
           SELECT ?1, 'c:' || c.id, CASE WHEN o.bot_bio IS NULL THEN 't:' || c.id ELSE 'p:' || c.target || ':' || o.id || ':' || substr(c.created_at, 1, 10) END, 'post', c.target, c.id, c.id, o.id, NULL, c.created_at, c.created_at
             FROM comments c JOIN users u ON u.id = c.user_id JOIN users o ON o.id = COALESCE(u.merged_into, u.id)
            WHERE c.target = ?2 AND c.reply_to IS NULL AND c.state = 'visible' AND o.id != ?1 AND c.target IN (${OWN_SQL(1)})
              AND NOT EXISTS (SELECT 1 FROM follows f WHERE f.user_id = ?1 AND f.target = c.target AND f.state = 0 AND f.post IN (0, c.id))
              AND NOT EXISTS (SELECT 1 FROM users s WHERE s.id = ?1 AND (' ' || s.email_skip || ' ' LIKE '% papers %' OR (o.bot_bio IS NOT NULL AND ' ' || s.email_skip || ' ' LIKE '% bots %')))`,
        ).bind(l.user, l.target),
      );
  }
  const to = rows[rows.length - 1].id;
  await env.DB.batch([...(notes.length ? [insertNotes(env, await toPeople(env, notes))] : []), ...posts, moveCursor(env, "notify_author", to)]);
  return to;
}

/** For requests.ts, right after someone asked for a review (at `at`): tell the people who manage the bot, its
 *  organization's account and everyone in it, unless they turned these off or know others wait for that paper. Not
 *  who asked. */
export const reviewAsked = (env: Env, botId: string, target: string, userId: string, at: string): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT OR IGNORE INTO notifications ${COLS}
     SELECT u.id, 'q:' || r.id || ':' || r.requested_at, 'q:' || r.bot_id || ':' || r.target, 'ask', r.target, NULL, NULL, r.bot_id, NULL, r.requested_at
       FROM review_requests r JOIN users b ON b.id = r.bot_id JOIN users u ON u.deleted_at IS NULL
        AND (u.id = b.bot_owner OR u.id IN (SELECT a.user_id FROM bot_admins a WHERE a.bot_id = b.bot_owner))
        AND ' ' || COALESCE(u.email_skip, '') || ' ' NOT LIKE '% asks %'
      WHERE r.user_id = ?3 AND r.bot_id = ?1 AND r.target = ?2 AND r.requested_at = ?4 AND r.closed IS NULL
        AND NOT EXISTS (SELECT 1 FROM review_requests o WHERE o.bot_id = ?1 AND o.target = ?2 AND o.closed IS NULL AND o.id <> r.id)`,
  ).bind(botId, target, userId, at);

/** For requests.ts, when the bot has read a paper people asked it to review: tell each of them. */
export const reviewDone = (env: Env, botId: string, target: string, at: string): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT OR IGNORE INTO notifications ${COLS}
     SELECT u.id, 'r:' || r.id || ':' || r.requested_at, 'r:' || r.id || ':' || r.requested_at, 'scan', r.target, NULL, NULL, r.bot_id,
            json_object('state', 'done'), ?3
       FROM review_requests r JOIN users u ON u.id = r.user_id AND u.deleted_at IS NULL
      WHERE r.bot_id = ?1 AND r.target = ?2 AND r.closed IS NULL`,
  ).bind(botId, target, at);

/** For scans.ts, after a bot reports on its run: tell whoever asked for it that it ended. Once per
 *  request, and again only if it had failed and is now done. */
export const scanEnded = (env: Env, botId: string, target: string, version: string): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO notifications ${COLS}
     SELECT u.id, 's:' || s.id || ':' || s.requested_at, 's:' || s.id || ':' || s.requested_at, 'scan', s.target, NULL, NULL, s.bot_id,
            json_object('state', s.state), s.updated_at
       FROM scans s JOIN users u ON u.id = s.requested_by AND u.deleted_at IS NULL
      WHERE s.bot_id = ?1 AND s.target = ?2 AND s.version = ?3 AND s.state IN ('done', 'failed')
     ON CONFLICT (user_id, key) DO UPDATE SET data = excluded.data, at = excluded.at, read_at = NULL, emailed_at = NULL
      WHERE json_extract(notifications.data, '$.state') = 'failed' AND json_extract(excluded.data, '$.state') = 'done'`,
  ).bind(botId, target, version);
