// What people follow (table follows, the "notifications" section of db/schema.sql): papers and
// manuscripts, and single conversations on them. notify.ts turns it into notifications;
// notifications.ts has the pages and the routes. docs/NOTIFICATIONS.md.
//
// A conversation goes with its paper unless the person chose for that one. Authors (authors.ts) and
// a manuscript's uploader follow theirs until they say otherwise, without a row here.
import type { Env } from "./db";
import { html, raw, type Html } from "./html";

const MAX_FOLLOWS = 5000; // rows per account

/** An account and the ones merged into it, whose id is `?n`. */
const ids = (n: number) => `(SELECT id FROM users WHERE id = ?${n} OR merged_into = ?${n})`;

/** SQL for the papers and manuscripts that are an account's own (its id is `?n`): column target. */
export const OWN_SQL = (n: number): string =>
  `SELECT target FROM paper_authors WHERE removed_at IS NULL AND user_id IN ${ids(n)} AND target NOT IN (SELECT id FROM manuscripts WHERE removed_at IS NOT NULL)
   UNION SELECT id FROM manuscripts WHERE removed_at IS NULL AND uploader_id IN ${ids(n)}`;

export interface FollowState {
  following: boolean;
  /** Conversations the person chose for, by their first post's id; the others go with `following`. */
  posts: Record<string, boolean>;
}

/** What an account follows on each of `targets`. */
export async function followStates(env: Env, userId: string, targets: string[]): Promise<Map<string, FollowState>> {
  const list = JSON.stringify([...new Set(targets)]);
  const [own, rows] = await env.DB.batch([
    env.DB.prepare(`SELECT target FROM (${OWN_SQL(1)}) WHERE target IN (SELECT value FROM json_each(?2))`).bind(userId, list),
    env.DB.prepare("SELECT target, post, state FROM follows WHERE user_id = ?1 AND target IN (SELECT value FROM json_each(?2))").bind(userId, list),
  ]);
  const mine = new Set((own.results as { target: string }[]).map((r) => r.target));
  const out = new Map<string, FollowState>(targets.map((t) => [t, { following: mine.has(t), posts: {} }]));
  for (const r of rows.results as { target: string; post: number; state: number }[]) {
    const s = out.get(r.target)!;
    if (r.post) s.posts[r.post] = !!r.state;
    else s.following = !!r.state;
  }
  return out;
}

export const followsPost = (s: FollowState, post: number): boolean => s.posts[post] ?? s.following;

/** Set (1, 0) or forget (null) an account's choice for a paper (post 0) or a conversation. Returns
 *  the choice it replaces, or "limit". */
export async function setFollow(env: Env, userId: string, target: string, post: number, state: 0 | 1 | null): Promise<{ was: 0 | 1 | null } | "limit"> {
  const had = await env.DB.prepare("SELECT state FROM follows WHERE user_id = ?1 AND target = ?2 AND post = ?3").bind(userId, target, post).first<{ state: 0 | 1 }>();
  if (state === null) await env.DB.prepare("DELETE FROM follows WHERE user_id = ?1 AND target = ?2 AND post = ?3").bind(userId, target, post).run();
  else {
    const r = await env.DB.prepare(
      `INSERT INTO follows (user_id, target, post, state, at) SELECT ?1, ?2, ?3, ?4, ?5
        WHERE ?6 OR (SELECT count(*) FROM follows WHERE user_id = ?1) < ?7
       ON CONFLICT (user_id, target, post) DO UPDATE SET state = excluded.state, at = excluded.at`,
    )
      .bind(userId, target, post, state, new Date().toISOString(), had ? 1 : 0, MAX_FOLLOWS)
      .run();
    if (!r.meta.changes) return "limit";
  }
  return { was: had?.state ?? null };
}

/** Someone wrote in a conversation: they follow it from now on. True if they didn't before. Never
 *  throws: the comment is already posted. */
export async function followOnPost(env: Env, userId: string, target: string, post: number): Promise<boolean> {
  try {
    const before = followsPost((await followStates(env, userId, [target])).get(target)!, post);
    const r = await setFollow(env, userId, target, post, 1);
    return r !== "limit" && !before;
  } catch (e) {
    console.error("follow on post failed", e instanceof Error ? e.message : String(e));
    return false;
  }
}

/** For auth.ts: a merged account's follows and notifications go to the kept account, whose own
 *  choices win; a deleted account's go. */
export const mergeFollows = (env: Env, keepId: string, goneId: string): D1PreparedStatement[] =>
  ["follows", "notifications"].flatMap((t) => [
    env.DB.prepare(`UPDATE OR IGNORE ${t} SET user_id = ?1 WHERE user_id = ?2`).bind(keepId, goneId),
    env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?1`).bind(goneId),
  ]);
export const deleteFollows = (env: Env, userId: string): D1PreparedStatement[] =>
  ["follows", "notifications"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?1`).bind(userId));

// ---------------------------------------------------------------------------------------------
// the button

const icon = (d: string) =>
  raw(`<svg class="bell" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`);
const BELL = "M10 3a4.7 4.7 0 0 0-4.7 4.7c0 4-1.8 5.2-1.8 6h13c0-.8-1.8-2-1.8-6A4.7 4.7 0 0 0 10 3zM8.3 16a1.8 1.8 0 0 0 3.4 0";
const bell = icon(BELL);
const bellOff = icon(`${BELL}M3 3l14 14`);
/** On the paper's bell while it is followed (shown by CSS): a small green check. */
const check = raw('<svg class="follow-check" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><circle cx="6" cy="6" r="6"/><path d="M3.3 6.2l1.9 1.9 3.5-3.9" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>');

export const isManuscriptId = (target: string): boolean => /^\d{4}-/.test(target);

/** Follow / Unfollow, for a paper or (post) a conversation on it. Paper pages are cached for everyone, so
 *  there it is rendered as "Follow", and app.js shows the person's own state. `style`: "button" (a bell)
 *  beside the PDF button, "link" in a list, "act" beside Reply, "icon" in a list row (says what it would do). */
export function followButton(target: string, post: number, o: { style: "button" | "link" | "act" | "icon"; on?: boolean; next?: string }): Html {
  const on = !!o.on;
  const tip = `${on ? "Unfollow" : "Follow"} this ${post ? "conversation" : isManuscriptId(target) ? "manuscript" : "paper"}`;
  const bare = o.style === "icon" || o.style === "button"; // a bell alone, named by its tooltip
  const cls = { button: "btn follow-btn", link: "follow", act: "cm-act", icon: "ib" }[o.style];
  return html`<form class="follow-form" method="post" action="/notifications/follow"><input type="hidden" name="target" value="${target}">${post ? html`<input type="hidden" name="post" value="${post}">` : ""}${o.next ? html`<input type="hidden" name="next" value="${o.next}">` : ""}<button class="${cls}" name="on" value="${on ? 0 : 1}" aria-pressed="${on ? "true" : "false"}" data-tip="${tip}"${bare ? html` aria-label="${tip}"` : ""}>${o.style === "icon" && on ? bellOff : bell}${o.style === "button" ? check : ""}${bare ? "" : html`<span>${on ? "Following" : "Follow"}</span>`}</button></form>`;
}
