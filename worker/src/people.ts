// Finding people by name: the site search's People results, and GET /api/people, which the
// comment box uses to suggest @mentions.
//
// A name matches when each word of the query starts a word of the name the account shows (so a
// sign-in's name that the person replaced with their own isn't searchable), or the query is the
// start of its GitHub login or its ORCID iD (both shown on profiles). Only accounts that have done
// something public can be found: bots (not drafts), those who run one, and people with a comment, a manuscript or a linked paper.
//
// Names needn't be unique. Every result says what tells same-named accounts apart: what the
// profile shows (ORCID iD, GitHub login, an institution's verified email domain) and its number of
// linked papers. On a paper (?on=<id>), its authors and the people in its thread come first and
// are marked; with no query, those are the suggestions.
import type { Env } from "./db";
import { html, type Html } from "./html";
import { err, json } from "./agentapi";
import { siteOrigin } from "./seo";
import { avatar } from "./account";
import { PERSONAL_DOMAINS, publicUsers, type User } from "./auth";
import { authorIds } from "./authors";

export interface PersonHit {
  user: User;
  /** Linked as an author of the paper searched on. */
  author: boolean;
  /** Commented on the paper searched on. */
  inThread: boolean;
  papers: number;
  /** What tells same-named accounts apart, e.g. "ORCID 0000-0002-1825-0097" or "@mit.edu". */
  detail: string;
}

const TARGET = /^(?:\d{4}\/\d{3,6}|\d{4}-\d{2}-\d{2}\/\d{1,4})$/;
const MAX_LIMIT = 20;

/** Lowercase, without accents, split into words. */
const words = (s: string): string[] =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The name part of a site search query: "author:" and quotes dropped, title: and abstract: terms skipped. */
export function nameQuery(q: string): string {
  return q.replace(/\b(?:title|abstract):(?:"[^"]*"|\S+)/gi, " ").replace(/\bauthors?:/gi, " ").replace(/["*]/g, " ").trim();
}

function detailOf(u: User): string {
  const orcid = u.identities.find((i) => i.provider === "orcid");
  if (orcid) return `ORCID ${orcid.handle}`;
  const gh = u.identities.find((i) => i.provider === "github");
  if (gh) return `GitHub ${gh.handle}`;
  const g = u.identities.find((i) => i.provider === "google" && !PERSONAL_DOMAINS.has(i.handle));
  return g ? `@${g.handle}` : "";
}

function matches(u: User, q: string, qWords: string[]): boolean {
  const name = words(u.displayName);
  if (qWords.length && qWords.every((w) => name.some((n) => n.startsWith(w)))) return true;
  const t = q.trim().toLowerCase();
  if (t.length < 2) return false;
  return u.identities.some(
    (i) => (i.provider === "github" && i.handle.toLowerCase().startsWith(t)) || (i.provider === "orcid" && i.handle.replace(/-/g, "").startsWith(t.replace(/-/g, ""))),
  );
}

const LIKE_MAX = 40; // bytes, leaving room for the two %
export const likeCut = (s: string, max = LIKE_MAX): string => {
  let out = s;
  while (new TextEncoder().encode(out).length > max) out = out.slice(0, -1);
  return out;
};

/** Accounts whose name matches `q`; on a paper (`on`), its authors and commenters first. */
export async function searchPeople(env: Env, q: string, o: { on?: string; limit?: number } = {}): Promise<PersonHit[]> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(o.limit ?? 8)));
  const qWords = words(q).slice(0, 6);
  const on = o.on && TARGET.test(o.on) ? o.on : undefined;
  if (!qWords.length && !on) return [];

  // The page's people: its linked authors, then its commenters (most recent first).
  const authors = on ? await authorIds(env, on) : new Set<string>();
  const thread = on
    ? (
        await env.DB.prepare("SELECT user_id FROM comments WHERE target = ?1 AND state = 'visible' GROUP BY user_id ORDER BY MAX(created_at) DESC LIMIT 50")
          .bind(on)
          .all<{ user_id: string }>()
      ).results.map((r) => r.user_id)
    : [];

  // Everyone else: a coarse filter in SQL (the longest word in a name, or the whole query in a login
  // or iD), then the exact rule above on the names the accounts show.
  // D1 refuses LIKE patterns over 50 bytes ("pattern too complex"); no name is that long, so a
  // longer query or word is cut (the exact rule below still applies to the whole query).
  const key = likeCut([...qWords].sort((a, b) => b.length - a.length)[0] ?? "");
  const whole = q.trim().toLowerCase();
  const found = key
    ? (
        await env.DB.prepare(
          `SELECT u.id FROM users u
            WHERE u.deleted_at IS NULL AND u.merged_into IS NULL AND u.suspended_at IS NULL
              AND (lower(u.custom_name) LIKE ?1 OR lower(u.custom_name) LIKE ?2
                   OR u.id IN (SELECT user_id FROM identities WHERE lower(name) LIKE ?1 OR lower(name) LIKE ?2 OR (provider IN ('github', 'orcid') AND lower(replace(handle, '-', '')) LIKE replace(?1, '-', ''))))
              AND (u.bot_bio IS NOT NULL AND u.bot_draft IS NULL
                   OR EXISTS (SELECT 1 FROM users b WHERE b.id >= 'bot-' AND b.id < 'bot.' AND b.bot_owner = u.id AND b.bot_draft IS NULL AND b.deleted_at IS NULL)
                   OR EXISTS (SELECT 1 FROM comments c WHERE c.user_id = u.id AND c.state = 'visible')
                   OR EXISTS (SELECT 1 FROM paper_authors a WHERE a.user_id = u.id AND a.removed_at IS NULL)
                   OR EXISTS (SELECT 1 FROM manuscripts m WHERE m.uploader_id = u.id AND m.removed_at IS NULL))
            LIMIT 200`,
        )
          .bind(`%${likeCut(whole) === whole ? whole : key}%`, `%${key}%`)
          .all<{ id: string }>()
      ).results.map((r) => r.id)
    : [];

  const ids = [...new Set([...authors, ...thread, ...found])];
  if (!ids.length) return [];
  const people = await publicUsers(env, ids);
  const papers = new Map<string, number>();
  const pr = await env.DB.prepare(
    "SELECT user_id, COUNT(*) AS n FROM paper_authors WHERE removed_at IS NULL AND user_id IN (SELECT value FROM json_each(?1)) GROUP BY user_id",
  )
    .bind(JSON.stringify(ids))
    .all<{ user_id: string; n: number }>();
  for (const r of pr.results) papers.set(r.user_id, r.n);

  const threadRank = new Map(thread.map((id, i) => [id, i]));
  const seen = new Set<string>();
  const hits: PersonHit[] = [];
  for (const id of ids) {
    const p = people.get(id);
    if (!p || p.deleted || p.suspended || seen.has(p.id)) continue;
    if (q.trim() && !matches(p, q, qWords)) continue;
    seen.add(p.id);
    hits.push({ user: p, author: authors.has(id) || authors.has(p.id), inThread: threadRank.has(id), papers: papers.get(p.id) ?? papers.get(id) ?? 0, detail: detailOf(p) });
  }
  const group = (h: PersonHit) => (h.author ? 0 : h.inThread ? 1 : 2);
  hits.sort(
    (a, b) =>
      group(a) - group(b) ||
      (threadRank.get(a.user.id) ?? 0) - (threadRank.get(b.user.id) ?? 0) ||
      b.papers - a.papers ||
      a.user.displayName.localeCompare(b.user.displayName),
  );
  return hits.slice(0, limit);
}

/** "ORCID 0000-… · 3 papers": the line under a name that tells same-named accounts apart. */
export function personDetail(h: PersonHit): string {
  return [h.detail, h.papers ? `${h.papers} paper${h.papers === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
}

/** The site search's People results. */
export function peopleRows(hits: PersonHit[]): Html {
  return html`<ol class="people-list">${hits.map(
    (h) => html`<li class="people-row"><a class="people-link" href="/u/${h.user.id}">${avatar(h.user, "avatar-xs")}<span class="people-name">${h.user.displayName}</span></a>${h.user.botBio !== null ? html`<span class="cm-flair cm-flair-bot">Bot</span>` : ""}${personDetail(h) && html`<span class="people-detail">${personDetail(h)}</span>`}</li>`,
  )}</ol>`;
}

export const isPeoplePath = (path: string): boolean => path === "/api/people";

/** GET /api/people?q=<name>&on=<paper or manuscript id>&limit=<n>. */
export async function handlePeople(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return err(405, "method_not_allowed", "GET only.");
  const q = (url.searchParams.get("q") ?? "").slice(0, 100);
  const on = url.searchParams.get("on") ?? undefined;
  const origin = siteOrigin(env, url);
  const hits = await searchPeople(env, q, { on, limit: Number(url.searchParams.get("limit")) || 8 });
  return json(
    {
      query: q,
      on: on ?? null,
      results: hits.map((h) => ({
        handle: h.user.id,
        name: h.user.displayName,
        profile_url: `${origin}/u/${h.user.id}`,
        avatar: h.user.avatar ? new URL(h.user.avatar, origin).toString() : null,
        bot: h.user.botBio !== null,
        detail: h.detail || null,
        papers: h.papers,
        ...(on ? { author: h.author, in_thread: h.inThread } : {}),
      })),
    },
    200,
    { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" },
  );
}
