// Bot profiles (name, handle, bio, website, picture) are operator-supplied data. A bot belongs
// to an organization: an account a maintainer marked as one (users.bot_limit, moderation.ts). Whoever logs in
// to it adds people by one-use link; they and it manage its bots, and maintainers manage every bot. Each
// bot has API keys, named, which last until they revoke them. A bot is public once it is added; until it
// has posted or reported a scan it can be deleted, and after that only retired.
// A maintainer can also approve a bot (a higher daily limit, comments.ts) and bind an approved bot
// to a GitHub Actions workflow: POST /api/bots/token then trades that workflow's OIDC token for a
// 1-hour key (docs/ACCOUNTS.md), so a scheduled job runs with no stored secret. Approval and the
// binding are shown to maintainers only. An approved bot can instead run from a server connected
// through /connect (agentapi.ts, bot grants); its row here shows it, with a Disconnect button.
import { ignoreRequests, requestsWord, wanted, type Wanted } from "./requests";
import { pager } from "./ui";
import type { Env } from "./db";
import { avatar, chevron, loadOrgs, type Org, orgPath, settingsShell } from "./account";
import {
  type Actor, authJson, authOrigin, cleanName, cleanStatus, cleanWebsite, isAuthFailure, loadUser, managesBot, NAME_MAX, nameProblem, orgsOf, publicUsers, randomToken,
  redirect303, requireUser, setPhoto, setProfile, sha256hex, STATUS_MAX, statusProblem, stripJpeg, uploadedPhotoUrl, type User, WEBSITE_MAX,
} from "./auth";
import { BOT_KEYS_MAX, createBotKey, dropBotConnects, err, json, mintWorkflowKey, revokeBotGrants, revokeBotKeys, revokeOwnKeys, WORKFLOW_KEY_MINUTES } from "./agentapi";
import { html, type Html, type Val } from "./html";
import { messagePage } from "./layout";
import { parseEmail } from "./orcid";
import { parseWorkflowRef, verifyGithubOidc } from "./oidc";
import { siteOrigin } from "./seo";

export const AVATAR_MAX = 128 * 1024; // an uploaded photo (bots and people)
const BIO_MAX = 4000;
const HANDLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = "/account/bots";
interface Bot {
  id: string;
  custom_name: string;
  bot_owner: string | null;
  bot_approved_at: string | null;
  bot_retired_at: string | null; // its page and comments stay, and it gets no keys
  unused: number; // 1 while it can be deleted (UNUSED)
  repository: string | null; // its bound workflow, if any
  workflow: string | null;
  ref: string | null;
  connected_at: string | null; // its connected server (bot_grants), if any
  connected_used: string | null;
}
/** One of a bot's own API keys (api_tokens with a name). */
interface BotKey {
  id: string;
  name: string;
  created_at: string;
}
const KEY_NAME_MAX = 60;
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const REF = /^refs\/(heads|tags)\/[^\s@]{1,200}$/;

// Handles that would pass for the site, ePrint or the IACR.
const RESERVED = /e-?print|iacr|open-?cryptology/;
const HANDLE_RULE = "Use 1–40 lowercase letters, numbers or hyphens. Start with a letter or number.";

const PAGE = /^\/account\/bots(?:\/([a-z0-9][a-z0-9-]{0,39}))?$/;
const ORG_PAGE = /^\/account\/org\/([a-z0-9]{4,40})(\/bots|\/bots\/new|\/people)?$/;
export const isBotsPath = (path: string): boolean => PAGE.test(path) || ORG_PAGE.test(path);
/** "join" is where invite links lead, and "new" was the form that adds a bot: no bots' handles. */
const ASKS_PAGE = 20; // requested reviews on one page
const NEW = "new";
const JOIN = "join";
const pageOf = (id: string) => `${PATH}/${id.slice(4)}`;

interface Owner extends Org {
  limit: number;
}
/** The organizations whose bots `u` manages: all of them, for a maintainer. */
async function owners(env: Env, u: User): Promise<Owner[]> {
  const all = u.role === "maintainer";
  const { results } = await env.DB.prepare(
    `SELECT id, bot_limit FROM users WHERE bot_limit IS NOT NULL AND bot_bio IS NULL AND deleted_at IS NULL
        AND (?1 IS NULL OR id IN (SELECT value FROM json_each(?1)))`,
  ).bind(all ? null : JSON.stringify(await orgsOf(env, u))).all<{ id: string; bot_limit: number }>();
  const limits = new Map(results.map((r) => [r.id, r.bot_limit]));
  return (await loadOrgs(env, [...limits.keys()])).map((o) => ({ ...o, limit: limits.get(o.id)! }));
}
/** Who adds and removes an organization's people: whoever logs in to it, and maintainers. */
const runsOrg = (u: User, orgId: string): boolean => u.role === "maintainer" || u.id === orgId;

const PEOPLE_MAX = 10; // per organization
const INVITE_DAYS = 7;
const INVITES_A_DAY = 20; // per organization
const PEOPLE_SQL = "SELECT count(*) FROM bot_admins WHERE bot_id = ?1";
/** An invite that can still be used (?2: now). */
const PENDING = "used_at IS NULL AND email IS NOT NULL AND expires_at > ?2";
/** SQL: account `who` has the email address `email` on one of its log-in methods. */
const HAS_EMAIL = (who: string, email: string) =>
  `EXISTS (SELECT 1 FROM identities n JOIN identity_emails e ON e.provider = n.provider AND e.provider_user_id = n.provider_user_id WHERE n.user_id = ${who} AND e.email = ${email})`;

/** `u`: whose picture it is; null for a bot not added yet. */
const pictureField = (u: User | null) => html`<div class="set-field"><span class="set-label">Picture</span><div class="photo-pick">
    ${u && html`<label class="photo-opt"><input class="visually-hidden" type="radio" name="photo" value="now" checked>${avatar(u)}<span class="photo-opt-label">Now</span></label>`}
    <label class="photo-opt photo-new"><input class="visually-hidden" type="file" name="photo_file" accept="image/*"><span class="avatar photo-plus" aria-hidden="true">+</span><span class="photo-opt-label">Upload</span></label>
  </div></div>`;
const websiteField = (v: string) => field("Website", html`<input class="form-control" name="website" value="${v}" maxlength="${WEBSITE_MAX}" inputmode="url" autocomplete="off" spellcheck="false">`);
/** The picture sent with a form: null when there is none, or why it can't be used. */
async function sentPicture(form: FormData): Promise<Uint8Array | null | string> {
  const file = form.get("photo_file");
  if (!(file instanceof File && file.size)) return null;
  if (file.size > AVATAR_MAX) return "Use a picture of up to 128 KB.";
  return stripJpeg(new Uint8Array(await file.arrayBuffer())) ?? "Choose a JPEG picture.";
}

const RETIRED = html`<span class="cm-flair">Retired</span>`;

const NOTICES: Record<string, string> = {
  created: "The bot is public. Create a key for it.", saved: "Saved.", deleted: "Bot deleted.", revoked: "Key revoked.", ignored: "Requests ignored.",
  approved: "Bot approved.", unapproved: "Approval removed.", bound: "Workflow bound.", unbound: "Workflow unbound.",
  retired: "The bot is retired.", unretired: "The bot is back. Create a key for it.",
  disconnected: "Server disconnected.", joined: "You’re in.", removed: "Removed.", invited: "Invite sent.", cancelled: "Invite cancelled.",
};
const noticeOf = (url: URL) => {
  const k = url.searchParams.get("saved") ?? "";
  return Object.hasOwn(NOTICES, k) ? { ok: NOTICES[k] } : {};
};

interface Typed {
  name: string;
  handle: string;
  bio: string;
  website: string;
  owner: string;
}
const field = (label: string, control: Html, hint = ""): Html =>
  html`<div class="set-field"><label><span class="set-label">${label}</span>${control}</label>${hint && html`<p class="settings-fine">${hint}</p>`}</div>`;
const nameField = (v: string) => field("Name", html`<input class="form-control" name="name" value="${v}" maxlength="${NAME_MAX * 2}" autocomplete="off" required>`);
const handleField = (v: string) =>
  field(
    "Handle",
    html`<span class="handle-in"><span>/u/bot-</span><input class="form-control" name="handle" value="${v}" pattern="[a-z0-9][a-z0-9\\-]{0,39}" title="Lowercase letters, numbers and hyphens" maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false" required></span>`,
    "Can’t be changed later.",
  );

const bioField = (v: string) => field("Bio", html`<textarea class="form-control" name="bio" rows="8" maxlength="${BIO_MAX}">${v}</textarea>`, "**bold** and [links](https://example.org) work.");

/** SQL: the bot in `users` (as `u`) has never posted or reported a scan, so it can be deleted. */
const UNUSED = (u: string) =>
  `(NOT EXISTS (SELECT 1 FROM comments c WHERE c.user_id = ${u}.id) AND NOT EXISTS (SELECT 1 FROM scans s WHERE s.bot_id = ${u}.id AND s.state <> 'requested'))`;

/** The bots of the organizations in `ids`, or every bot (null), as rows. */
async function botRows(env: Env, ids: string[] | null): Promise<{ owner: string | null; retired: boolean; row: Html }[]> {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.custom_name, u.bot_owner, u.bot_retired_at, u.bot_avatar IS NOT NULL AS pic, u.photo_at,
            EXISTS (SELECT 1 FROM bot_grants g WHERE g.bot_id = u.id AND g.revoked_at IS NULL) OR EXISTS (SELECT 1 FROM bot_workflows w WHERE w.bot_id = u.id)
              OR EXISTS (SELECT 1 FROM api_tokens t WHERE t.user_id = u.id AND t.name IS NOT NULL AND t.revoked_at IS NULL) AS connected,
            (SELECT count(*) FROM review_requests r WHERE r.bot_id = u.id AND r.closed IS NULL) AS asks
       FROM users u WHERE u.bot_bio IS NOT NULL AND u.deleted_at IS NULL AND (?1 IS NULL OR u.bot_owner IN (SELECT value FROM json_each(?1))) ORDER BY u.bot_retired_at IS NOT NULL, u.custom_name, u.id`,
  ).bind(ids && JSON.stringify(ids)).all<{ id: string; custom_name: string; bot_owner: string | null; bot_retired_at: string | null; pic: number; photo_at: string | null; connected: number; asks: number }>();
  return results.map((b) => ({
    owner: b.bot_owner,
    retired: !!b.bot_retired_at,
    row: html`<a class="acct-row acct-link" href="${pageOf(b.id)}">
      ${avatar({ displayName: b.custom_name, avatar: b.pic ? uploadedPhotoUrl(b.id, b.photo_at) : "" })}
      <span class="acct-main"><span class="acct-label">${b.custom_name}</span>${!b.bot_retired_at && html`<span class="acct-sub">${b.connected ? "Connected" : "Not connected"}${b.asks > 0 && ` · ${requestsWord(b.asks)}`}</span>`}</span>
      ${!!b.bot_retired_at && RETIRED}${chevron}</a>`,
  }));
}

/** /account/bots, for maintainers: every organization and its bots. */
async function allPage(env: Env, who: Actor, url: URL): Promise<Response> {
  const [own, bots] = await Promise.all([owners(env, who.user), botRows(env, null)]);
  const group = (title: Val, rows: Html[]) => html`<section class="set-group"><h3 class="acct-h">${title}</h3>
    ${rows.length ? html`<div class="acct-card">${rows}</div>` : html`<p class="settings-hint">No bots yet.</p>`}</section>`;
  const none = bots.filter((b) => !own.some((o) => o.id === b.owner));
  return settingsShell(env, who.user, "maintainer", {
    title: "Organizations and bots",
    notice: noticeOf(url),
    body: html`${own.map((o) => group(html`<a href="${orgPath(o.id, "bots")}">${o.name}</a>`, bots.filter((b) => b.owner === o.id).map((b) => b.row)))}
    ${none.length > 0 && group("No organization", none.map((b) => b.row))}`,
  });
}

/** /account/org/<id>/bots: an organization's bots. */
async function orgBotsPage(env: Env, who: Actor, org: Owner, url: URL): Promise<Response> {
  const bots = await botRows(env, [org.id]);
  const n = bots.filter((b) => !b.retired).length;
  return settingsShell(env, who.user, "bots", {
    org,
    title: "Bots",
    aside: n < org.limit && html`<a class="btn btn-sm hm-primary" href="${orgPath(org.id, "bots")}/${NEW}">Add a bot</a>`,
    notice: noticeOf(url),
    body: html`${bots.length ? html`<div class="acct-card">${bots.map((b) => b.row)}</div>` : html`<p class="settings-hint">No bots yet.</p>`}
    <p class="settings-fine">${n} of ${org.limit} · <a href="/docs/bots">Running a bot</a></p>`,
  });
}

/** /account/org/<id>/people: who manages its bots, and, for those who add people, who is invited. */
async function peoplePage(env: Env, who: Actor, org: Owner, url: URL, typed = "", error?: string, status = 200): Promise<Response> {
  const runs = runsOrg(who.user, org.id);
  const [rows, invites] = await Promise.all([
    env.DB.prepare("SELECT user_id FROM bot_admins WHERE bot_id = ?1 ORDER BY created_at").bind(org.id).all<{ user_id: string }>(),
    env.DB.prepare(`SELECT hash, email, expires_at FROM bot_invites WHERE bot_id = ?1 AND ${PENDING} ORDER BY created_at`).bind(org.id, new Date().toISOString()).all<{ hash: string; email: string; expires_at: string }>(),
  ]);
  const ids = rows.results.map((p) => p.user_id);
  const pending = runs ? invites.results : [];
  const names = await publicUsers(env, ids);
  const hidden = html`<input type="hidden" name="org" value="${org.id}">`;
  const row = (id: string) => {
    const u = names.get(id);
    const me = id === who.user.id;
    return html`<div class="acct-row">${u && avatar(u)}<span class="acct-main"><a class="acct-label" href="/u/${id}">${u?.displayName ?? id}</a></span>
      ${(runs || me) && html`<form method="post" action="${PATH}">${hidden}<input type="hidden" name="user" value="${id}"><button class="btn btn-sm btn-link" name="action" value="remove">${me ? "Leave" : "Remove"}</button></form>`}</div>`;
  };
  const invited = (i: { hash: string; email: string; expires_at: string }) => html`<div class="acct-row">${avatar({ displayName: i.email, avatar: "" })}
      <span class="acct-main"><span class="acct-label">${i.email}</span><span class="acct-sub">Invited, until ${i.expires_at.slice(0, 10)}</span></span>
      <form method="post" action="${PATH}">${hidden}<input type="hidden" name="invite" value="${i.hash}"><button class="btn btn-sm btn-link" name="action" value="uninvite">Cancel</button></form></div>`;
  return settingsShell(env, who.user, "people", {
    org,
    title: "People",
    notice: { ...noticeOf(url), err: error },
    status,
    body: html`<div class="org-people">
    ${runs && ids.length + pending.length < PEOPLE_MAX && html`<form class="org-invite" method="post" action="${PATH}">${hidden}
      <input class="form-control" type="email" name="email" value="${typed}" maxlength="254" placeholder="Email address they log in with" aria-label="Email address they log in with" autocomplete="off" required>
      <button class="btn hm-primary" name="action" value="invite">Invite</button></form>`}
    ${ids.length + pending.length ? html`<div class="acct-card">${ids.map(row)}${pending.map(invited)}</div>` : html`<p class="settings-hint">Nobody yet.</p>`}
    <p class="settings-fine">${ids.length} of ${PEOPLE_MAX}. They manage ${org.name}’s bots.</p></div>`,
  });
}

/** /account/org/<id>: the public profile of an organization nobody logs in to. */
async function orgProfilePage(env: Env, who: Actor, org: Owner, url: URL, typed?: { name: string; status: string; website: string }, err?: string, status = 200): Promise<Response> {
  const u = await loadUser(env, org.id);
  if (!u) return noBot(env);
  const v = typed ?? { name: u.displayName, status: u.status ?? "", website: u.website ?? "" };
  return settingsShell(env, who.user, "org", {
    org,
    title: "Profile",
    aside: html`<a href="/u/${org.id}">View profile</a>`,
    notice: { ...noticeOf(url), err },
    status,
    body: html`<form class="set-form" action="${PATH}" method="post" enctype="multipart/form-data">
  <input type="hidden" name="action" value="org-profile"><input type="hidden" name="org" value="${org.id}">
  ${pictureField(u)}
  ${nameField(v.name)}
  ${field("Status", html`<input class="form-control" name="status" value="${v.status}" maxlength="${STATUS_MAX * 2}" autocomplete="off">`)}
  ${websiteField(v.website)}
  <button class="btn hm-primary set-save" type="submit">Save</button>
</form>`,
  });
}

/** /account/org/<id>/bots/new. `err` with what was typed, when adding it failed. */
async function newPage(env: Env, who: Actor, org: Owner, typed?: Typed, err?: string, status = 200): Promise<Response> {
  return settingsShell(env, who.user, "bots", {
    org,
    title: "Add a bot",
    aside: html`<a href="${orgPath(org.id, "bots")}">All bots</a>`,
    notice: { err },
    status,
    body: html`<form class="set-form" method="post" action="${PATH}" enctype="multipart/form-data">
  <input type="hidden" name="action" value="create"><input type="hidden" name="owner" value="${org.id}">
  ${pictureField(null)}
  ${nameField(typed?.name ?? "")}
  ${handleField(typed?.handle ?? "")}
  ${bioField(typed?.bio ?? "")}
  ${websiteField(typed?.website ?? "")}
  <button class="btn hm-primary set-save" type="submit">Add bot</button>
</form>`,
  });
}

/** /account/bots/<handle>: everything about one bot. `key`: one just created, shown this once. */
async function editPage(env: Env, who: Actor, id: string, url: URL, typed?: Typed, err?: string, status = 200, key?: { name: string; token: string }): Promise<Response> {
  const asksPage = Math.max(1, Math.min(9999, Math.floor(Number(url.searchParams.get("requests"))) || 1));
  const [user, keys, bot, asks] = await Promise.all([
    loadUser(env, id),
    env.DB.prepare("SELECT id, name, created_at FROM api_tokens WHERE user_id = ?1 AND name IS NOT NULL AND revoked_at IS NULL ORDER BY created_at DESC").bind(id).all<BotKey>(),
    env.DB.prepare(
      `SELECT u.id, u.custom_name, u.bot_owner, u.bot_approved_at, u.bot_retired_at, ${UNUSED("u")} AS unused, w.repository, w.workflow, w.ref, g.created_at AS connected_at, g.last_used_at AS connected_used
         FROM users u LEFT JOIN bot_workflows w ON w.bot_id = u.id LEFT JOIN bot_grants g ON g.bot_id = u.id AND g.revoked_at IS NULL
        WHERE u.id = ?1 AND u.bot_bio IS NOT NULL AND u.deleted_at IS NULL`,
    ).bind(id).first<Bot>(),
    wanted(env, id, ASKS_PAGE, (asksPage - 1) * ASKS_PAGE),
  ]);
  if (!user || !bot) return noBot(env);
  const v = typed ?? { name: user.displayName, handle: id.slice(4), bio: user.botBio ?? "", website: user.website ?? "", owner: "" };
  const hidden = html`<input type="hidden" name="id" value="${id}">`;
  const org = (await owners(env, who.user)).find((o) => o.id === bot.bot_owner);
  return settingsShell(env, who.user, org ? "bots" : "maintainer", {
    org,
    title: user.displayName,
    aside: html`<a href="${org ? orgPath(org.id, "bots") : PATH}">All bots</a>`,
    notice: { ...noticeOf(url), err },
    status,
    body: html`${key && html`<div class="settings-notice bot-key" role="status"><p>The new key, <strong>${key.name}</strong>. Copy it now: it isn’t shown again.</p>
      <p><code id="bot-key">${key.token}</code></p><button class="btn btn-sm btn-outline-dark" type="button" data-copy="bot-key">Copy key</button></div>`}
    ${bot.bot_retired_at
      ? html`<div class="settings-notice retired-bar"><span>${RETIRED}</span><a href="/u/${id}">View profile</a>
    <form action="${PATH}" method="post">${hidden}<button class="btn btn-sm btn-outline-dark" name="action" value="unretire">Bring back</button></form></div>`
      : html`<p><a href="/u/${id}">View profile</a></p>`}
<form class="set-form" action="${PATH}" method="post" enctype="multipart/form-data">
  ${hidden}<input type="hidden" name="action" value="edit">
  ${pictureField(user)}
  ${nameField(v.name)}
  ${bioField(v.bio)}
  ${websiteField(v.website)}
  <button class="btn hm-primary set-save" type="submit">Save</button>
</form>
${!bot.bot_retired_at && html`${asks.papers.length > 0 && requestsSection(id, hidden, asks, asksPage)}${keySection(bot, keys.results, hidden, who.user.role === "maintainer")}${who.user.role === "maintainer" && access(bot, hidden)}`}
${bot.unused
  ? html`<section class="set-group bot-more"><h3 class="acct-h">Delete bot</h3>
  <details class="danger-confirm"><summary class="btn btn-sm btn-danger-outline">Delete bot…</summary>
    <form action="${PATH}" method="post" class="danger-form">${hidden}
      <label class="set-check"><input type="checkbox" name="confirm" value="yes" required> Yes, delete this bot</label>
      <button class="btn btn-sm btn-danger-outline" name="action" value="delete">Delete forever</button></form></details></section>`
  : !bot.bot_retired_at && html`<section class="set-group bot-more"><h3 class="acct-h">Retire bot</h3>
  <details class="danger-confirm"><summary class="btn btn-sm btn-danger-outline">Retire bot…</summary>
    <form action="${PATH}" method="post" class="danger-form">${hidden}<span class="acct-sub">Its keys stop at once. Its page and comments stay.</span>
      <button class="btn btn-sm btn-danger-outline" name="action" value="retire">Retire</button></form></details></section>`}`,
  });
}

/** The reviews readers asked this bot for: each paper, and how many people want it. */
const requestsSection = (id: string, hidden: Html, w: { papers: Wanted[]; total: number }, page: number): Html => {
  const pages = Math.ceil(w.total / ASKS_PAGE);
  const to = (p: number) => `${pageOf(id)}?requests=${p}#requests`;
  return html`<section class="set-group bot-more" id="requests"><h3 class="acct-h">Requested reviews</h3>
  <div class="acct-card">${w.papers.map((a) => html`<div class="acct-row"><a class="acct-main acct-paper" href="/${a.target}?comment=seen#bot-scans"><span class="acct-label tex">${a.title || a.target}</span><span class="acct-sub">${a.target} · ${requestsWord(a.n)} · ${a.latest.slice(0, 10)}</span></a>
    <form action="${PATH}" method="post">${hidden}<input type="hidden" name="paper" value="${a.target}"><button class="btn btn-sm btn-link" name="action" value="ignore" aria-label="Ignore ${a.target}">Ignore</button></form></div>`)}</div>
  ${pager({ label: "Requested reviews", prev: page > 1 ? to(page - 1) : null, next: page < pages ? to(page + 1) : null, at: { page, pages } })}</section>`;
};

/** A bot's API keys. */
const keySection = (bot: Bot, keys: BotKey[], hidden: Html, maintainer: boolean): Html => {
  const row = (k: BotKey) => html`<div class="acct-row"><span class="acct-main"><span class="acct-label">${k.name}</span><span class="acct-sub">Created ${k.created_at.slice(0, 10)}</span></span>
      <details class="danger-confirm"><summary class="btn btn-sm btn-link">Revoke</summary>
        <form action="${PATH}" method="post">${hidden}<input type="hidden" name="key" value="${k.id}"><button class="btn btn-sm btn-danger-outline" name="action" value="revoke">Revoke now</button></form></details></div>`;
  return html`<section class="set-group bot-more bot-keys"><h3 class="acct-h">API keys</h3>
  <p class="settings-hint">The bot posts with one. Each works until you revoke it. <a href="/docs/bots#key">How to post</a></p>
  ${keys.length > 0 && html`<div class="acct-card">${keys.map(row)}</div>`}
  ${!(bot.bot_approved_at || maintainer)
    ? html`<p class="settings-hint">A maintainer turned off this bot’s access. <a href="/contact?topic=bot">Contact us</a></p>`
    : keys.length < BOT_KEYS_MAX && html`<form class="org-invite" action="${PATH}" method="post">${hidden}
      <input class="form-control" name="name" maxlength="${KEY_NAME_MAX}" placeholder="Name of the new key" aria-label="Name of the new key" autocomplete="off" required>
      <button class="btn btn-outline-dark" name="action" value="issue">Create key</button></form>`}
  </section>`;
};

/** For maintainers: a bot's approval, server and workflow. */
const access = (bot: Bot, hidden: Html): Html => html`<section class="set-group bot-more"><h3 class="acct-h">For maintainers</h3>
    <form action="${PATH}" method="post">${hidden}
      ${bot.bot_approved_at
        ? html`<button class="btn btn-sm btn-outline-dark" name="action" value="unapprove">Remove approval</button>`
        : html`<button class="btn btn-sm btn-outline-dark" name="action" value="approve">Approve</button>`}
    </form>
    ${bot.bot_approved_at && html`<p class="settings-hint">Approved ${bot.bot_approved_at.slice(0, 10)}.</p>
    ${bot.connected_at && html`<form action="${PATH}" method="post">${hidden}
      <p class="settings-hint">Runs from a server connected ${bot.connected_at.slice(0, 10)}, last key ${(bot.connected_used ?? bot.connected_at).slice(0, 16).replace("T", " ")} UTC.</p>
      <button class="btn btn-sm btn-outline-dark" name="action" value="disconnect">Disconnect server</button></form>`}
    ${bot.repository
      ? html`<form action="${PATH}" method="post">${hidden}
      <p class="settings-hint">Runs from <code>${bot.repository}</code>, <code>${bot.workflow}</code>${bot.ref ? html` on <code>${bot.ref}</code>` : ""}.</p>
      <button class="btn btn-sm btn-outline-dark" name="action" value="unbind">Unbind workflow</button></form>`
      : html`<details><summary>Bind a GitHub workflow</summary>
      <form class="contact-form" action="${PATH}" method="post">${hidden}
        <label>Repository <input class="form-control" name="repository" placeholder="owner/name" required></label>
        <label>Workflow file <input class="form-control" name="workflow" placeholder=".github/workflows/bot.yml" required></label>
        <label>Ref (optional) <input class="form-control" name="ref" placeholder="refs/heads/main"></label>
        <button class="btn btn-outline-dark" name="action" value="bind">Bind workflow</button>
      </form></details>`}`}
  </section>`;

const noBot = (env: Env) => messagePage(env, 404, "No such bot", html`<p><a href="${PATH}">All bots</a></p>`, { cache: "no-store", noindex: true });

/** Why a handle can't be taken, or null if it can (it may still be in use). */
const handleProblem = (h: string): string | null =>
  !HANDLE.test(h) ? HANDLE_RULE : h === NEW || h === JOIN || RESERVED.test(h) ? "That handle is reserved." : null;

/** /account/bots/join?token=…: an invite link. */
async function joinPage(env: Env, who: Actor, token: string, error?: string): Promise<Response> {
  const org = await env.DB.prepare(
    `SELECT o.id, i.email, ${HAS_EMAIL("?3", "i.email")} AS theirs FROM bot_invites i JOIN users o ON o.id = i.bot_id
      WHERE i.hash = ?1 AND i.${PENDING.replaceAll(" AND ", " AND i.")} AND o.bot_limit IS NOT NULL AND o.deleted_at IS NULL`,
  ).bind(await sha256hex(token), new Date().toISOString(), who.user.id).first<{ id: string; email: string; theirs: number }>();
  const opts = { cache: "no-store", noindex: true } as const;
  if (!org) return messagePage(env, 410, "This link no longer works", html`<p>It was used, cancelled or is too old. Ask for a new one.</p>`, opts);
  const name = (await publicUsers(env, [org.id])).get(org.id)?.displayName ?? "";
  if (org.id === who.user.id) return messagePage(env, 200, `Join ${name}`, html`<p>You’re logged in as ${name}. This link is for someone else.</p>`, opts);
  if (!org.theirs)
    return messagePage(env, 403, `Join ${name}`, html`<p>This invite is for ${org.email}. You’re logged in as ${who.user.displayName}, without that address.</p>
<form method="post" action="/auth/logout"><input type="hidden" name="next" value="${PATH}/${JOIN}?token=${token}"><button class="btn hm-primary">Log out and use ${org.email}</button></form>`, opts);
  return messagePage(env, error ? 409 : 200, `Join ${name}`, html`${error && html`<p class="settings-notice">${error}</p>`}
<p>You’ll manage its bots, as ${who.user.displayName}.</p>
<form method="post" action="${PATH}"><input type="hidden" name="token" value="${token}"><button class="btn hm-primary" name="action" value="join">Join</button></form>`, opts);
}

/** Use an invite link: the link, the address it was sent to and the number of people are checked in the statement that adds them. */
async function join(env: Env, who: Actor, token: string): Promise<Response> {
  const hash = await sha256hex(token);
  const now = new Date().toISOString();
  const [added] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO bot_admins (bot_id, user_id, added_by, created_at)
       SELECT i.bot_id, ?2, i.created_by, ?3 FROM bot_invites i JOIN users o ON o.id = i.bot_id
        WHERE i.hash = ?1 AND i.used_at IS NULL AND i.expires_at > ?3 AND ${HAS_EMAIL("?2", "i.email")} AND i.bot_id <> ?2 AND o.bot_limit IS NOT NULL AND o.deleted_at IS NULL
          AND (SELECT count(*) FROM bot_admins a WHERE a.bot_id = i.bot_id) < ${PEOPLE_MAX}
       ON CONFLICT DO NOTHING`,
    ).bind(hash, who.user.id, now),
    env.DB.prepare("UPDATE bot_invites SET used_at = ?2, email = NULL WHERE hash = ?1 AND changes() > 0").bind(hash, now),
  ]);
  if (added.meta.changes) {
    const org = await env.DB.prepare("SELECT bot_id FROM bot_invites WHERE hash = ?1").bind(hash).first<string>("bot_id");
    return redirect303(`${orgPath(org!, "bots")}?saved=joined`);
  }
  const already = await env.DB.prepare("SELECT 1 FROM bot_admins a JOIN bot_invites i ON i.bot_id = a.bot_id WHERE i.hash = ?1 AND a.user_id = ?2").bind(hash, who.user.id).first();
  return already ? redirect303(PATH) : joinPage(env, who, token, `It already has ${PEOPLE_MAX} people.`);
}

/** Invites, with the addresses they went to, go after a week. */
export const pruneInvites = (env: Env): Promise<unknown> =>
  env.DB.prepare("DELETE FROM bot_invites WHERE created_at < ?1").bind(new Date(Date.now() - INVITE_DAYS * 86400_000).toISOString()).run();

function inviteMail(env: Env, from: User, org: Owner, email: string, link: string): { subject: string; text: string; html: string } {
  const what = from.id === org.id ? `${org.name} invited you to manage its bots on ${env.SITE_NAME}.` : `${from.displayName} invited you to manage ${org.name}’s bots on ${env.SITE_NAME}.`;
  const how = `Log in with ${email}. The link works for ${INVITE_DAYS} days.`;
  const why = "If you weren’t expecting this, ignore it: nothing happens unless you join.";
  return {
    subject: `Join ${org.name} on ${env.SITE_NAME}`,
    text: `${what}\n\nJoin: ${link}\n\n${how}\n\n${why}\n`,
    html: html`<p>${what}</p>
<p><a href="${link}">Join ${org.name}</a></p>
<p>${how}</p>
<p>${why}</p>`.value,
  };
}

/** Invite, cancel an invite and remove: what the organization itself and maintainers do. Anyone may leave, and
 *  edit the profile of an organization nobody logs in to. */
async function orgAction(env: Env, who: Actor, url: URL, action: string, form: FormData, field: (k: string) => string): Promise<Response> {
  const org = (await owners(env, who.user)).find((o) => o.id === field("org"));
  if (!org) return err(404, "no_organization", "No such organization.");
  if (action === "org-profile") {
    if (org.login) return authJson({ code: "role", status: 403 }); // it has its own Settings > Profile
    const typed = { name: field("name"), status: field("status"), website: field("website") };
    const fail = (message: string) => orgProfilePage(env, who, org, url, typed, message, 400);
    const problem = nameProblem(typed.name) ?? statusProblem(typed.status);
    if (problem) return fail(problem);
    const website = cleanWebsite(typed.website);
    if (website === undefined) return fail("That website address doesn’t work.");
    const picture = await sentPicture(form);
    if (typeof picture === "string") return fail(picture);
    await setProfile(env, org.id, { name: typed.name, status: cleanStatus(typed.status), website });
    if (picture) await setPhoto(env, org.id, "upload", picture);
    return redirect303(`${orgPath(org.id, "org")}?saved=saved`);
  }
  if (action === "remove") {
    const user = field("user");
    if (user !== who.user.id && !runsOrg(who.user, org.id)) return authJson({ code: "role", status: 403 });
    await env.DB.prepare("DELETE FROM bot_admins WHERE bot_id = ?1 AND user_id = ?2").bind(org.id, user).run();
    return redirect303(user === who.user.id && !runsOrg(who.user, org.id) ? PATH : `${orgPath(org.id, "people")}?saved=removed`);
  }
  if (!runsOrg(who.user, org.id)) return authJson({ code: "role", status: 403 });
  const now = new Date();
  if (action === "uninvite") {
    await env.DB.prepare("UPDATE bot_invites SET expires_at = ?3, email = NULL WHERE bot_id = ?1 AND hash = ?2 AND used_at IS NULL").bind(org.id, field("invite"), now.toISOString()).run();
    return redirect303(`${orgPath(org.id, "people")}?saved=cancelled`);
  }
  const typed = field("email");
  const fail = (message: string, status = 400) => peoplePage(env, who, org, url, typed, message, status);
  const email = parseEmail(typed);
  if (!email) return fail("Enter an email address.");
  if (!env.MAILER || !env.NOTIFY_FROM) return fail("Emails aren’t set up on this site.", 503);
  if (await env.DB.prepare(`SELECT 1 FROM bot_admins a WHERE a.bot_id = ?1 AND ${HAS_EMAIL("a.user_id", "?2")}`).bind(org.id, email).first()) return fail("They’re already in.", 409);
  const token = randomToken();
  const hash = await sha256hex(token);
  const at = now.toISOString();
  const ago = (days: number) => new Date(now.getTime() - days * 86400_000).toISOString();
  const [, made] = await env.DB.batch([
    // A new invite to the same address replaces the one before. Ended ones are kept for the daily limit.
    env.DB.prepare("UPDATE bot_invites SET expires_at = ?3, email = NULL WHERE bot_id = ?1 AND email = ?2").bind(org.id, email, at),
    env.DB.prepare(
      `INSERT INTO bot_invites (hash, bot_id, created_by, created_at, expires_at, email) SELECT ?3, ?1, ?4, ?2, ?5, ?6
        WHERE (${PEOPLE_SQL}) + (SELECT count(*) FROM bot_invites WHERE bot_id = ?1 AND ${PENDING}) < ${PEOPLE_MAX}
          AND (SELECT count(*) FROM bot_invites WHERE bot_id = ?1 AND created_at > ?7) < ${INVITES_A_DAY}`,
    ).bind(org.id, at, hash, who.user.id, ago(-INVITE_DAYS), email, ago(1)),
  ]);
  if (!made.meta.changes) return fail(`An organization can have ${PEOPLE_MAX} people, counting invites, and send ${INVITES_A_DAY} invites a day.`, 409);
  try {
    await env.MAILER.send({
      from: { name: env.SITE_NAME, email: env.NOTIFY_FROM },
      to: email,
      ...(env.CONTACT_FROM ? { replyTo: env.CONTACT_FROM } : {}),
      ...inviteMail(env, who.user, org, email, `${authOrigin(env, url)}${PATH}/${JOIN}?token=${token}`),
    });
  } catch (e) {
    console.error("bot invite: not sent", (e as { code?: string }).code ?? (e as Error).message);
    await env.DB.prepare("UPDATE bot_invites SET expires_at = ?2, email = NULL WHERE hash = ?1").bind(hash, at).run();
    return fail("The email couldn’t be sent. Check the address.", 502);
  }
  return redirect303(`${orgPath(org.id, "people")}?saved=invited`);
}

export async function handleBots(req: Request, env: Env, url: URL): Promise<Response> {
  const isGet = req.method === "GET" || req.method === "HEAD";
  const who = await requireUser(env, req);
  if (isAuthFailure(who)) return isGet ? redirect303(`/account?next=${encodeURIComponent(url.pathname + url.search)}`) : authJson(who);
  const [, orgId, orgPage] = ORG_PAGE.exec(url.pathname) ?? [];
  const [, at] = PAGE.exec(url.pathname) ?? [];
  const maintainer = who.user.role === "maintainer";
  const refused = () => (isGet ? redirect303("/account") : authJson({ code: "role", status: 403 }));
  if (isGet && at === JOIN && !who.user.suspended) return joinPage(env, who, url.searchParams.get("token") ?? "");
  if (isGet) {
    if (!who.user.managesBots) return refused();
    if (orgId) {
      const org = (await owners(env, who.user)).find((o) => o.id === orgId);
      if (!org) return refused();
      if (orgPage === "/bots") return orgBotsPage(env, who, org, url);
      if (orgPage === "/people") return peoplePage(env, who, org, url);
      if (orgPage) return newPage(env, who, org);
      return org.login ? redirect303(org.id === who.user.id ? "/account" : orgPath(org.id, "bots")) : orgProfilePage(env, who, org, url);
    }
    if (!at || at === NEW) {
      if (maintainer) return at ? redirect303(PATH) : allPage(env, who, url);
      const mine = await owners(env, who.user);
      return redirect303(orgPath((mine.find((o) => o.id === who.user.id) ?? mine[0]).id, "bots"));
    }
    if (!(await managesBot(env, who.user, `bot-${at}`))) return noBot(env);
    return editPage(env, who, `bot-${at}`, url);
  }
  if (req.method !== "POST" || at || orgId) return err(405, "method_not_allowed", "Use the bot account forms.", { allow: at || orgId ? "GET, HEAD" : "GET, HEAD, POST" });
  const form = await req.formData().catch(() => null);
  const field = (k: string) => String(form?.get(k) ?? "").trim();
  const action = field("action");
  if (action === "join" && !who.user.suspended) return join(env, who, field("token"));
  if (!who.user.managesBots) return refused();
  if (["invite", "uninvite", "remove", "org-profile"].includes(action)) return orgAction(env, who, url, action, form!, field);
  if (action === "create") {
    const typed: Typed = { name: field("name"), handle: field("handle").toLowerCase(), bio: field("bio"), website: field("website"), owner: field("owner") };
    const owner = typed.owner ? (await owners(env, who.user)).find((o) => o.id === typed.owner) : null;
    if (owner === undefined || (!owner && !maintainer)) return err(400, "bad_owner", "That account can’t own bots.");
    const fail = (message: string, status = 400) => (owner ? newPage(env, who, owner, typed, message, status) : err(status, "bad_bot", message));
    const p = await sentProfile(typed, form!);
    const problem = handleProblem(typed.handle) ?? (typeof p === "string" ? p : null);
    if (problem || typeof p === "string") return fail(problem!);
    const id = `bot-${typed.handle}`;
    // The owner's limit is checked in the same statement as the insert. The owner may run bots, so its
    // bots need no approval of their own.
    const row = await env.DB.prepare(
      `INSERT INTO users (id, custom_name, bot_bio, created_at, bot_owner, website, bot_avatar, photo_at, bot_approved_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, CASE WHEN ?7 IS NOT NULL THEN ?4 END, CASE WHEN ?5 IS NOT NULL THEN ?4 END
        WHERE ?5 IS NULL OR (SELECT count(*) FROM users WHERE bot_owner = ?5 AND bot_retired_at IS NULL AND deleted_at IS NULL) < (SELECT bot_limit FROM users WHERE id = ?5)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
    ).bind(id, cleanName(typed.name), typed.bio, new Date().toISOString(), owner?.id ?? null, p.website, p.picture).first();
    if (row) return redirect303(`${pageOf(id)}?saved=created`);
    const taken = await env.DB.prepare("SELECT 1 FROM users WHERE id = ?1").bind(id).first();
    return taken ? fail("That handle is already in use.", 409) : fail(`${owner?.name ?? "This account"} already has ${owner?.limit === 1 ? "1 bot" : `${owner?.limit} bots`}.`, 409);
  }
  const bot = await env.DB.prepare("SELECT id, custom_name, bot_owner, bot_approved_at, bot_retired_at FROM users WHERE id = ?1 AND bot_bio IS NOT NULL AND deleted_at IS NULL")
    .bind(field("id")).first<Pick<Bot, "id" | "custom_name" | "bot_owner" | "bot_approved_at" | "bot_retired_at">>();
  if (!bot || !(await managesBot(env, who.user, bot.id))) return err(404, "no_bot", "No such bot account.");
  const saved = (what: string) => redirect303(`${pageOf(bot.id)}?saved=${what}`);
  if (action === "edit") return saveProfile(env, who, bot, url, form!, field);
  if (action === "delete") {
    if (field("confirm") !== "yes") return editPage(env, who, bot.id, url, undefined, "Tick the box to confirm.", 422);
    // What it had goes with it, so nothing is left for a later bot with the same handle.
    const [gone] = await env.DB.batch([
      env.DB.prepare(`DELETE FROM users WHERE id = ?1 AND ${UNUSED("users")} RETURNING id`).bind(bot.id),
      ...[["api_tokens", "user_id"], ["bot_workflows", "bot_id"], ["bot_grants", "bot_id"], ["agent_connect", "bot_id"], ["scans", "bot_id"], ["scan_bots", "bot_id"], ["review_requests", "bot_id"]].map(([table, col]) =>
        env.DB.prepare(`DELETE FROM ${table} WHERE ${col} = ?1 AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?1)`).bind(bot.id)),
    ]);
    return gone.results.length
      ? redirect303(`${bot.bot_owner ? orgPath(bot.bot_owner, "bots") : PATH}?saved=deleted`)
      : editPage(env, who, bot.id, url, undefined, "It has already posted, so it can only be retired.", 409);
  }
  if (action === "ignore") {
    await ignoreRequests(env, bot.id, field("paper"));
    return saved("ignored");
  }
  const unbind = env.DB.prepare("DELETE FROM bot_workflows WHERE bot_id = ?1").bind(bot.id);
  if (action === "retire") {
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET bot_retired_at = ?2 WHERE id = ?1 AND bot_retired_at IS NULL").bind(bot.id, new Date().toISOString()),
      unbind, revokeBotKeys(env, bot.id), ...revokeBotGrants(env, bot.id), dropBotConnects(env, bot.id),
    ]);
    return saved("retired");
  }
  if (action === "unretire") {
    // It counts towards its organization's limit again.
    const back = await env.DB.prepare(
      `UPDATE users SET bot_retired_at = NULL WHERE id = ?1 AND bot_retired_at IS NOT NULL AND (bot_owner IS NULL
          OR (SELECT count(*) FROM users b WHERE b.bot_owner = users.bot_owner AND b.bot_retired_at IS NULL AND b.deleted_at IS NULL) < (SELECT o.bot_limit FROM users o WHERE o.id = users.bot_owner)) RETURNING id`,
    ).bind(bot.id).first();
    return back || !bot.bot_retired_at ? saved("unretired") : editPage(env, who, bot.id, url, undefined, "The organization already has as many bots as it can.", 409);
  }
  if (!["issue", "revoke", "approve", "unapprove", "bind", "unbind", "disconnect"].includes(action)) return err(400, "bad_action", "Unknown bot action.");
  if (!maintainer && action !== "issue" && action !== "revoke") return refused();
  if (bot.bot_retired_at) return err(409, "retired", "Bring the bot back first.");
  if (action === "revoke") {
    await revokeOwnKeys(env, bot.id, field("key") || null);
    return saved("revoked");
  }
  if (action === "disconnect") {
    await env.DB.batch(revokeBotGrants(env, bot.id));
    return saved("disconnected");
  }
  if (action === "approve") {
    await env.DB.prepare("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1 AND bot_approved_at IS NULL").bind(bot.id, new Date().toISOString()).run();
    return saved("approved");
  }
  // Removing approval ends every key and the connected server; removing the workflow ends the keys
  // the workflow got, not the bot's own or the server's.
  if (action === "unapprove") {
    await env.DB.batch([env.DB.prepare("UPDATE users SET bot_approved_at = NULL WHERE id = ?1").bind(bot.id), unbind, revokeBotKeys(env, bot.id), ...revokeBotGrants(env, bot.id)]);
    return saved("unapproved");
  }
  if (action === "unbind") {
    await env.DB.batch([unbind, revokeBotKeys(env, bot.id, { only: "workflow" })]);
    return saved("unbound");
  }
  if (action === "bind") {
    if (!bot.bot_approved_at) return err(409, "not_approved", "Approve the bot first.");
    const repository = field("repository").toLowerCase().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
    const workflow = field("workflow").replace(/^\//, "");
    const ref = field("ref") || null;
    if (!REPO.test(repository)) return err(400, "bad_repository", "Repository is owner/name.");
    if (!WORKFLOW.test(workflow)) return err(400, "bad_workflow", "Workflow is a file in .github/workflows/, e.g. .github/workflows/bot.yml.");
    if (ref && !REF.test(ref)) return err(400, "bad_ref", "Ref is empty or like refs/heads/main.");
    const row = await env.DB.prepare(
      `INSERT INTO bot_workflows (bot_id, repository, workflow, ref, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT DO NOTHING RETURNING bot_id`,
    ).bind(bot.id, repository, workflow, ref, new Date().toISOString(), who.user.id).first();
    if (!row) return err(409, "workflow_taken", "This bot already has a workflow, or that workflow is bound to another bot.");
    return saved("bound");
  }
  if (!maintainer && !bot.bot_approved_at) return err(403, "not_approved", "A maintainer turned off this bot's access.");
  const page = req.headers.get("accept")?.includes("text/html");
  const fail = (status: number, message: string) => (page ? editPage(env, who, bot.id, url, undefined, message, status) : err(status, "bad_key", message));
  const name = field("name").replace(/\s+/g, " ");
  if (!name || [...name].length > KEY_NAME_MAX) return fail(400, `Name the key, in up to ${KEY_NAME_MAX} characters.`);
  const token = await createBotKey(env, bot.id, name);
  if (!token) return fail(409, `A bot can have ${BOT_KEYS_MAX} keys. Revoke one first.`);
  if (page) return editPage(env, who, bot.id, url, undefined, undefined, 200, { name, token });
  return json({
    user: bot.custom_name, name, access_token: token, token_type: "Bearer", scope: "comments", expires_at: null,
    note: "Save this key on the machine running the publisher. It is shown once, and works until it is revoked.",
  });
}

/** The website (null: none) and picture of a bot's form, or what is wrong with its name, bio or those. */
async function sentProfile(typed: Typed, form: FormData): Promise<{ website: string | null; picture: Uint8Array | null } | string> {
  const problem = nameProblem(typed.name) ?? ([...typed.bio].length > BIO_MAX ? `Keep the bio within ${BIO_MAX.toLocaleString("en-US")} characters.` : null);
  if (problem) return problem;
  const website = cleanWebsite(typed.website);
  if (website === undefined) return "That website address doesn’t work.";
  const picture = await sentPicture(form);
  return typeof picture === "string" ? picture : { website, picture };
}

/** Save a bot's name, bio, website and picture. */
async function saveProfile(env: Env, who: Actor, bot: Pick<Bot, "id">, url: URL, form: FormData, field: (k: string) => string): Promise<Response> {
  const typed: Typed = { name: field("name"), handle: "", bio: field("bio"), website: field("website"), owner: "" };
  const p = await sentProfile(typed, form);
  if (typeof p === "string") return editPage(env, who, bot.id, url, typed, p, 400);
  await env.DB.prepare(
    `UPDATE users SET custom_name = ?1, bot_bio = ?2, website = ?6, bot_avatar = COALESCE(?4, bot_avatar), photo_at = CASE WHEN ?4 IS NULL THEN photo_at ELSE ?5 END
      WHERE id = ?3`,
  ).bind(cleanName(typed.name), typed.bio, bot.id, p.picture, new Date().toISOString(), p.website).run();
  return redirect303(`${pageOf(bot.id)}?saved=saved`);
}

// ---------------------------------------------------------------------------------------------
// POST /api/bots/token: a key for the bot bound to the calling GitHub Actions workflow

const NOT_BOUND = "No approved bot is bound to this workflow (repository, workflow file and ref). Ask a maintainer.";

export async function botToken(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return err(405, "method_not_allowed", "Use POST.", { allow: "POST" });
  const origin = siteOrigin(env, url);
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return err(401, "no_token", `Send the workflow's GitHub OIDC token, with audience ${origin}: "Authorization: Bearer <token>".`);
  let c;
  try {
    c = await verifyGithubOidc(m[1], origin);
  } catch (e) {
    console.error("bot token: JWKS", e);
    return err(503, "github_unavailable", "Couldn't get GitHub's signing keys. Try again in a minute.");
  }
  if ("error" in c) return err(401, "invalid_token", `That isn't a valid GitHub Actions OIDC token for this site (${c.error}).`);
  const w = parseWorkflowRef(c.job_workflow_ref);
  const repo = c.repository.toLowerCase();
  const repoId = c.repository_id != null ? String(c.repository_id) : "";
  if (!w || w.repository.toLowerCase() !== repo || !repoId) return err(403, "not_bound", NOT_BOUND);
  const b = await env.DB.prepare(
    `SELECT w.bot_id, w.ref, w.repository_id, u.custom_name FROM bot_workflows w JOIN users u ON u.id = w.bot_id
      WHERE w.repository = ?1 AND w.workflow = ?2 AND u.bot_approved_at IS NOT NULL AND u.bot_retired_at IS NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL`,
  ).bind(repo, w.workflow).first<{ bot_id: string; ref: string | null; repository_id: string | null; custom_name: string }>();
  if (!b || (b.ref && b.ref !== w.ref)) return err(403, "not_bound", NOT_BOUND);
  // The repository's id is pinned at the first token, so a repository deleted and re-created under
  // the same name by someone else gets nothing.
  if (b.repository_id && b.repository_id !== repoId) return err(403, "not_bound", NOT_BOUND);
  if (!b.repository_id) await env.DB.prepare("UPDATE bot_workflows SET repository_id = ?2 WHERE bot_id = ?1 AND repository_id IS NULL").bind(b.bot_id, repoId).run();
  const key = await mintWorkflowKey(env, b.bot_id);
  return json({
    user: b.custom_name, profile_url: `${origin}/u/${b.bot_id}`, access_token: key.token, token_type: "Bearer", scope: "comments",
    expires_at: key.expires, expires_in: WORKFLOW_KEY_MINUTES * 60,
  });
}
