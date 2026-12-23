// The two counts a list shows for each paper or manuscript (ui.ts paperCounts): its comments, and
// how many bots have read the copy we serve. What counts as a read is loadScans'
// (scans.ts): the bot's own report. Here for a whole page of papers in one trip to the database; scans.test.ts holds the two to each other.
import { commentCounts, type Env } from "./db";
import type { PaperCounts } from "./ui";

/** How long a bot may be away (paused, down) and keep Run now: until then a request waits for it. After that, as for
 *  a bot that never took requests, the button is Request review, which goes to the people who manage it. */
export const AWAY_MS = 7 * 86400_000;
export const ASK_MS = 30 * 86400_000; // a request nobody started for this long lapses
export const QUIET_MS = 30 * 60_000; // a run that hasn't reported for this long counts as failed
export const APPROVED = "u.bot_bio IS NOT NULL AND u.bot_approved_at IS NOT NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL";
/** An approved bot still at work: a retired one keeps its page and comments, but is on no list of bots. */
export const ACTIVE = `${APPROVED} AND u.bot_retired_at IS NULL`;

export type State = "requested" | "running" | "done" | "failed";

/** What a scan's row means now: a request the bot never started is as if nobody asked (null), and a
 *  run that went quiet has failed. */
export function live(r: { state: State; requested_at: string | null; updated_at: string }, now: number): State | null {
  if (r.state === "requested") return now - Date.parse(r.requested_at ?? r.updated_at) > ASK_MS ? null : "requested";
  if (r.state === "running") return now - Date.parse(r.updated_at) > QUIET_MS ? "failed" : "running";
  return r.state;
}

/** For each id that any bot at work read, how many read the copy we serve. Empty on an error. */
async function botCounts(env: Env, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const list = JSON.stringify([...new Set(ids)]);
  try {
    // The copy we serve, as targetVersions (comments.ts) finds it.
    const r = await env.DB.prepare(
      `WITH cur AS (
         SELECT p.id, (SELECT v.stamp FROM versions v WHERE v.paper_id = p.id AND (v.r2_key = p.pdf_key OR lower(v.sha256) = lower(p.pdf_sha256))
                   ORDER BY v.r2_key = p.pdf_key DESC, v.captured_at DESC, v.id DESC LIMIT 1) AS version
           FROM papers p WHERE p.id IN (SELECT value FROM json_each(?1))
         UNION ALL
         SELECT m.id, (SELECT CAST(max(v) AS TEXT) FROM manuscript_versions WHERE manuscript_id = m.id)
           FROM manuscripts m WHERE m.removed_at IS NULL AND m.id IN (SELECT value FROM json_each(?1)))
       SELECT cur.id, count(*) AS n FROM cur CROSS JOIN scans s ON s.target = cur.id AND s.version = cur.version AND +s.state = 'done'
         JOIN users u ON u.id = s.bot_id WHERE ${ACTIVE} GROUP BY cur.id`,
    )
      .bind(list)
      .all<{ id: string; n: number }>();
    return new Map(r.results.map((x) => [x.id, Number(x.n)]));
  } catch (e) {
    console.error("bot counts", e instanceof Error ? e.message : String(e));
    return new Map();
  }
}

/** What a list shows for each of its papers and manuscripts. */
export async function listCounts(env: Env, ids: string[]): Promise<(id: string) => PaperCounts> {
  const [comments, bots] = await Promise.all([commentCounts(env, ids), botCounts(env, ids)]);
  return (id) => ({ comments: comments.get(id) ?? 0, bots: bots.get(id) });
}
