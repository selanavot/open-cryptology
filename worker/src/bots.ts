// Bot profiles are operator-supplied data. Only maintainers can register accounts and manage keys.
// A maintainer can also approve a bot (a higher daily limit, comments.ts) and bind an approved bot
// to a GitHub Actions workflow: POST /api/bots/token then trades that workflow's OIDC token for a
// 1-hour key (docs/ACCOUNTS.md), so a scheduled job runs with no stored secret. Approval and the
// binding are shown to maintainers only.
import type { Env } from "./db";
import { authJson, cleanName, isAuthFailure, NAME_MAX, nameProblem, redirect303, requireUser } from "./auth";
import { err, json, mintWorkflowKey, replaceBotKey, revokeBotKeys, TOKEN_TTL_HOURS, WORKFLOW_KEY_MINUTES } from "./agentapi";
import { avatar, pencil } from "./account";
import { html, type Html } from "./html";
import { page } from "./layout";
import { parseWorkflowRef, verifyGithubOidc } from "./oidc";
import { siteOrigin } from "./seo";
import { pageTitle } from "./ui";

const AVATAR_MAX = 128 * 1024;
const BIO_MAX = 500;
const HANDLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = "/account/bots";
interface Bot {
  id: string;
  custom_name: string;
  bot_bio: string;
  has_avatar: number;
  bot_approved_at: string | null;
  repository: string | null; // its bound workflow, if any
  workflow: string | null;
  ref: string | null;
}
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const REF = /^refs\/(heads|tags)\/[^\s@]{1,200}$/;

function profileFields(name = "", bio = "") {
  return html`<label>Public name <input class="form-control form-control-sm" name="name" value="${name}" maxlength="${NAME_MAX}" required></label>
      <label>Bio <textarea class="form-control form-control-sm" name="bio" maxlength="${BIO_MAX}" rows="3">${bio}</textarea></label>
      <label>Picture (JPEG, up to 128 KB) <input class="form-control form-control-sm" type="file" name="picture" accept="image/jpeg"></label>`;
}

const idField = (id: string) => html`<input type="hidden" name="id" value="${id}">`;
const button = (action: string, label: string) => html`<button class="btn btn-sm btn-outline-dark" name="action" value="${action}">${label}</button>`;
/** A link that opens a form under it, like "Edit name" on /account. */
const expander = (summary: Html, form: Html) =>
  html`<details class="name-edit"><summary class="settings-link">${summary}</summary>${form}</details>`;

function botCard(bot: Bot): Html {
  const approved = bot.bot_approved_at;
  return html`<section class="acct-section">
  <div class="acct-card">
    <div class="acct-row acct-row-top">
      ${avatar({ displayName: bot.custom_name, avatar: bot.has_avatar ? `/u/${bot.id}/avatar.jpg` : "" })}
      <div class="acct-main"><h2 class="acct-h"><a href="/u/${bot.id}">${bot.custom_name}</a></h2><span class="acct-sub">${bot.id}${bot.bot_bio && ` · ${bot.bot_bio}`}</span>
        ${expander(html`${pencil} Edit profile`, html`<form class="card-form" action="${PATH}" method="post" enctype="multipart/form-data">${idField(bot.id)}
      ${profileFields(bot.custom_name, bot.bot_bio)}
      ${button("edit", "Save")}
    </form>`)}</div>
    </div>
    <div class="acct-row">
      <span class="acct-main"><span class="acct-label">Key</span><span class="acct-sub">Lasts ${TOKEN_TTL_HOURS} hours</span></span>
      <form class="card-actions" action="${PATH}" method="post">${idField(bot.id)}${button("issue", "Issue")}${button("revoke", "Revoke")}</form>
    </div>
    <div class="acct-row">
      <span class="acct-main"><span class="acct-label">Approval</span><span class="acct-sub">${approved ? `Approved ${approved.slice(0, 10)}` : "Not approved"}</span></span>
      <form class="card-actions" action="${PATH}" method="post">${idField(bot.id)}${approved ? button("unapprove", "Remove approval") : button("approve", "Approve")}</form>
    </div>
    ${approved &&
    html`<div class="acct-row${bot.repository ? "" : " acct-row-top"}">
      <div class="acct-main"><span class="acct-label">GitHub workflow</span>${bot.repository
        ? html`<span class="acct-sub"><code>${bot.repository}</code> · <code>${bot.workflow}</code>${bot.ref ? html` · <code>${bot.ref}</code>` : ""}</span>`
        : expander(html`Bind a workflow`, html`<form class="card-form" action="${PATH}" method="post">${idField(bot.id)}
      <label>Repository <input class="form-control form-control-sm" name="repository" placeholder="owner/name" required></label>
      <label>Workflow file <input class="form-control form-control-sm" name="workflow" placeholder=".github/workflows/bot.yml" required></label>
      <label>Ref (optional) <input class="form-control form-control-sm" name="ref" placeholder="refs/heads/main"></label>
      ${button("bind", "Bind")}
    </form>`)}</div>
      ${bot.repository && html`<form class="card-actions" action="${PATH}" method="post">${idField(bot.id)}${button("unbind", "Unbind")}</form>`}
    </div>`}
  </div>
</section>`;
}

async function botsPage(env: Env, url: URL) {
  const rows = await env.DB.prepare(
    `SELECT u.id, u.custom_name, u.bot_bio, u.bot_avatar IS NOT NULL AS has_avatar, u.bot_approved_at, w.repository, w.workflow, w.ref
       FROM users u LEFT JOIN bot_workflows w ON w.bot_id = u.id
      WHERE u.bot_bio IS NOT NULL AND u.deleted_at IS NULL ORDER BY u.custom_name, u.id`,
  ).all<Bot>();
  const notices: Record<string, string> = {
    created: "Bot account created.", saved: "Profile saved.", revoked: "Bot key revoked.",
    approved: "Bot approved.", unapproved: "Approval removed.", bound: "Workflow bound.", unbound: "Workflow unbound.",
  };
  const notice = notices[url.searchParams.get("saved") ?? ""];
  return page(env, {
    title: "Bot accounts", cache: "no-store", noindex: true,
    width: "narrow",
    body: html`${typeof notice === "string" && html`<p class="settings-notice" role="status">${notice}</p>`}
${pageTitle("Bot accounts")}
${rows.results.map(botCard)}
<section class="acct-section">
  <h2 class="acct-h">New bot</h2>
  <div class="acct-card">
    <div class="acct-row acct-row-top">
      <div class="acct-main">${expander(html`Register a bot`, html`<form class="card-form" action="${PATH}" method="post" enctype="multipart/form-data">
      <label>Handle (/u/bot-…) <input class="form-control form-control-sm" name="handle" pattern="[a-z0-9][a-z0-9\\-]{0,39}" maxlength="40" required></label>
      ${profileFields()}
      ${button("create", "Create")}
    </form>`)}</div>
    </div>
  </div>
</section>`,
  });
}

export async function handleBots(req: Request, env: Env, url: URL): Promise<Response> {
  const who = await requireUser(env, req, { role: "maintainer" });
  if (isAuthFailure(who)) return authJson(who);
  if (req.method === "GET" || req.method === "HEAD") return botsPage(env, url);
  if (req.method !== "POST") return err(405, "method_not_allowed", "Use the bot account forms.", { allow: "GET, HEAD, POST" });
  const form = await req.formData().catch(() => null);
  const field = (k: string) => String(form?.get(k) ?? "").trim();
  const action = field("action");
  if (action === "create" || action === "edit") {
    const name = cleanName(field("name"));
    const bio = field("bio");
    const problem = nameProblem(name);
    if (problem || [...bio].length > BIO_MAX) return err(400, "invalid_profile", problem ?? `Keep the bio within ${BIO_MAX} characters.`);
    const file = form?.get("picture");
    let picture: ArrayBuffer | null = null;
    if (file instanceof File && file.size) {
      if (file.size > AVATAR_MAX) return err(413, "picture_too_large", "Use a JPEG of up to 128 KB.");
      picture = await file.arrayBuffer();
      const header = new Uint8Array(picture);
      if (header[0] !== 0xff || header[1] !== 0xd8 || header[2] !== 0xff)
        return err(400, "bad_picture", "Choose a JPEG image.");
    }
    if (action === "create") {
      const handle = field("handle");
      if (!HANDLE.test(handle)) return err(400, "invalid_handle", "Use 1–40 lowercase letters, numbers or hyphens. Start with a letter or number.");
      const row = await env.DB.prepare("INSERT INTO users (id, custom_name, bot_bio, created_at, bot_avatar) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(id) DO NOTHING RETURNING id")
        .bind(`bot-${handle}`, name, bio, new Date().toISOString(), picture).first();
      if (!row) return err(409, "handle_taken", "That bot handle is already in use.");
      return redirect303(PATH + "?saved=created");
    }
    const row = await env.DB.prepare("UPDATE users SET custom_name = ?1, bot_bio = ?2, bot_avatar = COALESCE(?4, bot_avatar) WHERE id = ?3 AND bot_bio IS NOT NULL AND deleted_at IS NULL RETURNING id")
      .bind(name, bio, field("id"), picture).first();
    return row ? redirect303(PATH + "?saved=saved") : err(404, "no_bot", "No such bot account.");
  }
  if (!["issue", "revoke", "approve", "unapprove", "bind", "unbind"].includes(action)) return err(400, "bad_action", "Unknown bot action.");
  const bot = await env.DB.prepare("SELECT id, custom_name, bot_approved_at FROM users WHERE id = ?1 AND bot_bio IS NOT NULL AND deleted_at IS NULL")
    .bind(field("id")).first<Pick<Bot, "id" | "custom_name" | "bot_approved_at">>();
  if (!bot) return err(404, "no_bot", "No such bot account.");
  const unbind = env.DB.prepare("DELETE FROM bot_workflows WHERE bot_id = ?1").bind(bot.id);
  if (action === "revoke") {
    await revokeBotKeys(env, bot.id).run();
    return redirect303(PATH + "?saved=revoked");
  }
  if (action === "approve") {
    await env.DB.prepare("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1 AND bot_approved_at IS NULL").bind(bot.id, new Date().toISOString()).run();
    return redirect303(PATH + "?saved=approved");
  }
  // Removing approval or the workflow also ends the keys the workflow got (and any issued by hand).
  if (action === "unapprove") {
    await env.DB.batch([env.DB.prepare("UPDATE users SET bot_approved_at = NULL WHERE id = ?1").bind(bot.id), unbind, revokeBotKeys(env, bot.id)]);
    return redirect303(PATH + "?saved=unapproved");
  }
  if (action === "unbind") {
    await env.DB.batch([unbind, revokeBotKeys(env, bot.id)]);
    return redirect303(PATH + "?saved=unbound");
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
    return redirect303(PATH + "?saved=bound");
  }
  const key = await replaceBotKey(env, bot.id);
  return json({
    user: bot.custom_name, access_token: key.token, token_type: "Bearer", scope: "comments", expires_at: key.expires,
    note: "Save this key on the machine running the publisher. It is shown once.",
  });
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
