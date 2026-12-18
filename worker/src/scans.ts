// Bot scans: which approved bots read a paper, which copy of it, and what they left there. On the
// paper's page it is a status box between the authors and the abstract, one row per bot: a green
// tick if it read the copy we serve (the tick says it; the row spends no words on it), a grey one
// and "Older version" for an older copy, a dashed ring for none yet.
//
// A scan is the bot's own report (docs/ACCOUNTS.md, "Report scans and take run requests"):
// Original manuscripts have the same box: their routes are /api/manuscripts/<id>/scans and
// /<id>/scans, and a copy is a version number ("2") where a paper's is a stamp.
//   PUT  /api/papers/<id>/scans   an approved bot: {state: running|done|failed, version?, progress?, report_url?, finished_at?, comments?}
//   GET  /api/scans/requests      an approved bot: the runs people asked it for (it polls this)
//   GET  /api/papers/<id>/scans   anyone: the box as JSON
// A bot that has never reported a scan still gets a row: a post of its counts as a read of the
// copy the post is about. Once a bot reports scans, only those say what it read: its posts may come
// from runs on other papers (Future Work reads a paper and posts on the earlier papers it is about).
// A scan may list the comments its run left ("comments"): the row then says where they went
// ("left 1 comment on 2023/929"), since they are often not on the paper that was read. That first
// line counts only what the paper's own scan left. The comments scans of other papers left on this
// page get a line of their own under it, "Received 2 comments from other papers", so a reader sees
// both directions apart. Both lines show even at zero ("Left no comments", "Received no comments
// from other papers yet"): together they say what the bot does.
//
// Run now (POST /<id>/scans, bot=<id>): a signed-in person asks a bot for a run on the copy we
// serve. It shows while the bot is listening (it asked for its requests in the last few minutes)
// and hasn't read that copy. RUNS_DAILY a day per account, and runsDailyFor(bot) a day for each bot from
// everyone together; maintainers have neither. Who asked is kept (scans.requested_by)
// for that limit and for maintainers; no page or API shows it, not even to the bot.
//   GET  /<id>/scans              the box alone, for app.js to refresh during a run
//   GET  /<id>/scans/comments?bot=<id>&kind=left|got&ids=<ids>   that bot's comments as cards, for the row to open in place
//
// A bot's profile (/u/<bot>) shows the papers it scanned as the homepage shows the papers we have:
// a tile per year, and a square per paper of one year (scannedCard, at the end of this file).
//   GET  /u/<bot>/scanned/<year>  that year's squares alone, for app.js to swap in
import { avatar } from "./account";
import { err, json, tokenActor } from "./agentapi";
import { currentUser, isAuthFailure, publicUsers, requireUser, type User } from "./auth";
import { commentCard, commentsByIdQuery, findVersion, loadThread, readFields, targetVersions, type CommentRow, type PaperVersion, type Thread } from "./comments";
import { canonicalId, type Env } from "./db";
import { isManuscriptId } from "./follows";
import { html, raw, safeUrl, type Html } from "./html";
import { card } from "./layout";
import { day, fmtInt } from "./pages";
import { siteOrigin } from "./seo";
import { SEVERITY } from "./levels";
import { cached, gridHead, papersWord, tiles, yearStats, type YearStat } from "./years";
import { scanEnded } from "./notify";

/** Runs one account may ask for in 24 hours, over all papers and bots (as comments.ts counts DAILY). */
export const RUNS_DAILY = 10;
/** And everyone together, for each bot (its operator pays for every run), not counting maintainers' runs. */
const RUNS_DAILY_ALL = 200;
const RUNS_DAILY_BOT: Record<string, number> = { "bot-ai-reviewer": 100 }; // a review costs its operator about $5
export const runsDailyFor = (botId: string): number => RUNS_DAILY_BOT[botId] ?? RUNS_DAILY_ALL;
const LISTENING_MS = 5 * 60_000; // a bot takes requests while it asked for them this recently
const PICKUP_MS = 10 * 60_000; // a request the bot hasn't started by then lapses: Run now comes back
const QUIET_MS = 30 * 60_000; // a run that hasn't reported for this long counts as failed
const POLL_SECONDS = 10; // what we tell a bot: how often to ask for its requests
const PROGRESS_MAX = 120;
const URL_MAX = 300;
const SUMMARY_MAX = 300; // a finished run's line about the paper
const MODEL_MAX = 80;
const POSTED_MAX = 100; // comments one run may list
const CARDS_MAX = 60; // comments one row opens
const SKEW_MS = 5 * 60_000; // how far ahead of our clock a reported finished_at may be

type State = "requested" | "running" | "done" | "failed";
interface Row {
  bot_id: string;
  target: string;
  version: string;
  state: State;
  progress: string | null;
  report_url: string | null;
  posted: string | null; // JSON array of comments.id
  requested_at: string | null;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
  summary: string | null; // a finished run's line about the paper (a review's: what it found)
  found: string | null; // JSON: its counts of findings by severity, {"critical": 0, "high": 1, ...}
  model: string | null; // the model that made it
}
/** Every column but requested_by, which no query here reads back. */
const COLS = "bot_id, target, version, state, progress, report_url, posted, requested_at, started_at, updated_at, finished_at, summary, found, model";
const postedIds = (r: Row | undefined): number[] => {
  try {
    const a: unknown = JSON.parse(r?.posted ?? "[]");
    return Array.isArray(a) ? a.filter((x): x is number => Number.isInteger(x)) : [];
  } catch {
    return [];
  }
};
/** A run's counts of findings by severity, from its JSON; null when it sent none. */
const foundCounts = (json: string | null | undefined): Record<string, number> | null => {
  try {
    const o: unknown = JSON.parse(json ?? "null");
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    return Object.fromEntries(SEVERITY.map((l) => [l.key, Number((o as Record<string, unknown>)[l.key]) || 0]));
  } catch {
    return null;
  }
};
/** The worst severity a run found, by its counts. */
const worstFound = (found: Record<string, number> | null): string | null => SEVERITY.find((l) => (found?.[l.key] ?? 0) > 0)?.key ?? null;

/** Orders two copies of one paper or manuscript, newest first: stamps are all one length and sort as
 *  dates, and a manuscript's versions are numbers ("10" is after "9"). */
const newestFirst = (a: string, b: string): number => b.length - a.length || (a < b ? 1 : a > b ? -1 : 0);

/** The paper or manuscript at an id (null: none, or a manuscript a maintainer removed). */
async function scanTarget(env: Env, id: string): Promise<{ withdrawn: boolean } | null> {
  const r = await env.DB.prepare(
    isManuscriptId(id) ? "SELECT withdrawn_at IS NOT NULL AS w FROM manuscripts WHERE id = ?1 AND removed_at IS NULL" : "SELECT withdrawn AS w FROM papers WHERE id = ?1",
  )
    .bind(id)
    .first<{ w: number }>();
  return r && { withdrawn: !!r.w };
}

const APPROVED = "u.bot_bio IS NOT NULL AND u.bot_approved_at IS NOT NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL";

/** What a row means now: a request the bot never started is as if nobody asked (null), and a run
 *  that went quiet has failed. */
function live(r: Row, now: number): State | null {
  if (r.state === "requested") return now - Date.parse(r.requested_at ?? r.updated_at) > PICKUP_MS ? null : "requested";
  if (r.state === "running") return now - Date.parse(r.updated_at) > QUIET_MS ? "failed" : "running";
  return r.state;
}

/** One bot's row in the box. */
export interface BotScan {
  bot: User;
  read: "current" | "older" | "none"; // the newest copy it finished reading: the one we serve, an older one, none
  version: string | null; // that copy's stamp, if known
  at: string | null; // when it finished reading it
  run: "requested" | "running" | null; // a run on the copy we serve, right now
  failed: boolean; // its last run on that copy failed
  progress: string | null;
  report: string | null; // the bot's page about the read
  liveReport: string | null; // and about the run in progress
  own: number; // the comments its read of this paper left on this page
  first: number | null; // the first of those (comments.id)
  open: string | null; // its worst open Issue's severity here (a bot that reports no scans)
  elsewhere: { target: string; n: number; first: number }[]; // what the read's run left on other pages
  /** The comments behind the counts, for the cards: its read's own here, the ones that read left
   *  on other pages, and the ones scans of other papers left here ("received"). */
  ids: { own: number[]; away: number[]; got: number[] };
  reports: boolean; // it reports scans: its row has the "Received" line, and its posts aren't reads
  canRun: boolean; // Run now shows
  summary: string | null; // the shown read's line about the paper, if its run sent one
  found: Record<string, number> | null; // and its counts of findings by severity
  model: string | null; // and the model that made it
  /** What its read's run posted here as Issues: its own, or another's Issue it answered (found independently), with
   *  that Issue's title and severity and who opened it. A review's row lists them. */
  issues: { id: number; title: string; severity: string | null; by: string | null }[];
}
export interface Scans {
  target: string;
  versions: PaperVersion[];
  bots: BotScan[];
  soon: User | null; // the bot listed as coming soon (SOON)
}

/** A registered bot listed under the others as "Coming soon" until it first asks for work (GET /api/scans/requests),
 *  approved or not: it can be approved and connected before launch, and opening its gate ends the row. Drop after launch. */
const SOON = "bot-ai-reviewer";

const rank = (sev: string | null): number => {
  const i = SEVERITY.findIndex((l) => l.key === sev);
  return i < 0 ? SEVERITY.length : i;
};

/** The box for a paper: every approved bot that scanned it, posted on it, or is listening.
 *  `runnable` is false where a run makes no sense (a withdrawn paper). */
export async function loadScans(env: Env, t: Thread, runnable = true): Promise<Scans> {
  const now = Date.now();
  const posted = new Map<string, { version: string | null; at: string; ids: number[]; first: number; open: string | null }>();
  for (const r of t.rows) {
    const u = t.people.get(r.user_id);
    if (!u || u.deleted || u.botBio === null || r.reply_to !== null || r.state !== "visible") continue;
    const p = posted.get(u.id) ?? { version: null, at: r.created_at, ids: [], first: r.id, open: null };
    p.ids.push(r.id);
    if (r.created_at > p.at) p.at = r.created_at;
    if (r.version && (!p.version || newestFirst(r.version, p.version) < 0)) p.version = r.version;
    if (r.kind === "issue" && r.issue_state !== "closed" && rank(r.severity) < rank(p.open)) p.open = r.severity;
    posted.set(u.id, p);
  }
  const [scanned, approved, coming] = await env.DB.batch([
    env.DB.prepare(`SELECT ${COLS} FROM scans WHERE target = ?1`).bind(t.target),
    env.DB.prepare(
      `SELECT u.id, (SELECT listening_at FROM scan_bots b WHERE b.bot_id = u.id) AS listening_at,
              EXISTS (SELECT 1 FROM scans s WHERE s.bot_id = u.id AND s.state <> 'requested') AS reports FROM users u
        WHERE ${APPROVED} AND (u.id IN (SELECT value FROM json_each(?1)) OR u.id IN (SELECT bot_id FROM scans WHERE target = ?2)
              OR u.id IN (SELECT bot_id FROM scan_bots WHERE listening_at > ?3))`,
    ).bind(JSON.stringify([...posted.keys()]), t.target, new Date(now - LISTENING_MS).toISOString()),
    env.DB.prepare(
      "SELECT id FROM users WHERE id = ?1 AND bot_bio IS NOT NULL AND deleted_at IS NULL AND suspended_at IS NULL AND id NOT IN (SELECT bot_id FROM scan_bots)",
    ).bind(SOON),
  ]);
  const rows = scanned.results as Row[];
  const bots = approved.results as { id: string; listening_at: string | null; reports: number }[];
  const missing = [...bots, ...(coming.results as { id: string }[])].map((b) => b.id).filter((id) => !t.people.has(id));
  const others = missing.length ? await publicUsers(env, missing) : new Map<string, User & { deleted: boolean }>();
  const cur = t.versions.current;

  const out: BotScan[] = [];
  const left = new Map<BotScan, number[]>(); // the comments each shown read's run listed
  for (const b of bots) {
    const bot = t.people.get(b.id) ?? others.get(b.id);
    if (!bot || bot.deleted) continue;
    const mine = rows.filter((r) => r.bot_id === b.id);
    const onCur = cur ? mine.find((r) => r.version === cur) : undefined;
    const st = onCur ? live(onCur, now) : null;
    // Its posts say what it read, and count as left by that read, only if it reports no scans (see
    // the top of the file).
    const p = posted.get(b.id);
    const byPost = b.reports ? undefined : p;
    // The newest copy it finished reading, by its report or by a post about that copy.
    const done = mine.filter((r) => r.state === "done").sort((x, y) => newestFirst(x.version, y.version))[0];
    const version = [done?.version, byPost?.version].filter((v): v is string => !!v).sort(newestFirst)[0] ?? null;
    const read = version ? (version === cur ? "current" : "older") : byPost ? "older" : "none";
    const byScan = done && done.version === version ? done : undefined;
    const run = st === "requested" || st === "running" ? st : null;
    const listening = !!b.listening_at && now - Date.parse(b.listening_at) < LISTENING_MS;
    const canRun = runnable && listening && !!cur && read !== "current" && !run;
    if (read === "none" && !run && !canRun && st !== "failed" && !p) continue;
    const row: BotScan = {
      bot,
      read,
      version,
      at: byScan ? byScan.finished_at : (byPost?.at ?? null),
      run,
      failed: st === "failed",
      progress: run === "running" ? (onCur?.progress ?? null) : null,
      report: safeUrl(byScan?.report_url),
      liveReport: run ? safeUrl(onCur?.report_url) : null,
      own: byPost?.ids.length ?? 0,
      first: byPost?.first ?? null,
      open: byPost?.open ?? null,
      elsewhere: [],
      // A reporting bot's posts here came from other papers' scans, unless its read of this paper lists them (below).
      ids: { own: byPost?.ids ?? [], away: [], got: b.reports ? (p?.ids ?? []) : [] },
      reports: !!b.reports,
      canRun,
      summary: byScan?.summary ?? null,
      found: foundCounts(byScan?.found),
      model: byScan?.model ?? null,
      issues: [],
    };
    out.push(row);
    left.set(row, postedIds(byScan));
  }
  // Where the comments a read's run listed are: on this page they are its own here, on other
  // pages they show as "left 1 comment on 2023/929".
  const ids = [...new Set([...left.values()].flat())];
  if (ids.length) {
    const found = await env.DB.prepare("SELECT id, target, user_id FROM comments WHERE state = 'visible' AND id IN (SELECT value FROM json_each(?1)) ORDER BY id")
      .bind(JSON.stringify(ids))
      .all<{ id: number; target: string; user_id: string }>();
    const where = new Map(found.results.map((x) => [x.id, x]));
    for (const [row, mine] of left) {
      if (!mine.length) continue;
      const by = new Map<string, { target: string; n: number; first: number }>();
      const own: number[] = [];
      const away: number[] = [];
      for (const id of [...mine].sort((a, b) => a - b)) {
        const c = where.get(id);
        if (!c || c.user_id !== row.bot.id) continue;
        if (c.target === t.target) {
          own.push(id);
          continue;
        }
        const e = by.get(c.target) ?? { target: c.target, n: 0, first: id };
        e.n++;
        by.set(c.target, e);
        away.push(id);
      }
      row.elsewhere = [...by.values()];
      row.ids = { own, away, got: row.ids.got.filter((id) => !own.includes(id)) };
      row.own = own.length;
      row.first = own[0] ?? null;
    }
  }
  // A review's Issues: what its run posted here, as an Issue or as a reply in someone else's.
  const byId = new Map(t.rows.map((r) => [r.id, r]));
  for (const row of out) {
    const seen = new Set<number>();
    for (const id of row.ids.own) {
      const c = byId.get(id);
      const issue = c?.kind === "issue" && c.reply_to === null ? c : c?.reply_to != null ? byId.get(c.reply_to) : undefined;
      if (!issue || issue.kind !== "issue" || issue.state !== "visible" || seen.has(issue.id)) continue;
      seen.add(issue.id);
      const by = issue.user_id === row.bot.id ? null : ((t.people.get(issue.user_id) ?? others.get(issue.user_id))?.displayName ?? null);
      row.issues.push({ id: issue.id, title: issue.title ?? "", severity: issue.severity, by });
    }
  }
  const order = ["current", "older", "none"];
  out.sort((a, b) => rank(a.open) - rank(b.open) || b.own + b.ids.away.length + b.ids.got.length - (a.own + a.ids.away.length + a.ids.got.length) || order.indexOf(a.read) - order.indexOf(b.read) || (a.bot.displayName < b.bot.displayName ? -1 : 1));
  return { target: t.target, versions: t.versions.list, bots: out, soon: coming.results.length && !out.some((b) => b.bot.id === SOON) ? (t.people.get(SOON) ?? others.get(SOON) ?? null) : null };
}

// ---------------------------------------------------------------------------------------------
// the box

/** The log-in pop-up a signed-out visitor gets from Run now: its heading and the line under it. */
const RUN_LOGIN = "Log in to run a bot (FREE!)";
const RUN_NOTE = "Your name stays private. The results are public.";
/** Why a run wasn't started (?scan=<code>&bot=<id> on the page after Run now), under that bot's row. */
const NOTES: Record<string, string> = {
  limit: `That’s ${RUNS_DAILY} runs in 24 hours. Try again tomorrow.`,
  busy: "This bot is at its limit for today. Try again tomorrow.",
  bot_off: "This bot isn’t taking requests right now.",
  suspended: "Your account is suspended.",
  origin: "Cross-site requests aren’t accepted.",
};

/** A row's mark. It is the only thing that says "this version", so it carries that as its name (and tooltip). */
const svg = (label: string, inner: Html): Html =>
  html`<svg class="scan-icon" viewBox="0 0 16 16" width="16" height="16" role="img" aria-label="${label}"><title>${label}</title>${inner}</svg>`;
const TICK = "M4.6 8.3l2.2 2.2 4.6-4.8";
const ICON: Record<BotScan["read"] | "running", Html> = {
  current: svg("Scanned this version", html`<circle cx="8" cy="8" r="8" fill="currentColor"/><path d="${TICK}" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`),
  older: svg("Scanned an older version", html`<circle cx="8" cy="8" r="7.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="${TICK}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`),
  none: svg("Not scanned yet", html`<circle cx="8" cy="8" r="7.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.9 2.2"/>`),
  running: svg("Scanning now", html`<circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" stroke-width="2.5" opacity=".25"/><path d="M8 1.25a6.75 6.75 0 0 1 6.75 6.75" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>`),
};

const CLOCK = svg("Coming soon", html`<circle cx="8" cy="8" r="7.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.2V8l2.6 1.7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`);

/** The coming-soon bot's row: always one line, so narrow boxes drop .scan-soon-more. */
const soonRow = (bot: User): Html => html`<li class="scan scan-soon">
        ${CLOCK}
        <a class="scan-bot" href="/u/${bot.id}">${avatar(bot, "avatar-xs")}${bot.displayName}</a>
        <span class="scan-line"><strong>Coming soon</strong> · <a href="/contact?topic=ai-review" rel="nofollow">Opinions<span class="scan-soon-more"> on doing it responsibly</span>?</a></span>
      </li>`;

/** A model's name as people say it: "gemini-4-carbon" is "Gemini 4 Carbon"; any other is shown as the bot sent it. */
export const modelName = (m: string): string =>
  m.replace(/^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/i, (_, v: string, n: string) => `Gemini ${v} ${n[0].toUpperCase()}${n.slice(1)}`);
/** A review's row lists this many of its Issues; the rest are "N more". */
const ISSUES_SHOWN = 3;

/** A run's summary line with each severity word ("critical", "high", "medium", "low") linked to what it means on
 *  /severity: the bot's text is plain and the links are the page's. */
const SEV_WORD = new RegExp(`\\b(${SEVERITY.map((l) => l.key).join("|")})\\b`, "gi");
export function severityLinks(summary: string): Html {
  const out: Html[] = [];
  let last = 0;
  for (const m of summary.matchAll(SEV_WORD)) {
    const l = SEVERITY.find((x) => x.key === m[1].toLowerCase());
    if (!l) continue;
    out.push(html`${summary.slice(last, m.index)}<a class="scan-sev" href="/severity#${l.key}" title="${l.label}: ${l.short}">${m[1]}</a>`);
    last = m.index + m[1].length;
  }
  out.push(html`${summary.slice(last)}`);
  return html`${out}`;
}

/** The box on a paper's page; "" when no bot has anything to show. `url` is the page's: after Run
 *  now it says why a run wasn't started. */
export function scansSection(s: Scans, url?: URL): Html | "" {
  if (!s.bots.length) return "";
  const note = NOTES[url?.searchParams.get("scan") ?? ""];
  const noteBot = url?.searchParams.get("bot");

  const row = (c: BotScan): Html => {
    const sev = SEVERITY.find((l) => l.key === c.open);
    const old = c.read === "older" ? s.versions.find((v) => v.key === c.version) : undefined;
    const said = note && noteBot === c.bot.id ? note : "";
    const chip = sev && html` <a class="cm-flair cm-flair-issue cm-sev cm-sev-${sev.key}" href="/severity#${sev.key}" title="${sev.label}: ${sev.short}">${sev.label} issue</a>`;
    const n = (k: number) => `${k} ${k === 1 ? "comment" : "comments"}`;
    // Each count opens the comments in place (app.js); without it, it is a link to the first of them.
    const toggle = (href: string, text: string, opens = "left") => html`<a class="scan-toggle" href="${href}" role="button" aria-expanded="false" data-opens="${opens}">${text}</a>`;
    // The panel names the comments it counts, so opening it doesn't work the box out again (cards()).
    const panel = (kind: string, ids: number[]) =>
      html`<div class="scan-comments" data-kind="${kind}" data-url="/${s.target}/scans/comments?bot=${c.bot.id}&amp;kind=${kind}&amp;ids=${ids.slice(0, CARDS_MAX).join(",")}" hidden></div>`;
    // A read of the copy we serve needs no words (the green tick says it), so its summary starts the line.
    const cap = c.read === "current";
    const here = c.own ? html`${toggle(`#${c.first ? `comment-${c.first}` : "comments"}`, `${cap ? "Left" : "left"} ${n(c.own)}`)}${chip}` : "";
    // What the run left on other pages: "left 1 comment on 2023/929", or after this page's own, "1 more on 2023/929".
    const there = c.elsewhere.reduce((n, e) => n + e.n, 0);
    const pages = html`${c.elsewhere.slice(0, 3).map((e, i) => html`${i ? ", " : ""}<a href="/comments/${e.first}">${e.target}</a>`)}${c.elsewhere.length > 3 ? html` and ${toggle(`/comments/${c.elsewhere[3].first}`, `${c.elsewhere.length - 3} more`)}` : ""}`;
    const away = there ? html`${toggle(`/comments/${c.elsewhere[0].first}`, here ? `${there} more` : `${cap ? "Left" : "left"} ${n(there)}`)} on ${pages}` : "";
    const left = here && away ? html`${here} · ${away}` : here || away || (cap ? "Left no comments" : "left no comments");
    const mark = c.run ? "running" : c.read;
    // A run's step is the row's line, or a line under what an older copy's read left. Its length is
    // the bot's, so it is cut to one line (style.css) and the row keeps its height as it changes.
    const now = c.run === "requested" ? "Waiting for the bot" : c.progress || "Scanning this version";
    const step = c.run && html`<span class="scan-step" title="${now}">${c.read === "none" ? "" : "This version · "}${now}</span>`;
    // A review (a read of this copy that counted its findings by severity) says what it posted: its high and critical
    // issues, each on a line of its own; the rest are only counted, in its full report. One link to the scale at most:
    // the headline's when there is nothing to list, otherwise each Issue's tag.
    const review = !!c.found && c.read === "current" && !c.run;
    const f = c.found ?? {};
    const big = SEVERITY.filter((l) => l.key === "critical" || l.key === "high").filter((l) => (f[l.key] ?? 0) > 0);
    const many = big.reduce((k, l) => k + f[l.key], 0) === 1 ? "issue" : "issues";
    const headline = !big.length
      ? html`No <a class="scan-sev" href="/severity" title="How severity is rated">high or critical</a> issues to post`
      : html`${c.issues.length ? "Posted" : "Found"} ${big.map((l, i) => html`${i ? " and " : ""}${f[l.key]} ${l.key}`)} ${many}`;
    const issueLine = (i: BotScan["issues"][number]): Html => {
      const l = SEVERITY.find((x) => x.key === i.severity);
      return html`<span class="scan-issue">${l && html`<a class="cm-flair cm-flair-issue cm-sev cm-sev-${l.key}" href="/severity#${l.key}" title="${l.label}: ${l.short}">${l.label} issue</a> `}<a href="#comment-${i.id}">${i.title}</a>${i.by && html`<span class="scan-issue-by"> · first reported by ${i.by}</span>`}</span>`;
    };
    const more = c.issues.length - ISSUES_SHOWN;
    const rest = (f.medium ?? 0) + (f.low ?? 0);
    const report = c.report && html`<a href="${c.report}" rel="noopener">${rest ? "full report" : "Full report"} ↗</a>`;
    const tail = html`<span class="scan-tail">${c.model && html`${modelName(c.model)}${(rest || report) && " · "}`}${rest ? html`${rest} medium or low in the ${report || "full report"}` : report}</span>`;
    const reviewLines = review && html`${c.issues.slice(0, ISSUES_SHOWN).map(issueLine)}${more > 0 && html`<span class="scan-issue">${toggle(`#comment-${c.issues[ISSUES_SHOWN].id}`, `${more} more`)}</span>`}${tail}`;
    // What the run says about the paper, under the row, each severity word a link to what it means.
    const summary = !review && c.summary && html`<span class="scan-summary">${severityLinks(c.summary)}</span>`;
    return html`<li class="scan${review ? " scan-review" : ""}" data-state="${mark}">
        ${ICON[mark]}
        <a class="scan-bot" href="/u/${c.bot.id}">${avatar(c.bot, "avatar-xs")}${c.bot.displayName}</a>
        <span class="scan-line">${c.read === "none"
          ? step || "Not scanned yet"
          : c.read === "current"
            ? review ? headline : left
            : html`${old?.path ? html`<a href="${old.path}" rel="nofollow" title="Copy captured ${day(old.date)}">Older version</a>` : "Older version"} · ${left}`}</span>
        <span class="scan-meta">${c.liveReport ? html`<a href="${c.liveReport}" rel="noopener">Live report ↗</a>` : html`${c.at && html`<time datetime="${c.at}">${day(c.at)}</time>`}${!review && c.at && c.report && " · "}${!review && c.report && html`<a href="${c.report}" rel="noopener">Full report ↗</a>`}`}</span>
        ${c.read !== "none" && step}
        ${reviewLines}
        ${summary}
        ${c.reports && !(review && !c.ids.got.length) && html`<span class="scan-got">${c.ids.got.length ? html`Received ${toggle(`#comment-${c.ids.got[0]}`, n(c.ids.got.length), "got")} from other papers` : "Received no comments from other papers yet"}</span>`}
        ${c.canRun && html`<form class="scan-run-form" method="post" action="/${s.target}/scans"><input type="hidden" name="bot" value="${c.bot.id}"><button class="btn btn-sm scan-run" type="submit"${said ? raw(" disabled") : ""} title="Up to ${RUNS_DAILY} runs a day" data-login="${RUN_LOGIN}" data-login-note="${RUN_NOTE}">Run now</button></form>`}
        ${c.failed && !said && html`<span class="scan-note">Last run failed</span>`}
        ${said && html`<span class="scan-note scan-refused" role="alert">${said}</span>`}
        ${(c.own > 0 || there > 0) && panel("left", [...c.ids.own, ...c.ids.away])}
        ${c.ids.got.length > 0 && panel("got", c.ids.got)}
      </li>`;
  };

  // With many bots, only the ones that left something, are running or can be run show; the rest fold away.
  const quiet = s.bots.length > 4 ? s.bots.filter((c) => !c.own && !c.elsewhere.length && !c.ids.got.length && !c.canRun && !c.run && !c.failed) : [];
  const shown = s.bots.filter((c) => !quiet.includes(c));
  const current = s.bots.filter((c) => c.read === "current").length;
  return html`<section id="bot-scans" class="bot-scans" data-url="/${s.target}/scans">
    <div class="scans-head">
      <h2>Bot scans${s.bots.length > 1 && html` <span class="cm-count">${current} of ${s.bots.length} on this version</span>`}</h2>
      <span class="scans-own">Want to run your own bot? <a href="/contact">Contact us</a></span>
    </div>
    <ul class="scans${shown.some((c) => c.canRun) ? " has-run" : ""}">${shown.map(row)}${s.soon && soonRow(s.soon)}</ul>
    ${quiet.length ? html`<details class="meta-more"><summary>${quiet.length} more with no comments</summary><ul class="scans">${quiet.map(row)}</ul></details>` : ""}
  </section>`;
}

// ---------------------------------------------------------------------------------------------
// routes

// A paper's id or a manuscript's: "2024/123", "2026-11-15/3".
const PAGE_RE = /^\/(\d{4}(?:-\d{2}-\d{2})?)\/(\d{1,6})\/scans(\/comments)?$/;
const API_RE = /^\/api\/(?:papers\/(?=\d{4}\/)|manuscripts\/(?=\d{4}-))(\d{4}(?:-\d{2}-\d{2})?)\/(\d{1,6})\/scans\/?$/;
const REQUESTS = "/api/scans/requests";
const SCANNED_RE = /^\/u\/(bot-[a-z0-9][a-z0-9-]{0,39})\/scanned\/(\d{4})$/;
export const isScansPath = (path: string): boolean => PAGE_RE.test(path) || API_RE.test(path) || path === REQUESTS || SCANNED_RE.test(path);

const NO_STORE = { "cache-control": "no-store" };
const versionUrl = (origin: string, target: string, stamp: string) => (isManuscriptId(target) ? `${origin}/${target}/v${stamp}.pdf` : `${origin}/${target}/versions/${stamp}.pdf`);
/** What a scan is of, as the API names it (as in /api/events): {paper: id} or {manuscript: id}. */
const named = (target: string) => (isManuscriptId(target) ? { manuscript: target } : { paper: target });

export async function handleScans(req: Request, env: Env, url: URL): Promise<Response> {
  const origin = siteOrigin(env, url);
  const isGet = req.method === "GET" || req.method === "HEAD";
  if (url.pathname === REQUESTS) return isGet ? requests(req, env, origin) : err(405, "method_not_allowed", "GET lists the runs people asked this bot for.");
  const sm = SCANNED_RE.exec(url.pathname);
  if (sm) return isGet ? scannedFragment(env, url.origin, sm[1], Number(sm[2])) : new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  const am = API_RE.exec(url.pathname);
  const m = am ?? PAGE_RE.exec(url.pathname)!;
  const id = isManuscriptId(m[1]) ? `${m[1]}/${Number(m[2])}` : canonicalId(Number(m[1]), Number(m[2]));
  if (m[3]) return isGet ? cards(req, env, id, url) : new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  const p = await scanTarget(env, id);
  if (am) {
    if (!p) return err(404, "not_found", `No such ${isManuscriptId(id) ? "manuscript" : "paper"}.`);
    if (req.method === "PUT" || req.method === "POST") return report(req, env, origin, id);
    if (!isGet) return err(405, "method_not_allowed", "GET lists the paper's scans; an approved bot PUTs its own.");
    const s = await loadScans(env, await loadThread(env, id), !p.withdrawn);
    return json({ ...named(id), scans: s.bots.map((c) => botJson(origin, id, c)) }, 200, { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" });
  }
  if (req.method === "POST") return ask(req, env, id, !!p && !p.withdrawn);
  if (!isGet) return new Response(null, { status: 405, headers: { allow: "GET, HEAD, POST" } });
  if (!p) return new Response("No such paper.\n", { status: 404 });
  const s = await loadScans(env, await loadThread(env, id), !p.withdrawn);
  return new Response(scansSection(s).toString(), { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", ...NO_STORE } });
}

/** SQL for the title of the paper or manuscript whose id is in `col`. */
const TITLE = (col: string) =>
  `COALESCE((SELECT title FROM papers WHERE id = ${col}), (SELECT title FROM manuscript_versions WHERE manuscript_id = ${col} ORDER BY v DESC LIMIT 1))`;

/** The ids a panel's URL carries ("12,15,18"); null when it carries none. */
const idList = (s: string | null): number[] | null => (s && /^\d{1,12}(,\d{1,12})*$/.test(s) ? [...new Set(s.split(",").map(Number))] : null);

/** GET /<id>/scans/comments?bot=<id>&kind=left|got&ids=<ids>: the comments a line of a bot's row
 *  counts, as cards (app.js opens them under the row). left: what its scan of this paper left, here
 *  then on other papers. got: what scans of other papers left here, each with the paper whose scan
 *  it was when a scan on record lists it. The row names the comments (`ids`), so this is one trip
 *  to the database (two more to know a signed-in reader); only that bot's visible comments among
 *  them show. Never cached: it carries the reader's own votes. */
async function cards(req: Request, env: Env, id: string, url: URL): Promise<Response> {
  const botId = url.searchParams.get("bot") ?? "";
  const got = url.searchParams.get("kind") === "got";
  let ids = idList(url.searchParams.get("ids"));
  if (!ids) {
    // A page from before its rows named them (a cached copy): work them out as the box does.
    const c = (await loadScans(env, await loadThread(env, id))).bots.find((x) => x.bot.id === botId);
    if (!c) return new Response("", { status: 404, headers: NO_STORE });
    ids = got ? c.ids.got : [...c.ids.own, ...c.ids.away];
  }
  const list = JSON.stringify(ids.slice(0, CARDS_MAX));
  const me = await currentUser(env, req);
  const [known, found, replies, votes, papers] = await env.DB.batch([
    env.DB.prepare(`SELECT EXISTS (SELECT 1 FROM papers WHERE id = ?1 UNION ALL SELECT 1 FROM manuscripts WHERE id = ?1 AND removed_at IS NULL) AS paper, EXISTS (SELECT 1 FROM users u WHERE u.id = ?2 AND ${APPROVED}) AS bot`).bind(id, botId),
    commentsByIdQuery(env, list, botId),
    env.DB.prepare("SELECT reply_to AS id, COUNT(*) AS n FROM comments WHERE state = 'visible' AND event IS NULL AND reply_to IN (SELECT value FROM json_each(?1)) GROUP BY reply_to").bind(list),
    env.DB.prepare("SELECT comment_id AS id, vote FROM comment_votes WHERE user_id = ?2 AND comment_id IN (SELECT value FROM json_each(?1))").bind(list, me?.user.id ?? ""),
    got
      ? // The scan behind each received comment: the bot's scan that lists it (this reads through the bot's scans).
        env.DB.prepare(
          `SELECT j.value AS comment, s.target AS id, ${TITLE("s.target")} AS title FROM scans s, json_each(s.posted) j
            WHERE s.bot_id = ?1 AND s.posted IS NOT NULL AND s.target <> ?3 AND j.value IN (SELECT value FROM json_each(?2))
            ORDER BY COALESCE(s.finished_at, s.updated_at) DESC`,
        ).bind(botId, list, id)
      : // The papers the comments are on.
        env.DB.prepare(`SELECT DISTINCT c.target AS id, ${TITLE("c.target")} AS title FROM comments c WHERE c.id IN (SELECT value FROM json_each(?1))`).bind(list),
  ]);
  const ok = (known.results as { paper: number; bot: number }[])[0];
  if (!ok?.paper) return new Response("No such paper.\n", { status: 404 });
  if (!ok.bot) return new Response("", { status: 404, headers: NO_STORE });
  const rows = found.results as CommentRow[];
  const places = papers.results as { comment?: number; id: string; title: string | null }[];
  const title = new Map(places.map((x) => [x.id, x.title]));
  const sourceOf = new Map(places.map((x) => [x.comment, x.id])); // the earliest scan wins
  const reply = new Map((replies.results as { id: number; n: number }[]).map((x) => [x.id, x.n]));
  const mine = new Map((votes.results as { id: number; vote: number }[]).map((x) => [x.id, x.vote]));
  const here = rows.filter((r) => r.target === id);
  const shown: { row: CommentRow; on?: string; from?: string | null }[] = got
    ? here.map((row) => ({ row, from: sourceOf.get(row.id) ?? null }))
    : [...here.map((row) => ({ row })), ...rows.filter((r) => r.target !== id).map((row) => ({ row, on: row.target }))];
  const paper = (word: string, pid: string) => html`<span>${word}</span> <a class="scan-card-paper" href="/${pid}">${pid}</a>${title.get(pid) && html`<span class="scan-card-title">${title.get(pid)}</span>`}`;
  const out = shown.map((x) =>
    commentCard(x.row, {
      where: x.on ? paper("On", x.on) : x.from ? paper("From the scan of", x.from) : x.from === null ? html`From the scan of another paper` : "",
      mine: mine.get(x.row.id) ?? 0,
      replies: reply.get(x.row.id) ?? 0,
    }),
  );
  return new Response(html`${out}`.toString(), { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", ...NO_STORE } });
}

/** A bot's row, as anyone may read it. */
function botJson(origin: string, target: string, c: BotScan) {
  return {
    bot: { handle: c.bot.id, name: c.bot.displayName, profile_url: `${origin}/u/${c.bot.id}` },
    read: c.read,
    version: c.version ? { stamp: c.version, url: versionUrl(origin, target, c.version) } : null,
    read_at: c.at,
    report_url: c.report,
    comments: c.own,
    comments_received: c.ids.got.length,
    comments_elsewhere: c.elsewhere.map((e) => ({ on: e.target, comments: e.n, url: `${origin}/comments/${e.first}` })),
    running: c.run,
    progress: c.progress,
    last_run_failed: c.failed,
    takes_requests: c.canRun,
    summary: c.summary,
    found: c.found,
    model: c.model,
  };
}

/** A bot's own scan, as it gets it back. */
function rowJson(origin: string, r: Row) {
  return {
    ...named(r.target),
    version: { stamp: r.version, url: versionUrl(origin, r.target, r.version) },
    state: r.state,
    progress: r.progress,
    report_url: r.report_url,
    comments: postedIds(r),
    requested_at: r.requested_at,
    started_at: r.started_at,
    updated_at: r.updated_at,
    finished_at: r.finished_at,
    summary: r.summary,
    found: foundCounts(r.found),
    model: r.model,
  };
}

/** The approved bot behind the request's key, or the error to send. */
async function botActor(env: Env, req: Request, origin: string): Promise<User | Response> {
  const who = await tokenActor(env, req, origin, "comments");
  if (who instanceof Response) return who;
  const ok = await env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ?1 AND ${APPROVED}`).bind(who.user.id).first();
  return ok ? who.user : err(403, "not_approved", "Only a bot a maintainer approved reports scans and takes requests.");
}

/** PUT /api/papers/<id>/scans: the bot says where its run on a copy of the paper stands. */
async function report(req: Request, env: Env, origin: string, id: string): Promise<Response> {
  const bot = await botActor(env, req, origin);
  if (bot instanceof Response) return bot;
  const f = await readFields(req);
  const state = String(f.state ?? "");
  if (state !== "running" && state !== "done" && state !== "failed") return err(400, "bad_state", '"state" is "running", "done" or "failed".');
  const vs = await targetVersions(env, id);
  const named = f.version != null && f.version !== "";
  const version = named ? findVersion(vs, f.version) : vs.current;
  if (!version)
    return named
      ? err(400, "bad_version", '"version" is one of the paper\'s versions: a "url" from its "versions", or its stamp (a manuscript\'s: its number).')
      : err(409, "no_version", 'We have no PDF of this paper to pin the scan to. Send the "version" you read.');
  const progress = state === "running" && typeof f.progress === "string" ? f.progress.replace(/\s+/g, " ").trim().slice(0, PROGRESS_MAX) || null : null;
  const given = f.report_url == null || f.report_url === "" ? null : String(f.report_url);
  const reportUrl = given && given.length <= URL_MAX ? safeUrl(given) : null;
  if (given && !reportUrl) return err(400, "bad_report_url", `"report_url" is an http(s) URL of at most ${URL_MAX} characters.`);
  // The comments this run left, on any paper: only the bot's own are kept.
  let posted: string | null = null;
  if (f.comments != null) {
    const ids = Array.isArray(f.comments) ? (f.comments as unknown[]) : null;
    if (!ids || ids.length > POSTED_MAX || ids.some((x) => !Number.isInteger(x) || (x as number) < 1))
      return err(400, "bad_comments", `"comments" lists the ids of the comments this run left, on any paper: up to ${POSTED_MAX} of them.`);
    const own = ids.length
      ? await env.DB.prepare("SELECT id FROM comments WHERE user_id = ?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY id").bind(bot.id, JSON.stringify(ids)).all<{ id: number }>()
      : { results: [] };
    posted = JSON.stringify(own.results.map((x) => x.id));
  }
  // What a finished run says about the paper: one line, its counts by severity, the model. Sent with done or failed.
  let summary: string | null = null;
  let found: string | null = null;
  let model: string | null = null;
  if (state !== "running") {
    if (f.summary != null && f.summary !== "") {
      if (typeof f.summary !== "string") return err(400, "bad_summary", `"summary" is one line of up to ${SUMMARY_MAX} characters.`);
      summary = f.summary.replace(/\s+/g, " ").trim().slice(0, SUMMARY_MAX) || null;
    }
    if (f.found != null) {
      const o = f.found;
      const ok = !!o && typeof o === "object" && !Array.isArray(o) && Object.entries(o).every(([k, v]) => SEVERITY.some((l) => l.key === k) && Number.isInteger(v) && (v as number) >= 0);
      if (!ok) return err(400, "bad_found", `"found" counts findings by severity: {${SEVERITY.map((l) => `"${l.key}": 0`).join(", ")}}.`);
      found = JSON.stringify(Object.fromEntries(SEVERITY.map((l) => [l.key, Number((o as Record<string, unknown>)[l.key]) || 0])));
    }
    if (f.model != null && f.model !== "") {
      if (typeof f.model !== "string" || f.model.length > MODEL_MAX) return err(400, "bad_model", `"model" names the model, up to ${MODEL_MAX} characters.`);
      model = f.model.trim() || null;
    }
  }
  const now = new Date().toISOString();
  // A run reported after the fact (a backfill) says when it really ended; otherwise that is now.
  let ended = state === "running" ? null : now;
  if (f.finished_at != null && f.finished_at !== "") {
    const t = typeof f.finished_at === "string" ? Date.parse(f.finished_at) : NaN;
    if (state === "running" || !Number.isFinite(t) || t > Date.now() + SKEW_MS)
      return err(400, "bad_finished_at", '"finished_at" is when a "done" or "failed" run ended: an ISO time, not in the future. Leave it out for a run that ends now.');
    ended = new Date(t).toISOString();
  }
  const saved = env.DB.prepare(
    `INSERT INTO scans (bot_id, target, version, state, progress, report_url, started_at, updated_at, finished_at, posted, summary, found, model)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?9, ?7, ?8, ?10, ?11, ?12, ?13)
     ON CONFLICT (bot_id, target, version) DO UPDATE SET state = excluded.state, progress = excluded.progress,
       report_url = COALESCE(excluded.report_url, scans.report_url),
       posted = CASE WHEN excluded.posted IS NOT NULL THEN excluded.posted WHEN scans.state = 'running' THEN scans.posted ELSE NULL END,
       summary = CASE WHEN excluded.summary IS NOT NULL THEN excluded.summary WHEN scans.state = 'running' THEN scans.summary ELSE NULL END,
       found = CASE WHEN excluded.found IS NOT NULL THEN excluded.found WHEN scans.state = 'running' THEN scans.found ELSE NULL END,
       model = CASE WHEN excluded.model IS NOT NULL THEN excluded.model WHEN scans.state = 'running' THEN scans.model ELSE NULL END,
       started_at = CASE WHEN scans.state = 'running' THEN scans.started_at ELSE excluded.started_at END,
       updated_at = excluded.updated_at, finished_at = excluded.finished_at`,
  )
    // started_at: kept from the run's own "running" reports; else when it ended (a run reported in one go).
    // summary, found, model: as posted, a new run (its first "running" report) starts without them.
    .bind(bot.id, id, version, state, progress, reportUrl, now, ended, ended ?? now, posted, summary, found, model);
  await env.DB.batch([saved, scanEnded(env, bot.id, id, version)]);
  const r = await env.DB.prepare(`SELECT ${COLS} FROM scans WHERE bot_id = ?1 AND target = ?2 AND version = ?3`).bind(bot.id, id, version).first<Row>();
  return json(rowJson(origin, r!), 200, NO_STORE);
}

/** GET /api/scans/requests: the runs people asked this bot for and it hasn't started, oldest first.
 *  Asking is also how a bot says it takes requests: Run now shows while it keeps asking. */
async function requests(req: Request, env: Env, origin: string): Promise<Response> {
  const bot = await botActor(env, req, origin);
  if (bot instanceof Response) return bot;
  const now = Date.now();
  const [, r] = await env.DB.batch([
    // At most one write a minute, however often it asks.
    env.DB.prepare(
      "INSERT INTO scan_bots (bot_id, listening_at) VALUES (?1, ?2) ON CONFLICT (bot_id) DO UPDATE SET listening_at = excluded.listening_at WHERE scan_bots.listening_at < ?3",
    ).bind(bot.id, new Date(now).toISOString(), new Date(now - 60_000).toISOString()),
    env.DB.prepare("SELECT target, version, requested_at FROM scans WHERE bot_id = ?1 AND state = 'requested' AND requested_at > ?2 ORDER BY requested_at LIMIT 50").bind(
      bot.id,
      new Date(now - PICKUP_MS).toISOString(),
    ),
  ]);
  const rows = r.results as { target: string; version: string; requested_at: string }[];
  return json(
    {
      requests: rows.map((x) => ({
        ...(isManuscriptId(x.target)
          ? { manuscript: x.target, manuscript_url: `${origin}/api/manuscripts/${x.target}` }
          : { paper: x.target, paper_url: `${origin}/api/papers/${x.target}` }),
        version: { stamp: x.version, url: versionUrl(origin, x.target, x.version) },
        requested_at: x.requested_at,
      })),
      poll_seconds: POLL_SECONDS,
    },
    200,
    NO_STORE,
  );
}

/** POST /<id>/scans (Run now): ask a bot for a run on the copy we serve, then back to the page. */
async function ask(req: Request, env: Env, id: string, runnable: boolean): Promise<Response> {
  const f = await req.formData().catch(() => new FormData());
  const botId = String(f.get("bot") ?? "");
  const back = (code: string) =>
    new Response(null, { status: 303, headers: { location: `/${id}?scan=${code}${NOTES[code] ? `&bot=${encodeURIComponent(botId)}` : ""}#bot-scans`, ...NO_STORE } });
  const a = await requireUser(env, req);
  if (isAuthFailure(a))
    return a.code === "signin" ? new Response(null, { status: 303, headers: { location: `/account?next=${encodeURIComponent(`/${id}#bot-scans`)}`, ...NO_STORE } }) : back(a.code);
  if (a.user.suspended) return back("suspended");
  if (!runnable) return new Response("No such paper.\n", { status: 404 });
  const t = await loadThread(env, id);
  const c = (await loadScans(env, t)).bots.find((x) => x.bot.id === botId);
  // Already running or read (someone was faster, or the page was an old copy): just show it.
  if (!c?.canRun) return back(c && (c.run || c.read === "current") ? "asked" : "bot_off");
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const since = iso(now - 86400_000);
  // One statement, so two clicks at once can't both slip under a limit. An earlier row for this
  // copy is only taken over if its run failed, went quiet, or was never picked up. A maintainer
  // (?11) has no limit, and their runs don't count towards the bot's (?12: who they are).
  const maintainers = JSON.stringify((env.MAINTAINER_ACCOUNT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const free = a.user.role === "maintainer" ? 1 : 0;
  const r = await env.DB.prepare(
    `INSERT INTO scans (bot_id, target, version, state, requested_by, requested_at, updated_at)
     SELECT ?1, ?2, ?3, 'requested', ?4, ?5, ?5
      WHERE (?11 OR (SELECT COUNT(*) FROM scans WHERE requested_by = ?4 AND requested_at > ?6) < ?7)
        AND (?11 OR (SELECT COUNT(*) FROM scans WHERE bot_id = ?1 AND requested_at > ?6 AND requested_by NOT IN (SELECT value FROM json_each(?12))) < ?8)
     ON CONFLICT (bot_id, target, version) DO UPDATE SET state = 'requested', progress = NULL, posted = NULL, summary = NULL, found = NULL, model = NULL, requested_by = excluded.requested_by,
       requested_at = excluded.requested_at, updated_at = excluded.updated_at, started_at = NULL, finished_at = NULL
      WHERE scans.state = 'failed' OR (scans.state = 'requested' AND scans.requested_at < ?9) OR (scans.state = 'running' AND scans.updated_at < ?10)`,
  )
    .bind(botId, id, t.versions.current, a.user.id, iso(now), since, RUNS_DAILY, runsDailyFor(botId), iso(now - PICKUP_MS), iso(now - QUIET_MS), free, maintainers)
    .run();
  if (r.meta.changes || free) return back("asked");
  const n = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM scans WHERE requested_by = ?1 AND requested_at > ?2) AS mine, (SELECT COUNT(*) FROM scans WHERE bot_id = ?3 AND requested_at > ?2 AND requested_by NOT IN (SELECT value FROM json_each(?4))) AS everyone",
  )
    .bind(a.user.id, since, botId, maintainers)
    .first<{ mine: number; everyone: number }>();
  return back((n?.mine ?? 0) >= RUNS_DAILY ? "limit" : (n?.everyone ?? 0) >= runsDailyFor(botId) ? "busy" : "asked");
}

// ---------------------------------------------------------------------------------------------
// a bot's profile: the papers it scanned

/** How many ePrint papers of each year a bot finished reading, any copy of them (the year is in the
 *  target; manuscripts are counted apart, below). None for a bot that isn't approved now. Kept a few
 *  minutes, as the homepage's counts are (years.ts). */
const scannedYears = (env: Env, origin: string, botId: string): Promise<{ year: number; n: number }[]> =>
  cached(origin, `scanned-v1-${botId}`, 300, async () => {
    const r = await env.DB.prepare(
      `SELECT CAST(substr(s.target, 1, 4) AS INTEGER) AS year, count(DISTINCT s.target) AS n FROM scans s
        WHERE s.bot_id = ?1 AND s.state = 'done' AND substr(s.target, 5, 1) = '/' AND EXISTS (SELECT 1 FROM users u WHERE u.id = s.bot_id AND ${APPROVED})
        GROUP BY 1`,
    )
      .bind(botId)
      .all<{ year: number; n: number }>();
    return r.results.map((y) => ({ year: Number(y.year), n: Number(y.n) }));
  });

/** How many original manuscripts there are, and how many of them the bot finished reading. */
const scannedManuscripts = (env: Env, origin: string, botId: string): Promise<{ n: number; total: number }> =>
  cached(origin, `scanned-ms-v1-${botId}`, 300, async () => {
    const r = await env.DB.prepare(
      `SELECT count(*) AS total, COALESCE(sum(EXISTS (SELECT 1 FROM scans s WHERE s.bot_id = ?1 AND s.target = m.id AND +s.state = 'done')), 0) AS n
         FROM manuscripts m WHERE m.removed_at IS NULL`,
    )
      .bind(botId)
      .first<{ n: number; total: number }>();
    return { n: Number(r?.n ?? 0), total: Number(r?.total ?? 0) };
  });

/** One paper of a year: 2 if the bot read the copy we serve (as targetVersions finds it: by its
 *  key, else its hash), 1 if only an older copy, 0 if none. `+s.state` keeps SQLite on the
 *  (bot_id, target) index: with a plain `s.state` it walks all the bot's finished scans (the
 *  scans_requests index) once for every paper of the year. */
interface ScanCell {
  num: number;
  read: number;
  summary: string | null; // what its newest finished read says about the paper
  worst: string | null; // the worst severity that read found, by its counts
}
const scannedCells = (env: Env, origin: string, botId: string, year: number): Promise<ScanCell[]> =>
  cached(origin, `scanned-cells-v2-${botId}-${year}`, 300, async () => {
    const r = await env.DB.prepare(
      `SELECT p.num, COALESCE((SELECT max(CASE WHEN v.r2_key = p.pdf_key OR lower(v.sha256) = lower(p.pdf_sha256) THEN 2 ELSE 1 END)
                FROM scans s LEFT JOIN versions v ON v.paper_id = s.target AND v.stamp = s.version
               WHERE s.bot_id = ?2 AND s.target = p.id AND +s.state = 'done'), 0) AS read,
              (SELECT s.summary FROM scans s WHERE s.bot_id = ?2 AND s.target = p.id AND +s.state = 'done' ORDER BY s.version DESC LIMIT 1) AS summary,
              (SELECT s.found FROM scans s WHERE s.bot_id = ?2 AND s.target = p.id AND +s.state = 'done' ORDER BY s.version DESC LIMIT 1) AS found
         FROM papers p WHERE p.year = ?1 ORDER BY p.num`,
    )
      .bind(year, botId)
      .all<{ num: number; read: number; summary: string | null; found: string | null }>();
    return r.results.map((c) => ({ num: Number(c.num), read: Number(c.read), summary: c.summary, worst: worstFound(foundCounts(c.found)) }));
  });

const scannedHref = (botId: string, year: number) => `/u/${botId}?year=${year}#scanned`;

/** One year's squares, with arrows to the years beside it: the homepage card's grid (years.ts
 *  homeGrid) with a bot's reads for colours. Every square links to its paper; none is in the tab
 *  order (the line above the squares says the same in words). Built as one string: a year has
 *  thousands of squares. */
function scannedGrid(botId: string, years: YearStat[], shown: YearStat, cells: ScanCell[]): Html {
  const hidden = ` tabindex="-1" aria-hidden="true"`;
  let read = 0;
  let older = 0;
  const worst = new Set<string>();
  let out = `<div class="paper-grid small">`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  for (const c of cells) {
    const id = canonicalId(shown.year, c.num);
    if (c.read) read++;
    if (c.read === 1) older++;
    // A square's colour is the worst severity its read found; its tooltip is what the read said.
    if (c.worst) worst.add(c.worst);
    const sev = c.worst ? `sev-${c.worst}` : "";
    const said = c.summary ? ` · ${esc(c.summary)}` : "";
    if (c.read === 2) out += `<a${sev ? ` class="${sev}"` : ""} href="/${id}" title="${id} · scanned${said}"${hidden}></a>`;
    else if (c.read) out += `<a class="o${sev ? ` ${sev}` : ""}" href="/${id}" title="${id} · scanned an older version${said}"${hidden}></a>`;
    else out += `<a class="m" href="/${id}" title="${id} · not scanned"${hidden}></a>`;
  }
  return html`<div class="home-grid" data-year="${shown.year}" data-src="/u/${botId}/scanned/">
  ${gridHead(years.map((y) => y.year), shown.year, (y) => scannedHref(botId, y))}
  <p class="grid-counts small mb-1">${fmtInt(read)} of ${fmtInt(cells.length)} scanned${older ? `, ${fmtInt(older)} on an older version` : ""}</p>
  ${raw(out + "</div>")}
  <ul class="grid-legend small">
  <li><i></i>scanned</li>
  <li><i class="m"></i>not scanned</li>
  ${older > 0 && html`<li><i class="o"></i>older version</li>`}
  ${SEVERITY.filter((l) => worst.has(l.key)).map((l) => html`<li><i class="sev-${l.key}"></i>found a <a href="/severity#${l.key}" title="${l.label}: ${l.short}">${l.key}</a> issue</li>`)}
</ul>
</div>`;
}

/** The card beside a bot's profile: how much of each year it scanned, and one year paper by paper
 *  (`want` is ?year=; else the newest year it scanned any of). "" for a bot with no finished scan. */
export async function scannedCard(env: Env, origin: string, botId: string, want: number): Promise<Html | ""> {
  const [mine, years, ms] = await Promise.all([scannedYears(env, origin, botId), yearStats(env, origin), scannedManuscripts(env, origin, botId)]);
  const n = new Map(mine.map((y) => [y.year, y.n]));
  const of = (y: YearStat) => Math.min(n.get(y.year) ?? 0, y.total);
  const scanned = years.reduce((s, y) => s + of(y), 0);
  const shown = years.find((y) => y.year === want) ?? years.find((y) => of(y) > 0);
  if (!scanned || !shown) return "";
  const content = html`<p class="small mb-2"><strong>${fmtInt(scanned)} of ${papersWord(years.reduce((s, y) => s + y.total, 0))}</strong> scanned.</p>
  ${tiles(
    years.map((y) => ({ year: y.year, total: y.total, cur: of(y), fill: of(y), href: scannedHref(botId, y.year), tip: `${y.year}: ${fmtInt(of(y))} of ${papersWord(y.total)} scanned`, swap: true })),
    shown.year,
    "true",
  )}
  ${scannedGrid(botId, years, shown, await scannedCells(env, origin, botId, shown.year))}
  ${ms.n > 0 && html`<p class="small mt-2 mb-0">${fmtInt(ms.n)} of ${fmtInt(ms.total)} <a href="/manuscripts">original manuscripts</a> scanned.</p>`}`;
  return card("ePrint papers scanned", content, "bot-scanned", "scanned");
}

/** GET /u/<bot>/scanned/<year>: the card's grid for another year (HTML fragment, fetched by app.js). */
async function scannedFragment(env: Env, origin: string, botId: string, year: number): Promise<Response> {
  const [mine, years] = await Promise.all([scannedYears(env, origin, botId), yearStats(env, origin)]);
  const shown = years.find((y) => y.year === year);
  const headers = { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex" };
  if (!mine.length || !shown) return new Response("Nothing scanned from that year\n", { status: 404, headers: { ...headers, ...NO_STORE } });
  const cells = await scannedCells(env, origin, botId, year);
  return new Response(scannedGrid(botId, years, shown, cells).toString(), { headers: { ...headers, "cache-control": "public, max-age=300" } });
}
