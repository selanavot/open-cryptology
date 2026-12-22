// The two counts a list shows for each paper or manuscript (ui.ts paperCounts): its comments, and
// how many of the bots on its page have read the copy we serve ("1/2", as the Bot scans box's
// heading says it). The rules for who is in that box are loadScans' (scans.ts), here for a whole
// page of papers in one trip to the database; scans.test.ts holds the two to each other.
import { commentCounts, type Env } from "./db";
import type { PaperCounts } from "./ui";

/** How long a bot may be away (paused, down) before we take it as gone: until then it keeps its row and Run now on
 *  every page, and a request waits for it. After that its button goes, and a request it never started lapses. */
export const AWAY_MS = 7 * 86400_000;
export const QUIET_MS = 30 * 60_000; // a run that hasn't reported for this long counts as failed
export const APPROVED = "u.bot_bio IS NOT NULL AND u.bot_approved_at IS NOT NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL";
/** An approved bot still at work: a retired one keeps its page and comments, but is on no list of bots. */
export const ACTIVE = `${APPROVED} AND u.bot_retired_at IS NULL`;

export type State = "requested" | "running" | "done" | "failed";

/** What a scan's row means now: a request the bot never started is as if nobody asked (null), and a
 *  run that went quiet has failed. */
export function live(r: { state: State; requested_at: string | null; updated_at: string }, now: number): State | null {
  if (r.state === "requested") return now - Date.parse(r.requested_at ?? r.updated_at) > AWAY_MS ? null : "requested";
  if (r.state === "running") return now - Date.parse(r.updated_at) > QUIET_MS ? "failed" : "running";
  return r.state;
}

type Bots = NonNullable<PaperCounts["bots"]>;

interface Scan {
  bot_id: string;
  target: string;
  version: string;
  state: State;
  requested_at: string | null;
  updated_at: string;
}

/** For each id that has any bot on its page: how many read the copy we serve, of how many. Empty on an error. */
async function botCounts(env: Env, ids: string[]): Promise<Map<string, Bots>> {
  const out = new Map<string, Bots>();
  if (!ids.length) return out;
  const list = JSON.stringify([...new Set(ids)]);
  const now = Date.now();
  try {
    // Bot ids are 'bot-<handle>': the range keeps to them by the users' key. `+user_id` keeps the
    // comments query on the (target) index rather than every bot comment ever.
    const [bots, scans, posts, papers] = await env.DB.batch([
      env.DB.prepare(
        `SELECT u.id, (SELECT listening_at FROM scan_bots b WHERE b.bot_id = u.id) AS listening_at,
                EXISTS (SELECT 1 FROM scans s WHERE s.bot_id = u.id AND s.state <> 'requested') AS reports
           FROM users u WHERE u.id >= 'bot-' AND u.id < 'bot.' AND ${ACTIVE}`,
      ),
      env.DB.prepare("SELECT bot_id, target, version, state, requested_at, updated_at FROM scans WHERE target IN (SELECT value FROM json_each(?1))").bind(list),
      env.DB.prepare(
        `SELECT DISTINCT user_id AS bot_id, target, version FROM comments
          WHERE target IN (SELECT value FROM json_each(?1)) AND +user_id >= 'bot-' AND +user_id < 'bot.' AND reply_to IS NULL AND state = 'visible' AND posted_by IS NULL`,
      ).bind(list),
      // The copy we serve, as targetVersions (comments.ts) finds it.
      env.DB.prepare(
        `SELECT p.id, p.withdrawn, (SELECT v.stamp FROM versions v WHERE v.paper_id = p.id AND (v.r2_key = p.pdf_key OR lower(v.sha256) = lower(p.pdf_sha256))
                   ORDER BY v.r2_key = p.pdf_key DESC, v.captured_at DESC, v.id DESC LIMIT 1) AS current
           FROM papers p WHERE p.id IN (SELECT value FROM json_each(?1))
         UNION ALL
         SELECT m.id, m.withdrawn_at IS NOT NULL, (SELECT CAST(max(v) AS TEXT) FROM manuscript_versions WHERE manuscript_id = m.id)
           FROM manuscripts m WHERE m.removed_at IS NULL AND m.id IN (SELECT value FROM json_each(?1))`,
      ).bind(list),
    ]);
    const key = (bot: string, target: string) => `${bot} ${target}`;
    const scanned = new Map<string, Scan[]>();
    for (const r of scans.results as Scan[]) {
      const k = key(r.bot_id, r.target);
      scanned.set(k, [...(scanned.get(k) ?? []), r]);
    }
    const posted = new Map<string, (string | null)[]>();
    for (const r of posts.results as { bot_id: string; target: string; version: string | null }[]) {
      const k = key(r.bot_id, r.target);
      posted.set(k, [...(posted.get(k) ?? []), r.version]);
    }
    for (const p of papers.results as { id: string; withdrawn: number; current: string | null }[]) {
      let done = 0;
      let total = 0;
      for (const b of bots.results as { id: string; listening_at: string | null; reports: number }[]) {
        const mine = scanned.get(key(b.id, p.id)) ?? [];
        const versions = posted.get(key(b.id, p.id));
        const onCur = p.current ? mine.find((r) => r.version === p.current) : undefined;
        const st = onCur ? live(onCur, now) : null;
        // A bot that reports no scans has read what it posted about.
        const read = !!p.current && (mine.some((r) => r.state === "done" && r.version === p.current) || (!b.reports && !!versions?.includes(p.current)));
        const takes = !!b.listening_at && now - Date.parse(b.listening_at) < AWAY_MS;
        const canRun = !p.withdrawn && takes && !!p.current && !read;
        const there = read || st === "requested" || st === "running" || st === "failed" || canRun || !!versions || mine.some((r) => r.state === "done");
        if (!there) continue;
        total++;
        if (read) done++;
      }
      if (total) out.set(p.id, { done, total });
    }
  } catch (e) {
    console.error("bot counts", e instanceof Error ? e.message : String(e));
  }
  return out;
}

/** What a list shows for each of its papers and manuscripts. */
export async function listCounts(env: Env, ids: string[]): Promise<(id: string) => PaperCounts> {
  const [comments, bots] = await Promise.all([commentCounts(env, ids), botCounts(env, ids)]);
  return (id) => ({ comments: comments.get(id) ?? 0, bots: bots.get(id) });
}
