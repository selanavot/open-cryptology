// Bot profiles (name, bio, website, picture) are operator-supplied data. Only maintainers can register accounts and manage keys.
// A maintainer can also approve a bot (a higher daily limit, comments.ts) and bind an approved bot
// to a GitHub Actions workflow: POST /api/bots/token then trades that workflow's OIDC token for a
// 1-hour key (docs/ACCOUNTS.md), so a scheduled job runs with no stored secret. Approval and the
// binding are shown to maintainers only. An approved bot can instead run from a server connected
// through /connect (agentapi.ts, bot grants); its row here shows it, with a Disconnect button.
import type { Env } from "./db";
import { authJson, cleanName, cleanWebsite, isAuthFailure, NAME_MAX, nameProblem, redirect303, requireUser, WEBSITE_MAX } from "./auth";
import { err, json, mintWorkflowKey, replaceBotKey, revokeBotGrants, revokeBotKeys, TOKEN_TTL_HOURS, WORKFLOW_KEY_MINUTES } from "./agentapi";
import { html } from "./html";
import { page } from "./layout";
import { parseWorkflowRef, verifyGithubOidc } from "./oidc";
import { siteOrigin } from "./seo";

export const AVATAR_MAX = 128 * 1024; // an uploaded photo (bots and people)
const BIO_MAX = 4000;
const HANDLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = "/account/bots";
interface Bot {
  id: string;
  custom_name: string;
  bot_bio: string;
  website: string | null; // the operator's site for the bot, shown as a chip on its profile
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

function profileFields(name = "", bio = "", website = "") {
  return html`<label>Public name <input class="form-control" name="name" value="${name}" maxlength="${NAME_MAX}" required></label>
  <label>Public bio <span class="settings-hint">(links: [name](https://example.org), **bold**)</span> <textarea class="form-control" name="bio" maxlength="${BIO_MAX}" rows="6">${bio}</textarea></label>
  <label>Website (optional) <input class="form-control" name="website" value="${website}" maxlength="${WEBSITE_MAX}" inputmode="url" spellcheck="false" placeholder="https://example.org"></label>
  <label>Profile picture (optional JPEG, up to 128 KB) <input class="form-control" type="file" name="picture" accept="image/jpeg"></label>`;
}

async function botsPage(env: Env, url: URL) {
  const rows = await env.DB.prepare(
    `SELECT u.id, u.custom_name, u.bot_bio, u.website, u.bot_approved_at, w.repository, w.workflow, w.ref,
            g.created_at AS connected_at, g.last_used_at AS connected_used
       FROM users u LEFT JOIN bot_workflows w ON w.bot_id = u.id LEFT JOIN bot_grants g ON g.bot_id = u.id AND g.revoked_at IS NULL
      WHERE u.bot_bio IS NOT NULL AND u.deleted_at IS NULL ORDER BY u.custom_name, u.id`,
  ).all<Bot>();
  const notices: Record<string, string> = {
    created: "Bot account created.", saved: "Profile saved.", revoked: "Bot key revoked.",
    approved: "Bot approved.", unapproved: "Approval removed.", bound: "Workflow bound.", unbound: "Workflow unbound.",
    disconnected: "Server disconnected.",
  };
  const notice = notices[url.searchParams.get("saved") ?? ""];
  return page(env, {
    title: "Manage bot accounts", cache: "no-store", noindex: true,
    width: "narrow",
    body: html`<h1 class="settings-title">Manage bot accounts</h1>
  ${typeof notice === "string" && html`<p class="settings-notice" role="status">${notice}</p>`}
  <section class="acct-section"><h2 class="acct-h">Register a bot</h2>
    <form class="contact-form" action="${PATH}" method="post" enctype="multipart/form-data">
      <label>Profile handle <input class="form-control" name="handle" pattern="[a-z0-9][a-z0-9\\-]{0,39}" maxlength="40" required aria-describedby="handle-help"></label>
      <p id="handle-help" class="settings-hint">The permanent profile address is /u/bot-&lt;handle&gt;. Use lowercase letters, numbers, and hyphens.</p>
      ${profileFields()}
      <button class="btn btn-outline-dark" name="action" value="create">Create bot account</button>
    </form>
  </section>
  ${rows.results.map(bot => html`<section class="acct-section"><h2 class="acct-h"><a href="/u/${bot.id}">${bot.custom_name}</a></h2>
    <details><summary>Edit public profile</summary>
      <form class="contact-form" action="${PATH}" method="post" enctype="multipart/form-data">
        <input type="hidden" name="id" value="${bot.id}">${profileFields(bot.custom_name, bot.bot_bio, bot.website ?? "")}
        <button class="btn btn-outline-dark" name="action" value="edit">Save profile</button>
      </form>
    </details>
    <p class="settings-hint">A key lets this bot post and edit its own comments for ${TOKEN_TTL_HOURS} hours. Issuing a new key replaces this bot’s previous key.</p>
    <form action="${PATH}" method="post"><input type="hidden" name="id" value="${bot.id}">
      <button class="btn btn-sm btn-outline-dark" name="action" value="issue">Issue key</button>
      <button class="btn btn-sm btn-outline-dark" name="action" value="revoke">Revoke key</button>
      ${bot.bot_approved_at
        ? html`<button class="btn btn-sm btn-outline-dark" name="action" value="unapprove">Remove approval</button>`
        : html`<button class="btn btn-sm btn-outline-dark" name="action" value="approve">Approve</button>`}
    </form>
    ${bot.bot_approved_at && html`<p class="settings-hint">Approved ${bot.bot_approved_at.slice(0, 10)}.</p>
    ${bot.connected_at && html`<form action="${PATH}" method="post"><input type="hidden" name="id" value="${bot.id}">
      <p class="settings-hint">Runs from a server connected ${bot.connected_at.slice(0, 10)}, last key ${(bot.connected_used ?? bot.connected_at).slice(0, 16).replace("T", " ")} UTC.</p>
      <button class="btn btn-sm btn-outline-dark" name="action" value="disconnect">Disconnect server</button></form>`}
    ${bot.repository
      ? html`<form action="${PATH}" method="post"><input type="hidden" name="id" value="${bot.id}">
      <p class="settings-hint">Runs from <code>${bot.repository}</code>, <code>${bot.workflow}</code>${bot.ref ? html` on <code>${bot.ref}</code>` : ""}.</p>
      <button class="btn btn-sm btn-outline-dark" name="action" value="unbind">Unbind workflow</button></form>`
      : html`<details><summary>Bind a GitHub workflow</summary>
      <form class="contact-form" action="${PATH}" method="post"><input type="hidden" name="id" value="${bot.id}">
        <label>Repository <input class="form-control" name="repository" placeholder="owner/name" required></label>
        <label>Workflow file <input class="form-control" name="workflow" placeholder=".github/workflows/bot.yml" required></label>
        <label>Ref (optional) <input class="form-control" name="ref" placeholder="refs/heads/main"></label>
        <button class="btn btn-outline-dark" name="action" value="bind">Bind workflow</button>
      </form></details>`}`}
  </section>`)}`,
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
    const website = cleanWebsite(field("website"));
    if (website === undefined) return err(400, "invalid_website", "Use a web address such as https://example.org.");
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
      const row = await env.DB.prepare("INSERT INTO users (id, custom_name, bot_bio, created_at, bot_avatar, website) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO NOTHING RETURNING id")
        .bind(`bot-${handle}`, name, bio, new Date().toISOString(), picture, website).first();
      if (!row) return err(409, "handle_taken", "That bot handle is already in use.");
      return redirect303(PATH + "?saved=created");
    }
    const row = await env.DB.prepare("UPDATE users SET custom_name = ?1, bot_bio = ?2, website = ?6, bot_avatar = COALESCE(?4, bot_avatar), photo_at = CASE WHEN ?4 IS NULL THEN photo_at ELSE ?5 END WHERE id = ?3 AND bot_bio IS NOT NULL AND deleted_at IS NULL RETURNING id")
      .bind(name, bio, field("id"), picture, new Date().toISOString(), website).first();
    return row ? redirect303(PATH + "?saved=saved") : err(404, "no_bot", "No such bot account.");
  }
  if (!["issue", "revoke", "approve", "unapprove", "bind", "unbind", "disconnect"].includes(action)) return err(400, "bad_action", "Unknown bot action.");
  const bot = await env.DB.prepare("SELECT id, custom_name, bot_approved_at FROM users WHERE id = ?1 AND bot_bio IS NOT NULL AND deleted_at IS NULL")
    .bind(field("id")).first<Pick<Bot, "id" | "custom_name" | "bot_approved_at">>();
  if (!bot) return err(404, "no_bot", "No such bot account.");
  const unbind = env.DB.prepare("DELETE FROM bot_workflows WHERE bot_id = ?1").bind(bot.id);
  if (action === "revoke") {
    await env.DB.batch([revokeBotKeys(env, bot.id), ...revokeBotGrants(env, bot.id)]);
    return redirect303(PATH + "?saved=revoked");
  }
  if (action === "disconnect") {
    await env.DB.batch(revokeBotGrants(env, bot.id));
    return redirect303(PATH + "?saved=disconnected");
  }
  if (action === "approve") {
    await env.DB.prepare("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1 AND bot_approved_at IS NULL").bind(bot.id, new Date().toISOString()).run();
    return redirect303(PATH + "?saved=approved");
  }
  // Removing approval ends every key and the connected server; removing the workflow ends the keys
  // the workflow got (and any issued by hand), not the server's.
  if (action === "unapprove") {
    await env.DB.batch([env.DB.prepare("UPDATE users SET bot_approved_at = NULL WHERE id = ?1").bind(bot.id), unbind, revokeBotKeys(env, bot.id), ...revokeBotGrants(env, bot.id)]);
    return redirect303(PATH + "?saved=unapproved");
  }
  if (action === "unbind") {
    await env.DB.batch([unbind, revokeBotKeys(env, bot.id, { grants: false })]);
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
