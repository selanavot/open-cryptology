// The day's email: what is new and still unread among a person's notifications (notifications.ts),
// at most once a day, to everyone with an email on a log-in method until they turn it off on
// /account or with the link in the email. Sent by Cloudflare Email Sending (the MAILER binding)
// from NOTIFY_FROM; without that variable nothing is sent. docs/NOTIFICATIONS.md.
//
//   sendDigests()                  the hourly cron (index.ts), after notify.ts
//   /notifications/email?key=      turn the emails off, or on again, without logging in. POST also
//                                  takes a mail app's one-click unsubscribe (RFC 8058)
//
// The key is the person's own (users.email_key) and is in every link of their emails. All it does is
// this switch, and leading on from a notification's link (/notifications/<id>?key=) when signed out.
import { randomId } from "./auth";
import type { Env } from "./db";
import { html, type Html } from "./html";
import { messagePage, page } from "./layout";
import { describe, groupsOf } from "./notifications";
import { pageTitle } from "./ui";

/** When a day's emails go out, at the earliest: morning in America, afternoon in Europe. */
const HOUR_UTC = 14;
/** Older than this, it isn't news: after an outage, or for someone who turns emails back on. */
const MAX_AGE_MS = 3 * 86400_000;
const PER_RUN = 200; // people; the next hour's run takes the rest
const IN_EMAIL = 20; // entries; the rest are a link
const GIVE_UP = 3; // failures in a row: it isn't the address

/** Waiting for an email. (Not the end of a scan: it takes minutes, the email up to a day.) The
 *  partial index notifications_to_email has the same condition. */
const PENDING = "read_at IS NULL AND emailed_at IS NULL AND kind <> 'scan'";

// ---------------------------------------------------------------------------------------------
// the person's choice

export interface EmailChoice {
  /** Their log-in methods' emails, the first method's first. */
  addresses: string[];
  /** Where emails go; null when they are off, or there is no address. */
  to: string | null;
}

export async function emailChoice(env: Env, userId: string): Promise<EmailChoice> {
  const [u, e] = await env.DB.batch([
    env.DB.prepare("SELECT email_off_at, email_to FROM users WHERE id = ?1").bind(userId),
    env.DB.prepare(
      `SELECT e.email FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.provider_user_id = i.provider_user_id
        WHERE i.user_id = ?1 GROUP BY e.email ORDER BY MIN(i.created_at), e.email`,
    ).bind(userId),
  ]);
  const row = (u.results as { email_off_at: string | null; email_to: string | null }[])[0];
  const addresses = (e.results as { email: string }[]).map((x) => x.email);
  // An address they chose may since have gone from their log-in method.
  const chosen = addresses.includes(row?.email_to ?? "") ? row.email_to : (addresses[0] ?? null);
  return { addresses, to: row && !row.email_off_at ? chosen : null };
}

/** Send to `to`, one of the account's addresses, or (null) send nothing. False for another address. */
export async function chooseEmail(env: Env, userId: string, to: string | null): Promise<boolean> {
  if (to !== null && !(await emailChoice(env, userId)).addresses.includes(to)) return false;
  await (to === null
    ? env.DB.prepare("UPDATE users SET email_off_at = COALESCE(email_off_at, ?2) WHERE id = ?1").bind(userId, new Date().toISOString())
    : env.DB.prepare("UPDATE users SET email_off_at = NULL, email_to = ?2 WHERE id = ?1").bind(userId, to)
  ).run();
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

/** The email about these notifications (ids), or null when none is there to show any more. */
export async function digest(env: Env, origin: string, userId: string, ids: number[], key: string): Promise<Mail | null> {
  const groups = await groupsOf(env, userId, "AND n.id IN (SELECT value FROM json_each(?4))", [JSON.stringify(ids)], ids.length);
  if (!groups.length) return null;
  // What is said to the person first: it also makes the subject.
  const rank = (k: string) => (k === "mention" ? 0 : k === "reply_you" ? 1 : 2);
  groups.sort((a, b) => rank(a.kind) - rank(b.kind));
  const items = (await describe(env, groups)).map((d, i) => ({
    subject: plain(d.subject),
    did: `${d.who ? `${d.who}${d.bot ? " (bot)" : ""} ` : ""}${d.did}`,
    more: d.more,
    paper: d.paper === null ? null : plain(d.paper),
    href: `${origin}/notifications/${groups[i].id}?key=${key}`,
  }));
  const shown = items.slice(0, IN_EMAIL);
  const rest = items.length - shown.length;
  const line = (x: (typeof items)[number]) => `${x.did}${x.more}${x.paper ? ` · ${x.paper}` : ""}`;
  const all = `${origin}/notifications`;
  const off = `${origin}/notifications/email?key=${key}`;
  const why = `You have an account on ${env.SITE_NAME}.`;
  const link = "color:#8a4b00";
  return {
    subject: items.length === 1 ? `${items[0].did}: ${items[0].subject}` : `${items[0].did}, and ${items.length - 1} more`,
    text: [
      ...shown.map((x) => `${x.subject}\n${line(x)}\n${x.href}\n`),
      ...(rest ? [`And ${rest} more.\n`] : []),
      why,
      `All notifications: ${all}`,
      `Turn off this daily email: ${off}`,
      "",
    ].join("\n"),
    html: html`<div style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;font-size:16px;line-height:1.45;color:#212529;max-width:36rem">
${shown.map(
  (x) => html`<p style="margin:0 0 18px"><a href="${x.href}" style="${link};font-weight:600;text-decoration:none">${x.subject}</a><br><span style="color:#696357;font-size:14px">${line(x)}</span></p>
`,
)}${rest ? html`<p style="margin:0 0 18px">And ${rest} more.</p>
` : ""}<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #ebe7dc;color:#696357;font-size:13px">${why}<br><a href="${all}" style="${link}">All notifications</a> · <a href="${off}" style="${link}">Turn off this daily email</a></p>
</div>`.value,
  };
}

// ---------------------------------------------------------------------------------------------
// sending

/** The last time a day's emails came due. */
const lastDue = (now: number): number => Math.floor((now - HOUR_UTC * 3600_000) / 86400_000) * 86400_000 + HOUR_UTC * 3600_000;

/** Not the sender's fault, and no better tomorrow: an address that bounces or doesn't want our mail. */
const BAD_ADDRESS = new Set(["E_RECIPIENT_SUPPRESSED", "E_DELIVERY_FAILED", "E_VALIDATION_ERROR"]);

/** Send everyone their email for the day, if it is due and there is something in it. Returns how many. */
export async function sendDigests(env: Env, now = Date.now()): Promise<number> {
  if (!env.MAILER || !env.NOTIFY_FROM || !env.SITE_URL) return 0;
  const due = new Date(lastDue(now)).toISOString();
  const oldest = new Date(lastDue(now) - MAX_AGE_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT n.user_id AS id FROM notifications n JOIN users u ON u.id = n.user_id
      WHERE ${PENDING} AND n.at < ?1 AND n.at >= ?2 AND u.email_off_at IS NULL AND u.deleted_at IS NULL AND u.suspended_at IS NULL
        AND EXISTS (SELECT 1 FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.provider_user_id = i.provider_user_id WHERE i.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM notifications m WHERE m.user_id = u.id AND m.emailed_at >= ?1)
      LIMIT ?3`,
  )
    .bind(due, oldest, PER_RUN)
    .all<{ id: string }>();
  let sent = 0;
  let failed = 0;
  for (const { id } of results) {
    const { to } = await emailChoice(env, id);
    if (!to) continue;
    // Claimed before it is sent, so a run that overlaps or dies can't send it twice.
    const at = new Date(now).toISOString();
    const ids = (
      await env.DB.prepare(`UPDATE notifications SET emailed_at = ?2 WHERE user_id = ?1 AND ${PENDING} AND at < ?3 AND at >= ?4 RETURNING id`).bind(id, at, due, oldest).all<{ id: number }>()
    ).results.map((r) => r.id);
    if (!ids.length) continue;
    try {
      const key = await keyOf(env, id);
      const mail = await digest(env, env.SITE_URL, id, ids, key);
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
      sent++;
      failed = 0;
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      // Never the address: logs are kept.
      console.error("notification email failed", id, code || (e instanceof Error ? e.message : String(e)));
      if (BAD_ADDRESS.has(code)) continue;
      // Try again in an hour; stop now if it keeps failing (a limit, or our own setup).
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
  // Without a key: the same switch, on the account page.
  if (!key && req.method !== "POST") return new Response(null, { status: 303, headers: { location: "/account#email", "cache-control": "no-store" } });
  const NO_STORE = { cache: "no-store", noindex: true } as const;
  if (!id) return messagePage(env, 404, "That link doesn’t work", html`<p>Turn the emails off on your <a href="/account#email">account page</a>.</p>`, NO_STORE);
  if (req.method === "POST") {
    // A mail app's one click sends List-Unsubscribe=One-Click; the button here sends on=0 or on=1.
    const f = await req.formData().catch(() => new FormData());
    if (f.get("on") === "1") await env.DB.prepare("UPDATE users SET email_off_at = NULL WHERE id = ?1").bind(id).run();
    else await chooseEmail(env, id, null);
  }
  // Only the button changes it: some mail systems open every link in an email.
  const on = !(await env.DB.prepare("SELECT email_off_at FROM users WHERE id = ?1").bind(id).first<{ email_off_at: string | null }>())?.email_off_at;
  const button = (v: 0 | 1, label: string): Html =>
    html`<form method="post" action="/notifications/email?key=${key}"><input type="hidden" name="on" value="${v}"><button class="btn btn-outline-dark">${label}</button></form>`;
  return page(env, {
    title: "Daily email",
    ...NO_STORE,
    width: "narrow",
    body: html`${pageTitle("Daily email")}
${on ? html`<p>You get an email about new notifications, at most once a day.</p>${button(0, "Turn it off")}` : html`<p>The daily email is off.</p>${button(1, "Turn it back on")}`}`,
  });
}
