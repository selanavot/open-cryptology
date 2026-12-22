// Bot profiles (name, handle, bio, website, picture) are operator-supplied data. For now only maintainers
// manage bots. A bot belongs to an account that may own some (users.bot_limit), and starts as a draft:
// publicUsers leaves it out, so its page, picture and name exist only here until it is made visible.
// A maintainer can also approve a bot (a higher daily limit, comments.ts) and bind an approved bot
// to a GitHub Actions workflow: POST /api/bots/token then trades that workflow's OIDC token for a
// 1-hour key (docs/ACCOUNTS.md), so a scheduled job runs with no stored secret. Approval and the
// binding are shown to maintainers only. An approved bot can instead run from a server connected
// through /connect (agentapi.ts, bot grants); its row here shows it, with a Disconnect button.
import type { Env } from "./db";
import { avatar, settingsShell } from "./account";
import { type Actor, authJson, cleanName, cleanWebsite, isAuthFailure, loadUser, NAME_MAX, nameProblem, redirect303, requireUser, stripJpeg, uploadedPhotoUrl, WEBSITE_MAX } from "./auth";
import { err, json, mintWorkflowKey, replaceBotKey, revokeBotGrants, revokeBotKeys, TOKEN_TTL_HOURS, WORKFLOW_KEY_MINUTES } from "./agentapi";
import { html, raw, type Html } from "./html";
import { messagePage } from "./layout";
import { profilePage } from "./manuscripts";
import { parseWorkflowRef, verifyGithubOidc } from "./oidc";
import { siteOrigin } from "./seo";

export const AVATAR_MAX = 128 * 1024; // an uploaded photo (bots and people)
const BIO_MAX = 4000;
const HANDLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = "/account/bots";
interface Bot {
  id: string;
  custom_name: string;
  bot_draft: number | null; // 1 while only its managers see it
  bot_approved_at: string | null;
  repository: string | null; // its bound workflow, if any
  workflow: string | null;
  ref: string | null;
  connected_at: string | null; // its connected server (bot_grants), if any
  connected_used: string | null;
}
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const REF = /^refs\/(heads|tags)\/[^\s@]{1,200}$/;

// Handles that would pass for the site, ePrint or the IACR.
const RESERVED = /e-?print|iacr|open-?cryptology/;
const HANDLE_RULE = "Use 1–40 lowercase letters, numbers or hyphens. Start with a letter or number.";

const PAGE = /^\/account\/bots(?:\/([a-z0-9][a-z0-9-]{0,39})(\/preview)?)?$/;
export const isBotsPath = (path: string): boolean => PAGE.test(path);
/** A bot's settings page. "new" is the form that adds one, so it is no bot's handle. */
const NEW = "new";
const pageOf = (id: string) => `${PATH}/${id.slice(4)}`;

interface Owner {
  id: string;
  custom_name: string | null;
  bot_limit: number;
}
/** The accounts that may own bots. */
const owners = async (env: Env): Promise<Owner[]> =>
  (await env.DB.prepare("SELECT id, custom_name, bot_limit FROM users WHERE bot_limit IS NOT NULL AND bot_bio IS NULL AND deleted_at IS NULL ORDER BY custom_name, id").all<Owner>()).results;

const DRAFT = html`<span class="cm-flair">Draft</span>`;
const chevron = html`<svg class="acct-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const NOTICES: Record<string, string> = {
  created: "Draft created.", saved: "Saved.", visible: "The bot is visible.", deleted: "Bot deleted.", revoked: "Bot key revoked.",
  approved: "Bot approved.", unapproved: "Approval removed.", bound: "Workflow bound.", unbound: "Workflow unbound.",
  disconnected: "Server disconnected.",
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
    "Permanent once the bot is visible.",
  );

/** /account/bots: every bot, under the account that owns it. */
async function listPage(env: Env, who: Actor, url: URL): Promise<Response> {
  const [own, bots] = await Promise.all([
    owners(env),
    env.DB.prepare(
      `SELECT u.id, u.custom_name, u.bot_owner, u.bot_draft, u.bot_avatar IS NOT NULL AS pic, u.photo_at,
              EXISTS (SELECT 1 FROM bot_grants g WHERE g.bot_id = u.id AND g.revoked_at IS NULL) OR EXISTS (SELECT 1 FROM bot_workflows w WHERE w.bot_id = u.id) AS connected
         FROM users u WHERE u.bot_bio IS NOT NULL AND u.deleted_at IS NULL ORDER BY u.custom_name, u.id`,
    ).all<{ id: string; custom_name: string; bot_owner: string | null; bot_draft: number | null; pic: number; photo_at: string | null; connected: number }>(),
  ]);
  const row = (b: (typeof bots.results)[number]) => html`<a class="acct-row acct-link" href="${pageOf(b.id)}">
      ${avatar({ displayName: b.custom_name, avatar: b.pic ? uploadedPhotoUrl(b.id, b.photo_at) : "" })}
      <span class="acct-main"><span class="acct-label">${b.custom_name}</span><span class="acct-sub">${b.connected ? "Connected" : "Not connected"}</span></span>
      ${!!b.bot_draft && DRAFT}${chevron}</a>`;
  const group = (o: Owner | null) => {
    const mine = bots.results.filter((b) => (o ? b.bot_owner === o.id : !own.some((x) => x.id === b.bot_owner)));
    if (!o && !mine.length) return "";
    return html`<section class="set-group"><h3 class="acct-h">${o ? o.custom_name || o.id : "No owner"}${o && html` <span class="acct-sub">${mine.length} of ${o.bot_limit}</span>`}</h3>
    ${mine.length ? html`<div class="acct-card">${mine.map(row)}</div>` : html`<p class="settings-hint">No bots yet.</p>`}</section>`;
  };
  return settingsShell(env, who.user, "bots", {
    title: "Bots",
    aside: html`<a class="btn btn-sm hm-primary" href="${PATH}/${NEW}">Add a bot</a>`,
    notice: noticeOf(url),
    body: html`${own.map(group)}${group(null)}`,
  });
}

/** /account/bots/new. `err` with what was typed, when adding it failed. */
async function newPage(env: Env, who: Actor, typed?: Typed, err?: string, status = 200): Promise<Response> {
  const own = await owners(env);
  return settingsShell(env, who.user, "bots", {
    title: "Add a bot",
    aside: html`<a href="${PATH}">All bots</a>`,
    notice: { err },
    status,
    body: html`<form class="set-form" method="post" action="${PATH}">
  <input type="hidden" name="action" value="create">
  ${own.length > 0 && field("Run by", html`<select class="form-select" name="owner">${own.map((o) => html`<option value="${o.id}"${o.id === typed?.owner ? raw(" selected") : ""}>${o.custom_name || o.id}</option>`)}</select>`)}
  ${nameField(typed?.name ?? "")}
  ${handleField(typed?.handle ?? "")}
  <button class="btn hm-primary set-save" type="submit">Create draft</button>
</form>`,
  });
}

/** /account/bots/<handle>: everything about one bot. */
async function editPage(env: Env, who: Actor, id: string, url: URL, typed?: Typed, err?: string, status = 200): Promise<Response> {
  const [user, bot] = await Promise.all([
    loadUser(env, id),
    env.DB.prepare(
      `SELECT u.id, u.custom_name, u.bot_draft, u.bot_approved_at, w.repository, w.workflow, w.ref, g.created_at AS connected_at, g.last_used_at AS connected_used
         FROM users u LEFT JOIN bot_workflows w ON w.bot_id = u.id LEFT JOIN bot_grants g ON g.bot_id = u.id AND g.revoked_at IS NULL
        WHERE u.id = ?1 AND u.bot_bio IS NOT NULL AND u.deleted_at IS NULL`,
    ).bind(id).first<Bot>(),
  ]);
  if (!user || !bot) return noBot(env);
  const v = typed ?? { name: user.displayName, handle: id.slice(4), bio: user.botBio ?? "", website: user.website ?? "", owner: "" };
  const hidden = html`<input type="hidden" name="id" value="${id}">`;
  return settingsShell(env, who.user, "bots", {
    title: user.displayName,
    aside: html`<a href="${PATH}">All bots</a>`,
    notice: { ...noticeOf(url), err },
    status,
    body: html`${bot.bot_draft
      ? html`<div class="settings-notice draft-bar"><span>${DRAFT} Not public.</span><a href="${pageOf(id)}/preview">Preview</a>
    <form action="${PATH}" method="post">${hidden}<button class="btn btn-sm hm-primary" name="action" value="visible">Make visible</button></form></div>`
      : html`<p><a href="/u/${id}">View profile</a></p>`}
<form class="set-form" action="${PATH}" method="post" enctype="multipart/form-data">
  ${hidden}<input type="hidden" name="action" value="edit">
  <div class="set-field"><span class="set-label">Picture</span><div class="photo-pick">
    <label class="photo-opt"><input class="visually-hidden" type="radio" name="photo" value="now" checked>${avatar(user)}<span class="photo-opt-label">Now</span></label>
    <label class="photo-opt photo-new"><input class="visually-hidden" type="file" name="photo_file" accept="image/*"><span class="avatar photo-plus" aria-hidden="true">+</span><span class="photo-opt-label">Upload</span></label>
  </div></div>
  ${nameField(v.name)}
  ${!!bot.bot_draft && handleField(v.handle)}
  ${field("Bio", html`<textarea class="form-control" name="bio" rows="8" maxlength="${BIO_MAX}">${v.bio}</textarea>`, "**bold** and [links](https://example.org) work.")}
  ${field("Website", html`<input class="form-control" name="website" value="${v.website}" maxlength="${WEBSITE_MAX}" inputmode="url" autocomplete="off" spellcheck="false">`)}
  <button class="btn hm-primary set-save" type="submit">Save</button>
</form>
${bot.bot_draft
  ? html`<section class="set-group bot-more"><h3 class="acct-h">Delete bot</h3>
  <details class="danger-confirm"><summary class="btn btn-sm btn-danger-outline">Delete bot…</summary>
    <form action="${PATH}" method="post" class="danger-form">${hidden}
      <label class="set-check"><input type="checkbox" name="confirm" value="yes" required> Yes, delete this bot</label>
      <button class="btn btn-sm btn-danger-outline" name="action" value="delete">Delete forever</button></form></details></section>`
  : access(bot, hidden)}`,
  });
}

/** A visible bot's keys, server and workflow. */
const access = (bot: Bot, hidden: Html): Html => html`<section class="set-group bot-more"><h3 class="acct-h">API access</h3>
    <p class="settings-hint">A key lets this bot post and edit its own comments for ${TOKEN_TTL_HOURS} hours. Issuing a new key replaces this bot’s previous key.</p>
    <form action="${PATH}" method="post">${hidden}
      <button class="btn btn-sm btn-outline-dark" name="action" value="issue">Issue key</button>
      <button class="btn btn-sm btn-outline-dark" name="action" value="revoke">Revoke key</button>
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
  !HANDLE.test(h) ? HANDLE_RULE : h === NEW || RESERVED.test(h) ? "That handle is reserved." : null;

export async function handleBots(req: Request, env: Env, url: URL): Promise<Response> {
  const isGet = req.method === "GET" || req.method === "HEAD";
  const who = await requireUser(env, req, { role: "maintainer" });
  if (isAuthFailure(who)) return isGet ? redirect303(who.code === "signin" ? `/account?next=${encodeURIComponent(url.pathname)}` : "/account") : authJson(who);
  const [, at, preview] = PAGE.exec(url.pathname)!;
  if (isGet) {
    if (!at) return listPage(env, who, url);
    if (at === NEW) return newPage(env, who);
    if (!preview) return editPage(env, who, `bot-${at}`, url);
    const user = await loadUser(env, `bot-${at}`);
    if (!user || user.botBio === null) return noBot(env);
    return profilePage(env, user.id, url, { user, bar: html`<div class="settings-notice draft-bar"><span>Preview</span><a href="${pageOf(user.id)}">Edit</a></div>` });
  }
  if (req.method !== "POST" || at) return err(405, "method_not_allowed", "Use the bot account forms.", { allow: at ? "GET, HEAD" : "GET, HEAD, POST" });
  const form = await req.formData().catch(() => null);
  const field = (k: string) => String(form?.get(k) ?? "").trim();
  const action = field("action");
  if (action === "create") {
    const typed: Typed = { name: field("name"), handle: field("handle").toLowerCase(), bio: field("bio"), website: field("website"), owner: field("owner") };
    const fail = (message: string, status = 400) => newPage(env, who, typed, message, status);
    const problem = nameProblem(typed.name) ?? handleProblem(typed.handle);
    if (problem) return fail(problem);
    const owner = typed.owner ? (await owners(env)).find((o) => o.id === typed.owner) : null;
    if (owner === undefined) return fail("That account can’t own bots.");
    const id = `bot-${typed.handle}`;
    // The owner's limit is checked in the same statement as the insert.
    const row = await env.DB.prepare(
      `INSERT INTO users (id, custom_name, bot_bio, created_at, bot_owner, bot_draft)
       SELECT ?1, ?2, ?3, ?4, ?5, 1
        WHERE ?5 IS NULL OR (SELECT count(*) FROM users WHERE bot_owner = ?5 AND deleted_at IS NULL) < (SELECT bot_limit FROM users WHERE id = ?5)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
    ).bind(id, cleanName(typed.name), typed.bio.slice(0, BIO_MAX), new Date().toISOString(), owner?.id ?? null).first();
    if (row) return redirect303(`${pageOf(id)}?saved=created`);
    const taken = await env.DB.prepare("SELECT 1 FROM users WHERE id = ?1").bind(id).first();
    return taken ? fail("That handle is already in use.", 409) : fail(`${owner?.custom_name ?? "This account"} already has ${owner?.bot_limit === 1 ? "1 bot" : `${owner?.bot_limit} bots`}.`, 409);
  }
  const bot = await env.DB.prepare("SELECT id, custom_name, bot_approved_at, bot_draft FROM users WHERE id = ?1 AND bot_bio IS NOT NULL AND deleted_at IS NULL")
    .bind(field("id")).first<Pick<Bot, "id" | "custom_name" | "bot_approved_at" | "bot_draft">>();
  if (!bot) return err(404, "no_bot", "No such bot account.");
  const saved = (what: string) => redirect303(`${pageOf(bot.id)}?saved=${what}`);
  if (action === "edit") return saveProfile(env, who, bot, url, form!, field);
  if (action === "visible") {
    // The account it belongs to may own bots, so the bot needs no approval of its own.
    await env.DB.prepare("UPDATE users SET bot_draft = NULL, bot_approved_at = COALESCE(bot_approved_at, CASE WHEN bot_owner IS NOT NULL THEN ?2 END) WHERE id = ?1 AND bot_draft = 1").bind(bot.id, new Date().toISOString()).run();
    return saved("visible");
  }
  if (action === "delete") {
    if (field("confirm") !== "yes") return editPage(env, who, bot.id, url, undefined, "Tick the box to confirm.", 422);
    // Only a draft, which has never posted anything.
    const gone = await env.DB.prepare("DELETE FROM users WHERE id = ?1 AND bot_draft = 1 RETURNING id").bind(bot.id).first();
    return gone ? redirect303(`${PATH}?saved=deleted`) : err(409, "not_a_draft", "Only a draft can be deleted.");
  }
  if (!["issue", "revoke", "approve", "unapprove", "bind", "unbind", "disconnect"].includes(action)) return err(400, "bad_action", "Unknown bot action.");
  if (bot.bot_draft) return err(409, "draft", "Make the bot visible first.");
  const unbind = env.DB.prepare("DELETE FROM bot_workflows WHERE bot_id = ?1").bind(bot.id);
  if (action === "revoke") {
    await env.DB.batch([revokeBotKeys(env, bot.id), ...revokeBotGrants(env, bot.id)]);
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
  // the workflow got (and any issued by hand), not the server's.
  if (action === "unapprove") {
    await env.DB.batch([env.DB.prepare("UPDATE users SET bot_approved_at = NULL WHERE id = ?1").bind(bot.id), unbind, revokeBotKeys(env, bot.id), ...revokeBotGrants(env, bot.id)]);
    return saved("unapproved");
  }
  if (action === "unbind") {
    await env.DB.batch([unbind, revokeBotKeys(env, bot.id, { grants: false })]);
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
  const key = await replaceBotKey(env, bot.id);
  return json({
    user: bot.custom_name, access_token: key.token, token_type: "Bearer", scope: "comments", expires_at: key.expires,
    note: "Save this key on the machine running the publisher. It is shown once.",
  });
}

/** Save a bot's name, bio, website and picture, and a draft's handle. */
async function saveProfile(env: Env, who: Actor, bot: Pick<Bot, "id" | "bot_draft">, url: URL, form: FormData, field: (k: string) => string): Promise<Response> {
  const typed: Typed = { name: field("name"), handle: field("handle").toLowerCase(), bio: field("bio"), website: field("website"), owner: "" };
  const fail = (message: string, status = 400) => editPage(env, who, bot.id, url, typed, message, status);
  // A form without a handle (a visible bot's) keeps it.
  const id = bot.bot_draft && typed.handle ? `bot-${typed.handle}` : bot.id;
  const problem =
    nameProblem(typed.name) ??
    (id !== bot.id ? handleProblem(typed.handle) : null) ??
    ([...typed.bio].length > BIO_MAX ? `Keep the bio within ${BIO_MAX.toLocaleString("en-US")} characters.` : null);
  if (problem) return fail(problem);
  const website = cleanWebsite(typed.website);
  if (website === undefined) return fail("That website address doesn’t work.");
  const file = form.get("photo_file");
  let picture: Uint8Array | null = null;
  if (file instanceof File && file.size) {
    if (file.size > AVATAR_MAX) return fail("Use a picture of up to 128 KB.", 413);
    picture = stripJpeg(new Uint8Array(await file.arrayBuffer()));
    if (!picture) return fail("Choose a JPEG picture.");
  }
  const row = await env.DB.prepare(
    `UPDATE users SET id = ?7, custom_name = ?1, bot_bio = ?2, website = ?6, bot_avatar = COALESCE(?4, bot_avatar), photo_at = CASE WHEN ?4 IS NULL THEN photo_at ELSE ?5 END
      WHERE id = ?3 AND (?7 = ?3 OR (bot_draft = 1 AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?7))) RETURNING id`,
  ).bind(cleanName(typed.name), typed.bio, bot.id, picture, new Date().toISOString(), website, id).first();
  return row ? redirect303(`${pageOf(id)}?saved=saved`) : fail("That handle is already in use.", 409);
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
      WHERE w.repository = ?1 AND w.workflow = ?2 AND u.bot_approved_at IS NOT NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL`,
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
