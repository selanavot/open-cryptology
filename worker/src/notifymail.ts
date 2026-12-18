// Emails about notifications (notifications.ts). A new one is emailed within minutes; after an email
// the person gets no other for a while (a day, unless they choose otherwise in their settings), and then
// one only if something is still unread. To everyone with an email on a log-in method, until they
// turn it off there or with the link in the email. Sent by Cloudflare Email Sending (the MAILER
// binding) from NOTIFY_FROM; without that variable nothing is sent. docs/NOTIFICATIONS.md.
//
//   sendDue()                      every five minutes (MAIL_CRON, index.ts), after notify.ts
//   /notifications/email?key=      turn the emails off, or on again, without logging in. POST also
//                                  takes a mail app's one-click unsubscribe (RFC 8058)
//
// The key is the person's own (users.email_key) and is in every link of their emails. All it does is
// this switch, and leading on from a notification's link (/notifications/<id>?key=) when signed out.
import { randomId } from "./auth";
import type { Env } from "./db";
import { OWN_SQL } from "./follows";
import { html, type Html } from "./html";
import { messagePage, page } from "./layout";
import { providerButton } from "./login";
import { describe, groupsOf } from "./notifications";
import { pageTitle } from "./ui";

export const MAIL_CRON = "*/5 * * * *";
/** A notification waits this long for its email: a burst of them is one email, and one the person
 *  is looking at is read first. */
const SETTLE_MS = 5 * 60_000;
/** How long after an email the next may go, in minutes: the choices in the settings. */
export const EVERY: [number, string][] = [
  [0, "Right away"],
  [60, "At most once an hour"],
  [1440, "At most once a day"],
  [10080, "At most once a week"],
];
const DEFAULT_EVERY = 1440;
/** What an email can be about; a person can leave any out. Each notification is one of the first
 *  three; "bots" leaves out whatever a bot did. */
export const TYPES: [EmailType, string][] = [
  ["you", "Replies and mentions"],
  ["papers", "Your papers"],
  ["following", "Papers and conversations you follow"],
  ["bots", "Include comments from bots"],
];
export type EmailType = "you" | "papers" | "following" | "bots";
/** Older than this, it isn't news (longer than the longest wait). */
const MAX_AGE_MS = 8 * 86400_000;
const PER_RUN = 200; // people; the next run takes the rest
const IN_EMAIL = 20; // entries; the rest are a link
const GIVE_UP = 3; // failures in a row: it isn't the address

/** Waiting for an email. (Not the end of a scan: the person asked for it and is likely watching.)
 *  The partial index notifications_to_email has the same condition. */
const PENDING = "read_at IS NULL AND emailed_at IS NULL AND kind <> 'scan'";

// ---------------------------------------------------------------------------------------------
// the person's choices

export interface EmailChoice {
  /** Their log-in methods' emails, the first method's first. */
  addresses: string[];
  /** Where emails go; null when they are off, or there is no address. */
  to: string | null;
  /** Minutes after an email before the next. */
  every: number;
  /** What they left out. */
  skip: Set<EmailType>;
}

export async function emailChoice(env: Env, userId: string): Promise<EmailChoice> {
  const [u, e] = await env.DB.batch([
    env.DB.prepare("SELECT email_off_at, email_to, email_every, email_skip FROM users WHERE id = ?1").bind(userId),
    env.DB.prepare(
      `SELECT e.email FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.provider_user_id = i.provider_user_id
        WHERE i.user_id = ?1 GROUP BY e.email ORDER BY MIN(i.created_at), e.email`,
    ).bind(userId),
  ]);
  const row = (u.results as { email_off_at: string | null; email_to: string | null; email_every: number | null; email_skip: string | null }[])[0];
  const addresses = (e.results as { email: string }[]).map((x) => x.email);
  // An address they chose may since have gone from their log-in method.
  const chosen = addresses.includes(row?.email_to ?? "") ? row.email_to : (addresses[0] ?? null);
  const every = EVERY.some(([m]) => m === row?.email_every) ? row.email_every! : DEFAULT_EVERY;
  const skip = new Set((row?.email_skip ?? "").split(" ").filter((t): t is EmailType => TYPES.some(([k]) => k === t)));
  return { addresses, to: row && !row.email_off_at ? chosen : null, every, skip };
}

/** For someone with no email on a log-in method, beside their notifications: how to get them by
 *  email. Google always gives an address. "" for everyone else. */
export async function emailInvite(env: Env, userId: string, next: string): Promise<Html | ""> {
  if ((await emailChoice(env, userId)).addresses.length) return "";
  return providerButton(env, "google", next, true, "author-claim nt-invite", html`<strong>Get notifications by email</strong> <span>Connect Google</span>`) ?? "";
}

/** Whether any of the account's log-in methods has an email. */
export const hasEmail = async (env: Env, userId: string): Promise<boolean> =>
  !!(await env.DB.prepare(
    "SELECT 1 FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.provider_user_id = i.provider_user_id WHERE i.user_id = ?1 LIMIT 1",
  )
    .bind(userId)
    .first());

/** Turn the emails off, or on. Turning them on starts from now: what is unread already isn't sent. */
export async function setEmails(env: Env, userId: string, on: boolean): Promise<void> {
  if (!on) {
    await env.DB.prepare("UPDATE users SET email_off_at = COALESCE(email_off_at, ?2) WHERE id = ?1").bind(userId, new Date().toISOString()).run();
    return;
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE notifications SET emailed_at = at WHERE user_id = ?1 AND ${PENDING} AND (SELECT email_off_at FROM users WHERE id = ?1) IS NOT NULL`).bind(userId),
    env.DB.prepare("UPDATE users SET email_off_at = NULL WHERE id = ?1").bind(userId),
  ]);
}

/** Save the choices in the settings. `to` null: no emails. False when `to` isn't one of the account's
 *  addresses, or `every` isn't one of the choices. */
export async function saveEmailChoice(env: Env, userId: string, c: { to: string | null; every: number; types: string[] }): Promise<boolean> {
  if (!EVERY.some(([m]) => m === c.every)) return false;
  if (c.to !== null && !(await emailChoice(env, userId)).addresses.includes(c.to)) return false;
  const skip = TYPES.map(([k]) => k).filter((k) => !c.types.includes(k)).join(" ");
  await setEmails(env, userId, c.to !== null);
  await env.DB.prepare("UPDATE users SET email_every = ?2, email_skip = ?3, email_to = COALESCE(?4, email_to) WHERE id = ?1").bind(userId, c.every, skip || null, c.to).run();
  return true;
}

/** Whose key it is (after merges), or null. */
export async function keyOwner(env: Env, key: string | null): Promise<string | null> {
  if (!key || !/^[a-z0-9]{20,40}$/.test(key)) return null;
  const r = await env.DB.prepare(
    "SELECT e.id FROM users u JOIN users e ON e.id = COALESCE(u.merged_into, u.id) WHERE u.email_key = ?1 AND e.deleted_at IS NULL",
  )
    .bind(key)
    .first<{ id: string }>();
  return r?.id ?? null;
}

async function keyOf(env: Env, userId: string): Promise<string> {
  const r = await env.DB.prepare("UPDATE users SET email_key = COALESCE(email_key, ?2) WHERE id = ?1 RETURNING email_key").bind(userId, randomId(32)).first<{ email_key: string }>();
  return r!.email_key;
}

// ---------------------------------------------------------------------------------------------
// the email

interface Mail {
  subject: string;
  text: string;
  html: string;
}

/** A title on one line, simple math without its dollar signs: nothing typesets an email. */
const plain = (s: string): string => s.replace(/\s+/g, " ").replace(/\$([^$\\]+)\$/g, "$1");

/** The email about these notifications (ids), or null when none is there to show any more. It says
 *  what it is first, then one entry each: what happened (the link), which paper, and what else is
 *  new in that conversation. As plain as an email gets: no styles. */
export async function digest(env: Env, origin: string, userId: string, ids: number[], key: string): Promise<Mail | null> {
  const groups = await groupsOf(env, userId, "AND n.id IN (SELECT value FROM json_each(?4))", [JSON.stringify(ids)], ids.length);
  if (!groups.length) return null;
  // What is said to the person first: it also makes the subject.
  const rank = (k: string) => (k === "mention" ? 0 : k === "reply_you" ? 1 : 2);
  groups.sort((a, b) => rank(a.kind) - rank(b.kind));
  const own = new Set(
    (
      await env.DB.prepare(`SELECT target FROM (${OWN_SQL(1)}) WHERE target IN (SELECT value FROM json_each(?2))`)
        .bind(userId, JSON.stringify([...new Set(groups.map((g) => g.target))]))
        .all<{ target: string }>()
    ).results.map((r) => r.target),
  );
  const items = (await describe(env, groups)).map((d, i) => {
    const g = groups[i];
    const did = `${d.who ? `${d.who}${d.bot ? " (bot)" : ""} ` : ""}${d.did}`;
    // With a conversation's title: "Bob posted a comment: “Title”", "Eve replied in “Title”".
    const title = d.paper === null ? null : plain(d.subject);
    const paper = plain(d.paper ?? d.subject);
    return {
      did,
      what: title === null ? did : `${did}${g.kind === "post" || g.kind === "state" ? ":" : " in"} “${title}”`,
      alone: title === null ? `${did}: ${paper}` : null,
      paper: `${own.has(g.target) ? "Your paper" : "Paper"}: ${paper}`,
      more: d.extra ? `${d.extra} more new in this conversation` : null,
      href: `${origin}/notifications/${g.id}?key=${key}`,
    };
  });
  const shown = items.slice(0, IN_EMAIL);
  const rest = items.length - shown.length;
  const all = `${origin}/notifications`;
  const off = `${origin}/notifications/email?key=${key}`;
  const intro = `New for you on ${env.SITE_NAME}:`;
  const why = `You get these emails because you have an account on ${env.SITE_NAME}.`;
  const others = items.length - 1;
  return {
    subject: others ? `${items[0].did}, and ${others} more ${others === 1 ? "notification" : "notifications"}` : (items[0].alone ?? items[0].what),
    text: [
      intro,
      "",
      ...shown.map((x) => `${x.what}\n${x.paper}\n${x.more ? `${x.more}\n` : ""}${x.href}\n`),
      ...(rest ? [`And ${rest} more.\n`] : []),
      "-- ",
      why,
      `All notifications: ${all}`,
      `Turn off or change these emails: ${off}`,
      "",
    ].join("\n"),
    html: html`<p>${intro}</p>
${shown.map(
  (x) => html`<p><a href="${x.href}">${x.what}</a><br>${x.paper}${x.more ? html`<br>${x.more}` : ""}</p>
`,
)}${rest ? html`<p>And ${rest} more.</p>
` : ""}<hr>
<p>${why}<br><a href="${all}">All notifications</a> · <a href="${off}">Turn off or change these emails</a></p>`.value,
  };
}

// ---------------------------------------------------------------------------------------------
// sending

/** Not the sender's fault, and no better later: an address that bounces or doesn't want our mail. */
const BAD_ADDRESS = new Set(["E_RECIPIENT_SUPPRESSED", "E_DELIVERY_FAILED", "E_VALIDATION_ERROR"]);

/** Which of these notifications (ids) the person wants emails about. */
async function wanted(env: Env, userId: string, ids: number[], skip: Set<EmailType>): Promise<number[]> {
  if (!skip.size) return ids;
  const { results } = await env.DB.prepare(
    `SELECT n.id, n.kind, n.data, n.target IN (${OWN_SQL(1)}) AS own, COALESCE((SELECT bot_bio IS NOT NULL FROM users WHERE id = n.actor), 0) AS bot
       FROM notifications n WHERE n.user_id = ?1 AND n.id IN (SELECT value FROM json_each(?2))`,
  )
    .bind(userId, JSON.stringify(ids))
    .all<{ id: number; kind: string; data: string | null; own: number; bot: number }>();
  return results
    .filter((n) => {
      // Said to the person, on a paper of theirs, or on something they follow.
      const toThem = n.kind === "reply_you" || n.kind === "mention" || n.kind === "author" || (n.kind === "state" && !!(JSON.parse(n.data ?? "{}") as { yours?: boolean }).yours);
      const type: EmailType = toThem ? "you" : n.own ? "papers" : "following";
      return !skip.has(type) && !(n.bot && skip.has("bots"));
    })
    .map((n) => n.id);
}

/** Email everyone who is due one: something new is unread, and their last email is long enough ago.
 *  Returns how many were sent. */
export async function sendDue(env: Env, now = Date.now()): Promise<number> {
  if (!env.MAILER || !env.NOTIFY_FROM || !env.SITE_URL) return 0;
  const at = new Date(now).toISOString();
  const settled = new Date(now - SETTLE_MS).toISOString();
  // Too old to be news: off the list.
  await env.DB.prepare(`UPDATE notifications SET emailed_at = at WHERE ${PENDING} AND at < ?1`).bind(new Date(now - MAX_AGE_MS).toISOString()).run();
  const { results } = await env.DB.prepare(
    `SELECT u.id FROM users u
      WHERE u.id IN (SELECT user_id FROM notifications WHERE ${PENDING} AND at < ?1)
        AND u.email_off_at IS NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL
        AND (u.email_sent_at IS NULL OR u.email_sent_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '-' || COALESCE(u.email_every, ${DEFAULT_EVERY}) || ' minutes'))
        AND EXISTS (SELECT 1 FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.provider_user_id = i.provider_user_id WHERE i.user_id = u.id)
      LIMIT ?3`,
  )
    .bind(settled, at, PER_RUN)
    .all<{ id: string }>();
  let sent = 0;
  let failed = 0;
  for (const { id } of results) {
    const { to, skip } = await emailChoice(env, id);
    if (!to) continue;
    // Taken before the email is sent, so a run that overlaps or dies can't send them twice.
    const ids = (await env.DB.prepare(`UPDATE notifications SET emailed_at = ?2 WHERE user_id = ?1 AND ${PENDING} AND at < ?3 RETURNING id`).bind(id, at, settled).all<{ id: number }>()).results.map(
      (r) => r.id,
    );
    if (!ids.length) continue;
    try {
      const key = await keyOf(env, id);
      const about = await wanted(env, id, ids, skip);
      const mail = about.length ? await digest(env, env.SITE_URL, id, about, key) : null;
      if (!mail) continue;
      await env.MAILER.send({
        from: { name: env.SITE_NAME, email: env.NOTIFY_FROM },
        to,
        ...(env.CONTACT_FROM ? { replyTo: env.CONTACT_FROM } : {}),
        ...mail,
        headers: {
          "List-Unsubscribe": `<${env.SITE_URL}/notifications/email?key=${key}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          "Auto-Submitted": "auto-generated",
        },
      });
      await env.DB.prepare("UPDATE users SET email_sent_at = ?2 WHERE id = ?1").bind(id, at).run();
      sent++;
      failed = 0;
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      // Never the address: logs are kept.
      console.error("notification email failed", id, code || (e instanceof Error ? e.message : String(e)));
      if (BAD_ADDRESS.has(code)) continue;
      // Try again next time; stop now if it keeps failing (a limit, or our own setup).
      await env.DB.prepare("UPDATE notifications SET emailed_at = NULL WHERE user_id = ?1 AND emailed_at = ?2 AND id IN (SELECT value FROM json_each(?3))").bind(id, at, JSON.stringify(ids)).run();
      if (++failed >= GIVE_UP) break;
    }
  }
  return sent;
}

// ---------------------------------------------------------------------------------------------
// the link in the email

export async function handleEmailPage(req: Request, env: Env, url: URL): Promise<Response> {
  const key = url.searchParams.get("key");
  const id = await keyOwner(env, key);
  // Without a key: the same choice, on the account page.
  if (!key && req.method !== "POST") return new Response(null, { status: 303, headers: { location: "/account/notifications", "cache-control": "no-store" } });
  const NO_STORE = { cache: "no-store", noindex: true } as const;
  if (!id) return messagePage(env, 404, "That link doesn’t work", html`<p>Turn the emails off in your <a href="/account/notifications">settings</a>.</p>`, NO_STORE);
  if (req.method === "POST") {
    // A mail app's one click sends List-Unsubscribe=One-Click; the button here sends on=0 or on=1.
    const f = await req.formData().catch(() => new FormData());
    await setEmails(env, id, f.get("on") === "1");
  }
  // Only the button changes it: some mail systems open every link in an email.
  const on = !(await env.DB.prepare("SELECT email_off_at FROM users WHERE id = ?1").bind(id).first<{ email_off_at: string | null }>())?.email_off_at;
  const button = (v: 0 | 1, label: string): Html =>
    html`<form method="post" action="/notifications/email?key=${key}"><input type="hidden" name="on" value="${v}"><button class="btn btn-outline-dark">${label}</button></form>`;
  return page(env, {
    title: "Email notifications",
    ...NO_STORE,
    width: "narrow",
    body: html`${pageTitle("Email notifications")}
${on ? html`<p>You get emails about new notifications.</p>${button(0, "Turn them off")}` : html`<p>Email notifications are off.</p>${button(1, "Turn them back on")}`}
<p class="mt-3"><a href="/account/notifications">Change how often, or what about</a></p>`,
  });
}
