// /account: the log-in page when logged out; when logged in, the settings, one page per section
// (SECTIONS below) beside their menu: /account is the profile, /account/notifications the emails,
// and so on. Also /account/merge. Never cached. Data access lives in auth.ts. Internal user ids
// never appear on these pages.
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
  orgsOf,
  publicUsers,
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
import { loginButtons, PROVIDER_ICON, PROVIDERS, providerButton } from "./login";
import { TYPES } from "./notify";
import { EVERY, notifyChoice, saveNotifyChoice } from "./notifymail";
import { CLAIM_LOGIN, CLAIM_NOTE, PAPERS, PAPERS_NOTICES, papersPost, papersSection } from "./authors";
import { pageTitle, pills } from "./ui";

/** A person's settings, in the menu's order. (An organization's: ORG_SECTIONS.) A bot's account has only its log-in methods. */
type Section = "profile" | "notifications" | "login" | "papers" | "maintainer";
const SECTIONS: { key: Section; path: string; label: string; show: (u: User) => boolean }[] = [
  { key: "profile", path: "/account", label: "Profile", show: (u) => u.botBio === null },
  { key: "login", path: "/account/login", label: "Account", show: () => true },
  { key: "notifications", path: "/account/notifications", label: "Notifications", show: (u) => u.botBio === null },
  { key: "papers", path: "/account/papers", label: "Your papers", show: (u) => u.botBio === null },
  { key: "maintainer", path: "/account/maintainer", label: "Maintainer", show: (u) => u.role === "maintainer" },
];

/** An organization's settings, /account/org/<id>… (bots.ts). An account that is itself an organization has
 *  the last two in its own menu: its profile is the account's. */
export interface Org {
  id: string;
  name: string;
  avatar: string;
  login: boolean; // somebody can log in to it
}
export type OrgSection = "org" | "bots" | "people";
const ORG_SECTIONS: { key: OrgSection; path: string; label: string }[] = [
  { key: "org", path: "", label: "Profile" },
  { key: "bots", path: "/bots", label: "Bots" },
  { key: "people", path: "/people", label: "People" },
];
export const orgPath = (id: string, s: OrgSection): string => `/account/org/${id}${ORG_SECTIONS.find((x) => x.key === s)!.path}`;
const orgMenu = (o: Org, at: string, own: boolean) =>
  ORG_SECTIONS.filter((s) => s.key !== "org" || !(own || o.login)).map((s) => ({ href: orgPath(o.id, s.key), label: s.label, current: s.key === at }));

/** Organizations by id, for the settings: by name, with their pictures. */
export async function loadOrgs(env: Env, ids: string[]): Promise<Org[]> {
  const us = await publicUsers(env, ids);
  return ids.flatMap((id) => us.get(id) ?? []).map((u) => ({ id: u.id, name: u.displayName, avatar: u.avatar, login: u.identities.length > 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const isAccountPath = (path: string): boolean => path === "/account/merge" || SECTIONS.some((s) => s.path === path);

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

/** A log-in method on its owner's settings page: as elsewhere, plus the email it gave us. */
const identityLine = (i: Identity, email?: string): Html =>
  !email ? identityDetail(i) : i.provider === "google" ? html`<span>${email}</span>` : html`${identityDetail(i)} · <span>${email}</span>`;

const linkIcon = html`<svg class="provider-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.3-2.3a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.2 9.1a2.6 2.6 0 0 0 3.7 3.7l.9-.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

/** A person's website on their public profile, as a chip like their log-in methods. */
export const websiteChip = (url: string): Html =>
  html`<a class="id-chip" href="${url}" rel="nofollow ugc noopener">${linkIcon}<span class="visually-hidden">Website: </span>${websiteLabel(url)}</a>`;

/** A bot's website, as a link under its name. */
export const botSiteLink = (url: string): Html =>
  html`<a class="bot-site" href="${url}" rel="nofollow ugc noopener"><span class="visually-hidden">Website: </span>${websiteLabel(url)}</a>`;

/** Icon + name, e.g. for a row label. */
export const providerTag = (p: Provider): Html => html`<span class="provider-tag">${PROVIDER_ICON[p]}${PROVIDER_LABEL[p]}</span>`;

const check = html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const chevron = html`<svg class="acct-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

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
  notifications: "Saved.",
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

/** One setting in a form: its label above, then the control. */
const field = (label: string, control: Html, under: Html | "" = ""): Html =>
  html`<div class="set-field"><label><span class="set-label">${label}</span>${control}</label>${under}</div>`;

const saveButton = html`<button class="btn hm-primary set-save" type="submit">Save</button>`;

function profileSection(u: User, d: { name: string; status: string; website: string }): Html {
  const shown = shownPhoto(u);
  return html`<form method="post" action="/account" enctype="multipart/form-data" class="set-form">
  <input type="hidden" name="action" value="profile">
  <div class="set-field">
    <span class="set-label">Photo</span>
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
    ${u.uploaded && html`<button class="settings-link" type="submit" form="photo-remove">Remove uploaded photo</button>`}
  </div>
  ${field(
    "Name",
    html`<input class="form-control" name="name" value="${d.name}" maxlength="${NAME_MAX * 2}" required autocomplete="name">`,
    u.customName ? html`<button class="settings-link" type="submit" form="name-reset">Use ${nameFromIds(u)}</button>` : "",
  )}
  ${field("Status", html`<input class="form-control" name="status" value="${d.status}" maxlength="${STATUS_MAX * 2}" autocomplete="off">`)}
  ${field("Website", html`<input class="form-control" name="website" value="${d.website}" maxlength="${WEBSITE_MAX}" inputmode="url" autocomplete="url" spellcheck="false">`)}
  ${saveButton}
</form>
<form id="name-reset" method="post" action="/account" hidden><input type="hidden" name="action" value="name-reset"></form>
<form id="photo-remove" method="post" action="/account" hidden><input type="hidden" name="action" value="photo-remove"></form>`;
}

/** Emails about notifications: where they go (a choice only for an account whose log-in methods
 *  have different addresses), how often, and about what. Without an address on a
 *  log-in method: how to add one. Google always gives one, also when it is connected already (from
 *  before addresses were kept); GitHub gives its primary one. */
async function notificationsSection(env: Env, u: User): Promise<Html> {
  const here = "/account/notifications";
  const [c, orgs] = await Promise.all([notifyChoice(env, u.id), orgsOf(env, u)]);
  const types = TYPES.filter(([k]) => k !== "asks" || orgs.length > 0);
  const row = (text: string, control: Html, under: Html | null = null): Html =>
    html`<label class="acct-row"><span class="acct-main"><span class="acct-label">${text}</span>${under && html`<span class="acct-sub">${under}</span>`}</span>${control}</label>`;
  const toggle = (name: string, value: string, on: boolean): Html => html`<input class="switch" type="checkbox" role="switch" name="${name}" value="${value}"${on ? raw(" checked") : ""}>`;
  const select = (name: string, options: [string, string][], now: string): Html =>
    html`<select class="form-select" name="${name}">${options.map(([v, label]) => html`<option value="${v}"${v === now ? raw(" selected") : ""}>${label}</option>`)}</select>`;
  const group = (title: string, body: Html): Html => html`<section class="set-group"><h3 class="acct-h">${title}</h3><div class="acct-card">${body}</div></section>`;
  const to = c.to ?? c.addresses[0];
  const several = c.addresses.length > 1;
  // Saved as it is changed (setupAutosave in app.js); the button is for when JavaScript is off.
  const form = html`<form method="post" action="${here}" class="set-notify" data-autosave="notifications">
  <input type="hidden" name="action" value="notifications">${orgs.length > 0 && html`<input type="hidden" name="asks" value="1">`}${to && html`<input type="hidden" name="on" value="0">`}${to && !several ? html`<input type="hidden" name="to" value="${to}">` : ""}
  ${group("What to notify me about", html`${types.map(([k, label]) => row(label, toggle("type", k, !c.skip.has(k))))}`)}
  ${to &&
  group(
    "Emails",
    html`${row("Email me my notifications", toggle("on", "1", c.to !== null), several ? null : html`${to}`)}
      ${several ? row("Send emails to", select("to", c.addresses.map((x) => [x, x]), to)) : ""}
      ${row("How often to send emails", select("every", EVERY.map(([m, label]) => [String(m), label]), String(c.every)))}`,
  )}
  <noscript>${saveButton}</noscript>
</form>`;
  if (to) return form;
  const google = providerButton(env, "google", here, true, "btn btn-sm hm-primary email-connect", html`${PROVIDER_ICON.google}Connect Google`);
  const github = u.identities.some((i) => i.provider === "github") ? null : providerButton(env, "github", here, true, "settings-link", "connect GitHub");
  return html`${form}${group(
    "Emails",
    html`<div class="acct-row">
  <span class="acct-main"><span class="acct-label">Connect Google to get email notifications</span>${github && html`<span class="acct-sub email-or">or ${github}</span>`}</span>
  ${google}
</div>`,
  )}`;
}

/** Log-in methods, and deleting the account. */
async function loginSection(env: Env, u: User): Promise<Html> {
  const here = "/account/login";
  const emails = await accountEmails(env, u.id);
  const missing = PROVIDERS.filter((p) => !u.identities.some((i) => i.provider === p));
  const order = (i: Identity) => PROVIDERS.indexOf(i.provider);
  return html`<section class="set-group">
  <h3 class="acct-h">Log-in methods</h3>
  <ul class="acct-card">
    ${[...u.identities].sort((x, y) => order(x) - order(y)).map(
      (i) => html`<li class="acct-row">
      <span class="acct-tile">${PROVIDER_ICON[i.provider]}</span>
      <span class="acct-main"><span class="acct-label">${PROVIDER_LABEL[i.provider]}</span><span class="acct-sub">${identityLine(i, emails.get(`${i.provider}:${i.providerUserId}`))}</span></span>
      <span class="acct-state">${check} Connected</span>
    </li>`,
    )}
    ${missing.map((p) => {
      const b = providerButton(env, p, here, true, "btn btn-sm btn-outline-dark", "Connect");
      return html`<li class="acct-row">
      <span class="acct-tile">${PROVIDER_ICON[p]}</span>
      <span class="acct-main"><span class="acct-label">${PROVIDER_LABEL[p]}</span><span class="acct-sub">Not connected</span></span>
      ${b ?? html`<span class="acct-sub">Not available yet</span>`}
    </li>`;
    })}
  </ul>
</section>
<section class="set-group">
  <h3 class="acct-h">Delete account</h3>
  <p class="settings-hint">Your posts stay, credited to “deleted user”. Can’t be undone.</p>
  <details class="danger-confirm">
    <summary class="btn btn-sm btn-danger-outline">Delete account…</summary>
    <form method="post" action="${here}" class="danger-form">
      <input type="hidden" name="action" value="delete">
      <label class="set-check"><input type="checkbox" name="confirm" value="yes" required> Yes, delete my account</label>
      <button class="btn btn-sm btn-danger-outline" type="submit">Delete forever</button>
    </form>
  </details>
</section>`;
}

/** A row that opens another page. */
const linkRow = (href: string, label: string): Html =>
  html`<a class="acct-row acct-link" href="${href}"><span class="acct-main"><span class="acct-label">${label}</span></span>${chevron}</a>`;

const maintainerSection = (): Html => html`<div class="acct-card">
  ${linkRow("/review", "Upload review queue")}
  ${linkRow("/review/authors", "Authorship requests")}
  ${linkRow("/account/bots", "Organizations and bots")}
</div>`;

/** The settings: their menu (down the left, or along the top on a phone) and one section. */
async function accountPage(env: Env, a: Actor, url: URL, want: Section, notice: Notice, status = 200): Promise<Response> {
  const u = a.user;
  const at = SECTIONS.find((s) => s.key === want && s.show(u)) ?? SECTIONS.find((s) => s.show(u))!;
  const body =
    at.key === "profile"
      ? profileSection(u, notice.draft ?? { name: u.displayName, status: u.status ?? "", website: u.website ?? "" })
      : at.key === "notifications"
        ? await notificationsSection(env, u)
        : at.key === "login"
          ? await loginSection(env, u)
          : at.key === "papers"
            ? await papersSection(env, u, url)
            : maintainerSection();
  return settingsShell(env, u, at.key, {
    title: at.label,
    aside: at.key === "profile" && html`<a href="/u/${u.id}">View profile</a>`,
    notice,
    status,
    katex: at.key === "papers" && /\$/.test(body.value),
    body,
  });
}

/** One settings page: whose settings they are (a switch, for someone in an organization), their menu,
 *  and beside it a heading, a notice and the section's body. `org`: the organization's settings. */
export async function settingsShell(
  env: Env,
  u: User,
  at: Section | OrgSection,
  o: { org?: Org; title: string; aside?: Html | false; notice?: { ok?: string; err?: string }; body: Html; status?: number; katex?: boolean },
): Promise<Response> {
  const notice = o.notice ?? {};
  const mine = u.managesBots ? await loadOrgs(env, await orgsOf(env, u)) : [];
  const self = mine.find((x) => x.id === u.id);
  const org = o.org && o.org.id !== u.id ? o.org : null;
  const orgs = mine.filter((x) => x !== self);
  // A maintainer also opens the settings of organizations they aren't in.
  if (org && !orgs.some((x) => x.id === org.id)) orgs.push(org);
  const who = (href: string, name: string, picture: string, current: boolean) =>
    html`<a href="${href}"${current ? raw(' aria-current="true"') : ""}>${avatar({ displayName: name, avatar: picture }, "avatar-xs")}<span>${name}</span></a>`;
  const menu = org
    ? orgMenu(org, at, false)
    : [...SECTIONS.filter((s) => s.show(u)).map((s) => ({ href: s.path, label: s.label, current: s.key === at })), ...(self ? orgMenu(self, at, true) : [])];
  return page(env, {
    title: `${o.title} · Settings`,
    status: o.status ?? 200,
    ...NO_STORE,
    width: "list",
    katex: o.katex,
    body: html`${pageTitle(
      "Settings",
      html`<form method="post" action="/auth/logout"><input type="hidden" name="next" value="/"><button class="btn btn-sm btn-outline-dark" type="submit">Log out</button></form>`,
    )}
${orgs.length > 0 && html`<nav class="set-who" aria-label="Whose settings">${who("/account", u.displayName, u.avatar, !org)}${orgs.map((x) => who(orgPath(x.id, "bots"), x.name, x.avatar, x.id === org?.id))}</nav>`}
<div class="set">
${pills(org ? `${org.name} settings` : "Settings", menu)}
<div class="set-main">
${notice.ok && html`<p class="settings-notice" role="status">${notice.ok}</p>`}
${notice.err && html`<p class="settings-notice settings-notice-err" role="alert">${notice.err}</p>`}
${u.suspended && !notice.err && html`<p class="settings-notice settings-notice-err" role="status">${SUSPENDED}</p>`}
<div class="set-head"><h2>${o.title}</h2>${o.aside}</div>
${o.body}
</div>
</div>`,
  });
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
  const back = (section: Section, notice: Notice, status: number) => accountPage(env, a, new URL(req.url), section, notice, status);
  const form = await req.formData();
  const action = form.get("action")?.toString();
  const withCookie = async (saved: string) => {
    const u = await loadUser(env, a.user.id);
    return redirect303(`/account?saved=${saved}`, u ? [loginCookie(u)] : []);
  };
  if (action === "delete") {
    if (form.get("confirm") !== "yes") return back("login", { err: "Tick the box to confirm." }, 422);
    await deleteAccount(env, a.user.id);
    return redirect303("/?account=deleted", clearCookies());
  }
  if (action === "merge" || action === "merge-cancel") {
    const m = await pendingMerge(env, req, a.user.id);
    if (!m) return back("login", { err: "That merge expired. Connect the account again to start over." }, 410);
    if (action === "merge-cancel") {
      await dropMerge(env, m.id);
      return redirect303("/account/login?saved=merge-cancelled", [clearMergeCookie]);
    }
    if (a.user.suspended || m.other.suspended) return back("login", { err: SUSPENDED }, 403);
    await mergeAccounts(env, a.user.id, m.other.id, m.id);
    const u = await loadUser(env, a.user.id);
    return redirect303("/account/login?saved=merged", [clearMergeCookie, ...(u ? [loginCookie(u)] : [])]);
  }
  if (action === "profile") {
    const u = a.user;
    // A field left out of the form keeps its value.
    const field = (k: string, now: string) => {
      const v = form.get(k);
      return typeof v === "string" ? v : now;
    };
    const draft = { name: field("name", u.displayName), status: field("status", u.status ?? ""), website: field("website", u.website ?? "") };
    const fail = (err: string, code = 400) => back("profile", { err, draft }, code);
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
  if (action === "notifications") {
    // Without an address the form has no emails part. The switch's "1" comes after the form's own "0".
    const on = form.getAll("on").at(-1)?.toString();
    const ok = await saveNotifyChoice(env, a.user.id, {
      types: form.getAll("type").map(String),
      shown: TYPES.map(([k]) => k).filter((k) => k !== "asks" || form.has("asks")),
      ...(on === undefined ? {} : { email: { to: on === "1" ? (form.get("to")?.toString() ?? "") : null, every: Number(form.get("every")?.toString() || NaN) } }),
    });
    if (!ok) return back("notifications", { err: "Couldn’t save that. Try again." }, 400);
    return redirect303("/account/notifications?saved=notifications");
  }
  if (action === "photo-remove") {
    await removePhoto(env, a.user.id);
    return withCookie("photo-removed");
  }
  if (action === "name-reset") {
    await setCustomName(env, a.user.id, null);
    return withCookie("name-reset");
  }
  return back("profile", { err: "Unknown action." }, 400);
}

export async function handleAccount(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method === "POST") return url.pathname === PAPERS ? papersPost(env, req, url) : accountPost(env, req);
  if (req.method !== "GET" && req.method !== "HEAD") return messagePage(env, 405, "Method not allowed", html`<p>Use the forms on this page.</p>`, NO_STORE);
  const a = await currentUser(env, req);
  // Logging in happens on /account, which keeps where the person was headed.
  if (!a && url.pathname !== "/account") return redirect303(`/account?next=${encodeURIComponent(url.pathname === "/account/merge" ? "/account/login" : url.pathname)}`);
  if (!a) {
    const res = logInPage(env, url);
    // The session expired (or was revoked) but the navbar's display cookie remains: clear it.
    if (req.headers.get("cookie")?.includes(`${LOGIN_COOKIE}=`)) res.headers.append("set-cookie", `${LOGIN_COOKIE}=; Path=/; Max-Age=0; Secure; SameSite=Lax`);
    return res;
  }
  if (url.pathname === "/account/merge") {
    const m = await pendingMerge(env, req, a.user.id);
    return m ? mergePage(env, a, m) : redirect303("/account/login");
  }
  const section = SECTIONS.find((s) => s.path === url.pathname)!;
  // A section this account doesn't have (the maintainers' one, say).
  if (!section.show(a.user) && section.key !== "profile") return redirect303("/account");
  const notice = section.key === "papers" ? PAPERS_NOTICES[url.searchParams.get("n") ?? ""] : { ok: SAVED[url.searchParams.get("saved") ?? ""] };
  return accountPage(env, a, url, section.key, notice ?? {});
}
