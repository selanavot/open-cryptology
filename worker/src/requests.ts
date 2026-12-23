// Requests for a review (Request review, scans.ts), for a bot that takes no runs itself: one row per person,
// bot and paper (review_requests). Only that person sees that they asked. The people who manage the bot see
// how many asked for each paper, never who, on the paper and on the bot's page in Settings. A request stays
// open until the bot has read the copy we serve (closed 'done', and whoever asked hears of it) or those people
// ignore it (closed 'ignored', and nobody is told). It never lapses, and a new version doesn't end it.
import type { Env } from "./db";
import { reviewAsked, reviewDone } from "./notify";

const OPEN = "closed IS NULL";

/** The bots `userId` is waiting for on this paper. */
export const askedBy = async (env: Env, target: string, userId: string): Promise<string[]> =>
  (await env.DB.prepare(`SELECT bot_id FROM review_requests WHERE user_id = ?1 AND target = ?2 AND ${OPEN}`).bind(userId, target).all<{ bot_id: string }>()).results.map((r) => r.bot_id);

/** How many people wait for each of `bots` on this paper. */
export async function waiting(env: Env, target: string, bots: string[]): Promise<Map<string, number>> {
  if (!bots.length) return new Map();
  const r = await env.DB.prepare(`SELECT bot_id, count(*) AS n FROM review_requests WHERE target = ?1 AND ${OPEN} AND bot_id IN (SELECT value FROM json_each(?2)) GROUP BY bot_id`)
    .bind(target, JSON.stringify(bots))
    .all<{ bot_id: string; n: number }>();
  return new Map(r.results.map((x) => [x.bot_id, Number(x.n)]));
}

/** Ask for a review. False if the person is at their limit (`daily` a day for each bot; null: none). The bot's
 *  people are told of a paper's first request, not of each one after it. */
export async function askReview(env: Env, botId: string, target: string, userId: string, daily: number | null): Promise<boolean> {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const [r] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO review_requests (bot_id, target, user_id, requested_at)
       SELECT ?1, ?2, ?3, ?4 WHERE ?5 IS NULL OR (SELECT count(*) FROM review_requests WHERE user_id = ?3 AND bot_id = ?1 AND requested_at > ?6) < ?5
       ON CONFLICT (user_id, bot_id, target) DO UPDATE SET requested_at = excluded.requested_at, closed = NULL, closed_at = NULL WHERE review_requests.closed IS NOT NULL`,
    ).bind(botId, target, userId, at, daily, new Date(now - 86400_000).toISOString()),
    reviewAsked(env, botId, target, userId, at),
  ]);
  return !!r.meta.changes || (await askedBy(env, target, userId)).includes(botId);
}

/** The bot has read the copy we serve: tell whoever asked, then close their requests (in this order, in one batch). */
export const answered = (env: Env, botId: string, target: string, at: string): D1PreparedStatement[] => [reviewDone(env, botId, target, at), close(env, botId, target, "done", at)];

const close = (env: Env, botId: string, target: string, how: "done" | "ignored", at: string): D1PreparedStatement =>
  env.DB.prepare(`UPDATE review_requests SET closed = ?3, closed_at = ?4 WHERE bot_id = ?1 AND target = ?2 AND ${OPEN}`).bind(botId, target, how, at);

export const ignoreRequests = async (env: Env, botId: string, target: string): Promise<void> => {
  await close(env, botId, target, "ignored", new Date().toISOString()).run();
};

export interface Wanted {
  target: string;
  title: string | null;
  n: number;
  latest: string;
}
/** The papers people want this bot to review, the most asked for first; `total` is how many papers. */
export async function wanted(env: Env, botId: string, limit: number, offset: number): Promise<{ papers: Wanted[]; total: number }> {
  const [papers, total] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.*, COALESCE((SELECT title FROM papers WHERE id = r.target), (SELECT title FROM manuscript_versions WHERE manuscript_id = r.target ORDER BY v DESC LIMIT 1)) AS title
         FROM (SELECT target, count(*) AS n, max(requested_at) AS latest FROM review_requests WHERE bot_id = ?1 AND ${OPEN}
                GROUP BY target ORDER BY n DESC, latest DESC, target LIMIT ?2 OFFSET ?3) r ORDER BY r.n DESC, r.latest DESC, r.target`,
    ).bind(botId, limit, offset),
    env.DB.prepare(`SELECT count(DISTINCT target) AS n FROM review_requests WHERE bot_id = ?1 AND ${OPEN}`).bind(botId),
  ]);
  return { papers: papers.results as unknown as Wanted[], total: Number((total.results as { n: number }[])[0]?.n ?? 0) };
}

/** "1 review request", "3 review requests". */
export const requestsWord = (n: number): string => `${n} review ${n === 1 ? "request" : "requests"}`;
