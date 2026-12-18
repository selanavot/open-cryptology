// The public event stream: GET /api/events?after=<cursor>&limit=<n> (docs: llms.txt, docs/EVENTS.md).
// Table: the "events" section of db/schema.sql. Append-only; each row is written in the same D1
// batch as the change it records, by the code that makes the change (here: comments.ts,
// moderation.ts, manuscripts.ts, publish.ts; outside the Worker:
// pipeline/harvest_remote.py and harvest_oai.py).
// Events are pointers, not content: a type, ids, a version where one applies, and a time.
// Readers fetch the current state from the rest of the API, so text that was since deleted or
// hidden is never served again from here. Only things that were public when they happened.
import type { Env } from "./db";
import { json } from "./pages";

export const EVENT_TYPES = [
  "paper.new", // harvest: a paper appeared on ePrint
  "paper.version", // a PDF copy went live (upload accepted or approved); version = its stamp
  "paper.withdrawn", // harvest: withdrawn on ePrint
  "manuscript.new", // version = 1
  "manuscript.version", // a manuscript's new version
  "manuscript.withdrawn", // by its uploader; its versions stay
  "manuscript.removed", // its files and text were deleted
  "comment.new", // posts and replies: reply_to, kind, version
  "comment.edited", // its text changed, or a hidden comment is shown again
  "comment.deleted", // no longer shown: deleted by its author, or hidden
  "issue.state", // an Issue was closed or reopened: state, reply (the event reply)
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Pages are at most this long; a full page never changes, so it is cached for long. */
export const PAGE_MAX = 200;

/** SQL that appends one event, for an `INSERT INTO events (at, type, target, comment, data) ...`. */
export const EVENT_COLS = "INSERT INTO events (at, type, target, comment, data)";

/** An event with fixed values, for a batch. data: extra pointer fields (JSON object). */
export function eventStmt(env: Env, type: EventType, at: string, target: string | null, comment: number | null = null, data: Record<string, unknown> | null = null) {
  return env.DB.prepare(`${EVENT_COLS} VALUES (?1, ?2, ?3, ?4, ?5)`).bind(at, type, target, comment, data ? JSON.stringify(data) : null);
}

/** comment.new for the comment the previous statement in the batch just inserted (it inserts
 *  nothing if that statement inserted nothing). */
export function newCommentEvent(env: Env, userId: string, at: string) {
  return env.DB.prepare(
    `${EVENT_COLS} SELECT created_at, 'comment.new', target, id, json_object('reply_to', reply_to, 'kind', kind, 'version', version)
       FROM comments WHERE changes() > 0 AND id = last_insert_rowid() AND user_id = ?1 AND created_at = ?2`,
  ).bind(userId, at);
}

/** paper.version for an upload's version row, if the previous statement (INSERT INTO versions,
 *  publish.ts) inserted it. */
export function paperVersionEvent(env: Env, paperId: string, stamp: string, at: string) {
  return env.DB.prepare(`${EVENT_COLS} SELECT ?3, 'paper.version', ?1, NULL, json_object('version', ?2) WHERE changes() > 0`).bind(paperId, stamp, at);
}

interface Row {
  id: number;
  at: string;
  type: EventType;
  target: string | null;
  comment: number | null;
  data: string | null;
}

const MANUSCRIPT_ID = /^\d{4}-\d{2}-\d{2}\/\d+$/;

/** One event as the API shows it. */
export function eventJson(r: Row): Record<string, unknown> {
  const out: Record<string, unknown> = { id: String(r.id), type: r.type, at: r.at };
  if (r.target) out[MANUSCRIPT_ID.test(r.target) ? "manuscript" : "paper"] = r.target;
  if (r.comment != null) out.comment = r.comment;
  if (r.data) Object.assign(out, JSON.parse(r.data));
  return out;
}

const bad = (message: string) => json({ error: "bad_request", message }, 400, "public, max-age=3600");

/** GET /api/events: oldest first, after the cursor. Full pages are cached for a day (they can't
 *  change), the last page for 30 seconds. */
export async function apiEvents(env: Env, req: Request, url: URL): Promise<Response> {
  const a = url.searchParams.get("after") ?? "0";
  const l = url.searchParams.get("limit") ?? String(PAGE_MAX);
  if (!/^\d{1,15}$/.test(a)) return bad('after is a cursor: "0" for the start, or the "next" of the previous page.');
  if (!/^\d{1,3}$/.test(l) || Number(l) < 1 || Number(l) > PAGE_MAX) return bad(`limit is 1 to ${PAGE_MAX}.`);
  const after = Number(a);
  const limit = Number(l);
  // One cache entry per (after, limit), whatever else the URL carries.
  const key = new Request(`${url.origin}/api/events?after=${after}&limit=${limit}`);
  try {
    const hit = await caches.default.match(key);
    if (hit) return hit;
  } catch {
    /* no Cache API (tests): read D1 */
  }
  const r = await env.DB.prepare("SELECT id, at, type, target, comment, data FROM events WHERE id > ?1 ORDER BY id LIMIT ?2").bind(after, limit).all<Row>();
  const rows = r.results ?? [];
  const next = rows.length ? rows[rows.length - 1].id : after;
  const full = rows.length === limit;
  const res = json({ events: rows.map(eventJson), next: String(next) }, 200, full ? "public, max-age=86400, immutable" : "public, max-age=30");
  if (req.method === "GET") {
    try {
      await caches.default.put(key, res.clone());
    } catch {
      /* ignore */
    }
  }
  return res;
}
