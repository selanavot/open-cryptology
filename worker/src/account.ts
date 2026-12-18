// /account: the log-in page when logged out; when logged in, an account settings page (name,
// log-in methods, sessions, danger zone), and /account/merge. Never cached. Data access lives in
// auth.ts. Internal user ids never appear on these pages.
import type { Env } from "./db";
import { html, raw, type Html } from "./html";
import { messagePage, page } from "./layout";
import {
  accountEmails,
  type Actor,
  type Identity,
  type MergeOffer,
  type Provider,
  type User,
  clearCookies,
  clearMergeCookie,
  currentUser,
  deleteAccount,
  devLogin,
  dropMerge,
  LOGIN_COOKIE,
  loadUser,
  loginCookie,
  mergeAccounts,
  NAME_MAX,
  nameProblem,
  nameFromIds,
  cleanName,
  cleanStatus,
  cleanWebsite,
  PHOTO_CHOICES,
  type PhotoChoice,
  removePhoto,
  setPhoto,
  setProfile,
  STATUS_MAX,
  statusProblem,
  stripJpeg,
  WEBSITE_MAX,
  websiteLabel,
  pendingMerge,
  PERSONAL_DOMAINS,
  PROVIDER_LABEL,
  redirect303,
  safeNext,
  sameOrigin,
  setCustomName,
} from "./auth";
import { AVATAR_MAX } from "./bots";
import { loginButtons, PROVIDER_ICON, PROVIDERS, providerHref } from "./login";
import { emailChoice, EVERY, saveEmailChoice, TYPES } from "./notifymail";
import { CLAIM_LOGIN, CLAIM_NOTE, FIND, papersOf, pendingRequestsOf } from "./authors";

export const isAccountPath = (path: string): boolean => path === "/account" || path === "/account/merge";

const NO_STORE = { cache: "no-store", noindex: true } as const;

// ---------------------------------------------------------------------------------------------
// small pieces

const initials = (name: string): string => {
  const w = name.trim().split(/\s+/);
  const first = [...(w[0] ?? "?")][0] ?? "?";
  const last = w.length > 1 ? ([...w[w.length - 1]][0] ?? "") : "";
  return (first + last).toUpperCase();
};

/** A round profile photo, or the person's initials when there is none. */
export function avatar(u: Pick<User, "displayName" | "avatar">, cls = ""): Html {
  return u.avatar
    ? html`<img class="avatar ${cls}" src="${u.avatar}" alt="" referrerpolicy="no-referrer">`
    : html`<span class="avatar ${cls}" aria-hidden="true">${initials(u.displayName)}</span>`;
}

/** What a log-in method shows: a link for GitHub and ORCID; for Google, the email's domain when
 *  it is an institution's ("verified @mit.edu"). */
export function identityDetail(i: Identity): Html {
  if (i.provider === "google") return html`<span>${PERSONAL_DOMAINS.has(i.handle) ? "Google account" : html`verified @${i.handle}`}</span>`;
  return html`<a href="${i.url}" rel="noopener">${i.handle}</a>`;
}

/** A log-in method on a public profile: a small chip with its icon, linked to its page if it has one. */
export function identityChip(i: Identity): Html {
  const label = html`<span class="visually-hidden">${PROVIDER_LABEL[i.provider]}: </span>`;
  if (i.provider === "google")
    return html`<span class="id-chip">${PROVIDER_ICON.google}${label}${PERSONAL_DOMAINS.has(i.handle) ? "Google account" : html`verified @${i.handle}`}</span>`;
  return html`<a class="id-chip" href="${i.url}" rel="noopener">${PROVIDER_ICON[i.provider]}${label}${i.handle}</a>`;
}

/** A log-in method on its owner's /account page: as elsewhere, plus the email it gave us. */
const identityLine = (i: Identity, email?: string): Html =>
  !email ? identityDetail(i) : i.provider === "google" ? html`<span>${email}</span>` : html`${identityDetail(i)} · <span>${email}</span>`;

const linkIcon = html`<svg class="provider-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.3-2.3a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.2 9.1a2.6 2.6 0 0 0 3.7 3.7l.9-.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

/** A person's website on their public profile, as a chip like their log-in methods. */
export const websiteChip = (url: string): Html =>
  html`<a class="id-chip" href="${url}" rel="nofollow ugc noopener">${linkIcon}<span class="visually-hidden">Website: </span>${websiteLabel(url)}</a>`;

/** Icon + name, e.g. for a row label. */
export const providerTag = (p: Provider): Html => html`<span class="provider-tag">${PROVIDER_ICON[p]}${PROVIDER_LABEL[p]}</span>`;

const check = html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const chevron = html`<svg class="acct-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function settingsPage(env: Env, title: string, body: Html, status = 200): Response {
  return page(env, { title, status, ...NO_STORE, width: "narrow", body });
}

// ---------------------------------------------------------------------------------------------
// log in

function logInPage(env: Env, url: URL): Response {
  const next = safeNext(url.searchParams.get("next") ?? "/account");
  const buttons = loginButtons(env, next);
  // On the way to claiming authorship: say so, and what it gets you.
  const claiming = /^\/[\w/-]+\/authors\/claim$|^\/authors\/verify$/.test(next.split("?")[0]);
  return settingsPage(
    env,
    "Log in",
    html`<section class="settings-card settings-login">
  <h1 class="settings-title">${claiming ? CLAIM_LOGIN : "Log in or create an account"}</h1>
  ${claiming && html`<p class="settings-hint">${CLAIM_NOTE}</p>`}
  ${buttons
    ? html`${buttons}
  ${devLogin(env) && html`<p class="settings-hint">Local test server: unconfigured providers use made-up accounts.</p>`}`
    : html`<p class="settings-hint">Logging in isn’t switched on yet.</p>`}
  <p class="settings-fine"><a href="/privacy">Privacy</a></p>
</section>`,
  );
}

// ---------------------------------------------------------------------------------------------
// account settings

const SAVED: Record<string, string> = {
  merged: "Accounts merged.",
  "merge-cancelled": "Nothing was merged.",
  profile: "Profile saved.",
  "name-reset": "Name reset.",
  "photo-removed": "Photo removed.",
  linked: "Connected.",
  email: "Saved.",
};

const SUSPENDED = "Your account is suspended.";

interface Notice {
  ok?: string;
  err?: string;
  /** What was typed, when saving it failed. */
  draft?: { name: string; status: string; website: string };
}

/** The photos a person can pick from, the one shown first among equals. */
function photoOptions(u: User): { value: PhotoChoice; label: string; src: string }[] {
  const opts: { value: PhotoChoice; label: string; src: string }[] = [];
  if (u.uploaded) opts.push({ value: "upload", label: "Uploaded", src: u.uploaded });
  for (const p of ["google", "github"] as const) {
    const i = u.identities.find((x) => x.provider === p && x.avatar);
    if (i) opts.push({ value: p, label: PROVIDER_LABEL[p], src: i.avatar });
  }
  opts.push({ value: "none", label: "Initials", src: "" });
  return opts;
}

/** Which photo option shows now. */
const shownPhoto = (u: User): PhotoChoice => photoOptions(u).find((o) => o.src === u.avatar)?.value ?? "none";

function profileCard(u: User, d: { name: string; status: string; website: string }): Html {
  const shown = shownPhoto(u);
  return html`<section class="acct-section">
  <h2 class="acct-h">Profile</h2>
  <form method="post" action="/account" enctype="multipart/form-data" class="acct-card profile-form">
    <input type="hidden" name="action" value="profile">
    <div class="acct-row acct-row-top">
      <span class="acct-field">Photo</span>
      <div class="photo-pick" role="radiogroup" aria-label="Photo">
        ${photoOptions(u).map(
          (o) => html`<label class="photo-opt" data-photo="${o.value}">
          <input class="visually-hidden" type="radio" name="photo" value="${o.value}"${o.value === shown ? raw(" checked") : ""}>
          ${o.src ? html`<img class="avatar" src="${o.src}" alt="" referrerpolicy="no-referrer">` : avatar({ displayName: u.displayName, avatar: "" })}
          <span class="photo-opt-label">${o.label}</span>
        </label>`,
        )}
        <label class="photo-opt photo-new">
          <input class="visually-hidden" type="file" name="photo_file" accept="image/*">
          <span class="avatar photo-plus" aria-hidden="true">+</span>
          <span class="photo-opt-label">Upload</span>
        </label>
      </div>
      ${u.uploaded && html`<button class="settings-link photo-remove" type="submit" form="photo-remove">Remove uploaded photo</button>`}
    </div>
    <label class="acct-row">
      <span class="acct-field">Name</span>
      <span class="acct-input">
        <input class="form-control form-control-sm" name="name" value="${d.name}" maxlength="${NAME_MAX * 2}" required autocomplete="name">
        ${u.customName && html`<button class="settings-link" type="submit" form="name-reset">Use ${nameFromIds(u)}</button>`}
      </span>
    </label>
    <label class="acct-row">
      <span class="acct-field">Status</span>
      <span class="acct-input"><input class="form-control form-control-sm" name="status" value="${d.status}" maxlength="${STATUS_MAX * 2}" autocomplete="off"></span>
    </label>
    <label class="acct-row">
      <span class="acct-field">Website</span>
      <span class="acct-input"><input class="form-control form-control-sm" name="website" value="${d.website}" maxlength="${WEBSITE_MAX}" inputmode="url" autocomplete="url" spellcheck="false"></span>
    </label>
    <div class="acct-row acct-row-end">
      <a class="settings-link" href="/u/${u.id}">View profile</a>
      <button class="btn btn-sm btn-outline-dark" type="submit">Save</button>
    </div>
  </form>
  <form id="name-reset" method="post" action="/account" hidden><input type="hidden" name="action" value="name-reset"></form>
  <form id="photo-remove" method="post" action="/account" hidden><input type="hidden" name="action" value="photo-remove"></form>
</section>`;
}

/** Emails about notifications: where they go (a choice only for an account whose log-in methods
 *  have different addresses), how often, and about what. Without an address on a
 *  log-in method: how to add one. Google always gives one, also when it is connected already (from
 *  before addresses were kept); GitHub gives its primary one. */
async function emailCard(env: Env, u: User): Promise<Html> {
  const c = await emailChoice(env, u.id);
  if (!c.addresses.length) {
    const href = (p: "google" | "github") => providerHref(env, p, "/account#email", true);
    const github = !u.identities.some((i) => i.provider === "github") && href("github");
    return html`<section class="acct-section" id="email">
  <h2 class="acct-h">Email notifications</h2>
  <div class="acct-card"><div class="acct-row">
    <span class="acct-main"><span class="acct-label">Connect Google to get email notifications</span>${github && html`<span class="acct-sub">or <a href="${github}">connect GitHub</a></span>`}</span>
    ${href("google") && html`<a class="btn btn-sm hm-primary email-connect" href="${href("google")}">${PROVIDER_ICON.google}Connect Google</a>`}
  </div></div>
</section>`;
  }
  const every = c.to === null ? "off" : String(c.every);
  return html`<section class="acct-section" id="email">
  <h2 class="acct-h">Email notifications</h2>
  <form method="post" action="/account" class="acct-card profile-form">
    <input type="hidden" name="action" value="email">
    ${c.addresses.length > 1
      ? html`<label class="acct-row">
      <span class="acct-field">Send to</span>
      <span class="acct-input"><select class="form-select form-select-sm" name="to">
        ${c.addresses.map((x) => html`<option value="${x}"${x === (c.to ?? c.addresses[0]) ? raw(" selected") : ""}>${x}</option>`)}
      </select></span>
    </label>`
      : html`<div class="acct-row">
      <span class="acct-field">Send to</span>
      <span class="acct-input">${c.addresses[0]}<input type="hidden" name="to" value="${c.addresses[0]}"></span>
    </div>`}
    <label class="acct-row">
      <span class="acct-field">How often</span>
      <span class="acct-input"><select class="form-select form-select-sm" name="every">
        ${EVERY.map(([m, label]) => html`<option value="${m}"${String(m) === every ? raw(" selected") : ""}>${label}</option>`)}
        <option value="off"${every === "off" ? raw(" selected") : ""}>Never</option>
      </select></span>
    </label>
    <div class="acct-row acct-row-top">
      <span class="acct-field">About</span>
      <span class="acct-input">${TYPES.map(
        ([k, label]) => html`<label class="acct-check"><input type="checkbox" name="type" value="${k}"${c.skip.has(k) ? "" : raw(" checked")}> ${label}</label>`,
      )}</span>
    </div>
    <div class="acct-row acct-row-end"><button class="btn btn-sm btn-outline-dark" type="submit">Save</button></div>
  </form>
</section>`;
}

async function accountPage(env: Env, a: Actor, notice: Notice, status = 200): Promise<Response> {
  const u = a.user;
  const emails = await accountEmails(env, u.id);
  const papers = await papersOf(env, u.id);
  const requests = await pendingRequestsOf(env, u.id);
  const missing = PROVIDERS.filter((p) => !u.identities.some((i) => i.provider === p));
  const order = (i: Identity) => PROVIDERS.indexOf(i.provider);
  return settingsPage(
    env,
    "Account settings",
    html`${notice.ok && html`<p class="settings-notice" role="status">${notice.ok}</p>`}
${notice.err && html`<p class="settings-notice settings-notice-err" role="alert">${notice.err}</p>`}
${u.suspended && !notice.err && html`<p class="settings-notice settings-notice-err" role="status">${SUSPENDED}</p>`}
<header class="settings-head acct-head">
  ${avatar(u, "avatar-lg")}
  <div class="settings-who">
    <div class="settings-name-row">
      <h1 class="settings-name">${u.displayName}</h1>
      ${u.role === "maintainer" && html`<span class="settings-badge">maintainer</span>`}
    </div>
    ${u.status && html`<p class="acct-status">${u.status}</p>`}
  </div>
  <form method="post" action="/auth/logout" class="settings-logout"><input type="hidden" name="next" value="/">
    <button class="btn btn-sm btn-outline-dark" type="submit">Log out</button></form>
</header>

${u.botBio === null && profileCard(u, notice.draft ?? { name: u.displayName, status: u.status ?? "", website: u.website ?? "" })}

<section class="acct-section">
  <h2 class="acct-h">Log-in methods</h2>
  <ul class="acct-card">
    ${[...u.identities].sort((x, y) => order(x) - order(y)).map(
      (i) => html`<li class="acct-row">
      <span class="acct-tile">${PROVIDER_ICON[i.provider]}</span>
      <span class="acct-main"><span class="acct-label">${PROVIDER_LABEL[i.provider]}</span><span class="acct-sub">${identityLine(i, emails.get(`${i.provider}:${i.providerUserId}`))}</span></span>
      <span class="acct-state">${check} Connected</span>
    </li>`,
    )}
    ${missing.map((p) => {
      const h = providerHref(env, p, "/account", true);
      return html`<li class="acct-row">
      <span class="acct-tile">${PROVIDER_ICON[p]}</span>
      <span class="acct-main"><span class="acct-label">${PROVIDER_LABEL[p]}</span><span class="acct-sub">Not connected</span></span>
      ${h ? html`<a class="btn btn-sm btn-outline-dark" href="${h}">Connect</a>` : html`<span class="acct-sub">Not available yet</span>`}
    </li>`;
    })}
  </ul>
</section>

${u.botBio === null && (await emailCard(env, u))}

${u.botBio === null &&
html`<section class="acct-section">
  <h2 class="acct-h">Your papers</h2>
  <div class="acct-card">
    ${papers.map((p) =>
      p.position === null
        ? html`<div class="acct-row find-row"><span class="acct-main"><a class="acct-label tex" href="/${p.target}">${p.title}</a><span class="acct-sub">${p.target}</span></span><a class="btn btn-sm btn-outline-dark" href="/${p.target}/authors/claim">Which author?</a></div>`
        : html`<a class="acct-row acct-link" href="/${p.target}"><span class="acct-main"><span class="acct-label tex">${p.title}</span><span class="acct-sub">${p.target}</span></span>${chevron}</a>`,
    )}
    ${requests.map((r) => html`<a class="acct-row acct-link" href="/${r.target}"><span class="acct-main"><span class="acct-label tex">${r.title}</span><span class="acct-sub">${r.target} · requested, pending</span></span>${chevron}</a>`)}
    <a class="acct-row acct-link" href="${FIND}"><span class="acct-main"><span class="acct-label">Add or remove papers</span></span>${chevron}</a>
  </div>
</section>`}

${u.role === "maintainer" &&
html`<section class="acct-section">
  <h2 class="acct-h">Maintainer</h2>
  <div class="acct-card">
    <a class="acct-row acct-link" href="/account/bots"><span class="acct-main"><span class="acct-label">Manage bot accounts</span></span>${chevron}</a>
    <a class="acct-row acct-link" href="/review"><span class="acct-main"><span class="acct-label">Upload review queue</span></span>${chevron}</a>
    <a class="acct-row acct-link" href="/review/authors"><span class="acct-main"><span class="acct-label">Authorship requests</span></span>${chevron}</a>
  </div>
</section>`}

<section class="acct-section">
  <h2 class="acct-h">Delete account</h2>
  <div class="acct-card">
    <div class="acct-row acct-row-top">
      <span class="acct-main"><span class="acct-sub">Your posts stay, credited to “deleted user”. Can’t be undone.</span></span>
      <details class="danger-confirm">
        <summary class="btn btn-sm btn-danger-outline">Delete account…</summary>
        <form method="post" action="/account" class="danger-form">
          <input type="hidden" name="action" value="delete">
          <label class="acct-check"><input type="checkbox" name="confirm" value="yes" required> Yes, delete my account</label>
          <button class="btn btn-sm btn-danger-outline" type="submit">Delete forever</button>
        </form>
      </details>
    </div>
  </div>
</section>`,
    status,
  );
}

/** /account/merge: the log-in method just connected belongs to another account; merge it in? */
function mergePage(env: Env, a: Actor, m: MergeOffer): Response {
  const who = (u: User, label: string) => html`<div class="merge-side">
    <p class="settings-kicker">${label}</p>
    <div class="merge-who">${avatar(u)}<strong>${u.displayName}</strong></div>
    <ul class="settings-rows">${u.identities.map(
      (i) => html`<li class="settings-row"><span class="settings-row-label">${providerTag(i.provider)}</span><span class="settings-row-value">${identityDetail(i)}</span></li>`,
    )}</ul>
  </div>`;
  const via = PROVIDER_LABEL[m.via.provider];
  return settingsPage(
    env,
    "Merge accounts?",
    html`<section class="settings-card">
  <h1 class="settings-title">Merge accounts?</h1>
  <p>This ${via} account already belongs to another account here.</p>
  <div class="merge-grid">
    ${who(a.user, "This account")}
    ${who(m.other, "Other account")}
  </div>
  <p class="settings-hint">Merging combines them into one account. Can’t be undone.</p>
  <div class="settings-actions">
    <form method="post" action="/account"><input type="hidden" name="action" value="merge">
      <button class="btn btn-sm btn-outline-dark" type="submit">Merge accounts</button></form>
    <form method="post" action="/account"><input type="hidden" name="action" value="merge-cancel">
      <button class="btn btn-sm btn-link" type="submit">Cancel</button></form>
  </div>
</section>`,
  );
}

// ---------------------------------------------------------------------------------------------
// routes

async function accountPost(env: Env, req: Request): Promise<Response> {
  if (!sameOrigin(req, env)) return messagePage(env, 403, "Rejected", html`<p>Cross-site requests aren’t accepted.</p>`, NO_STORE);
  const a = await currentUser(env, req);
  if (!a) return redirect303("/account");
  const form = await req.formData();
  const action = form.get("action")?.toString();
  const withCookie = async (saved: string) => {
    const u = await loadUser(env, a.user.id);
    return redirect303(`/account?saved=${saved}`, u ? [loginCookie(u)] : []);
  };
  if (action === "delete") {
    if (form.get("confirm") !== "yes") return accountPage(env, a, { err: "Tick the box to confirm." }, 422);
    await deleteAccount(env, a.user.id);
    return redirect303("/?account=deleted", clearCookies());
  }
  if (action === "merge" || action === "merge-cancel") {
    const m = await pendingMerge(env, req, a.user.id);
    if (!m) return accountPage(env, a, { err: "That merge expired. Connect the account again to start over." }, 410);
    if (action === "merge-cancel") {
      await dropMerge(env, m.id);
      return redirect303("/account?saved=merge-cancelled", [clearMergeCookie]);
    }
    if (a.user.suspended || m.other.suspended) return accountPage(env, a, { err: SUSPENDED }, 403);
    await mergeAccounts(env, a.user.id, m.other.id, m.id);
    const u = await loadUser(env, a.user.id);
    return redirect303("/account?saved=merged", [clearMergeCookie, ...(u ? [loginCookie(u)] : [])]);
  }
  if (action === "profile") {
    const u = a.user;
    // A field left out of the form keeps its value.
    const field = (k: string, now: string) => {
      const v = form.get(k);
      return typeof v === "string" ? v : now;
    };
    const draft = { name: field("name", u.displayName), status: field("status", u.status ?? ""), website: field("website", u.website ?? "") };
    const fail = (err: string, code = 400) => accountPage(env, a, { err, draft }, code);
    if (u.suspended) return fail(SUSPENDED, 403);
    const problem = nameProblem(draft.name) ?? statusProblem(draft.status);
    if (problem) return fail(problem);
    const website = cleanWebsite(draft.website);
    if (website === undefined) return fail("That website address doesn’t work.");
    const file = form.get("photo_file");
    let jpeg: Uint8Array | undefined;
    if (file instanceof File && file.size) {
      if (file.size > AVATAR_MAX) return fail("Use a photo of up to 128 KB.", 413);
      jpeg = stripJpeg(new Uint8Array(await file.arrayBuffer())) ?? undefined;
      if (!jpeg) return fail("Choose a JPEG photo.");
    }
    // An unchanged name keeps following the log-in methods.
    const name = !u.customName && cleanName(draft.name) === u.displayName ? null : draft.name;
    await setProfile(env, u.id, { name, status: cleanStatus(draft.status), website });
    const choice = form.get("photo")?.toString() as PhotoChoice;
    if (jpeg) await setPhoto(env, u.id, "upload", jpeg);
    else if (PHOTO_CHOICES.includes(choice) && choice !== shownPhoto(u) && photoOptions(u).some((o) => o.value === choice)) await setPhoto(env, u.id, choice);
    return withCookie("profile");
  }
  if (action === "email") {
    const every = form.get("every")?.toString() ?? "";
    const { every: now } = await emailChoice(env, a.user.id);
    const ok = await saveEmailChoice(env, a.user.id, {
      to: every === "off" ? null : (form.get("to")?.toString() ?? ""),
      every: every === "off" ? now : Number(every),
      types: form.getAll("type").map(String),
    });
    if (!ok) return accountPage(env, a, { err: "Couldn’t save that. Try again." }, 400);
    return redirect303("/account?saved=email#email");
  }
  if (action === "photo-remove") {
    await removePhoto(env, a.user.id);
    return withCookie("photo-removed");
  }
  if (action === "name-reset") {
    await setCustomName(env, a.user.id, null);
    return withCookie("name-reset");
  }
  return accountPage(env, a, { err: "Unknown action." }, 400);
}

export async function handleAccount(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method === "POST") return accountPost(env, req);
  if (req.method !== "GET" && req.method !== "HEAD") return messagePage(env, 405, "Method not allowed", html`<p>Use the forms on this page.</p>`, NO_STORE);
  const a = await currentUser(env, req);
  if (!a) {
    const res = logInPage(env, url);
    // The session expired (or was revoked) but the navbar's display cookie remains: clear it.
    if (req.headers.get("cookie")?.includes(`${LOGIN_COOKIE}=`)) res.headers.append("set-cookie", `${LOGIN_COOKIE}=; Path=/; Max-Age=0; Secure; SameSite=Lax`);
    return res;
  }
  if (url.pathname === "/account/merge") {
    const m = await pendingMerge(env, req, a.user.id);
    return m ? mergePage(env, a, m) : redirect303("/account");
  }
  return accountPage(env, a, { ok: SAVED[url.searchParams.get("saved") ?? ""] });
}
