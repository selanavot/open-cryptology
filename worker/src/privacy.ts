import type { Env } from "./db";
import { html } from "./html";
import { page } from "./layout";
import { pageTitle } from "./ui";

/** /privacy: what the site stores. Keep it in step with auth.ts and docs/ACCOUNTS.md. */
export function privacyPage(env: Env): Response {
  return page(env, {
    title: "Privacy",
    description: `What ${env.SITE_NAME} stores about you.`,
    canonical: "https://opencryptology.org/privacy",
    cache: "public, max-age=3600",
    width: "narrow",
    body: html`<article class="tou">
  ${pageTitle("Privacy")}
  <p>${env.SITE_NAME} is a non-commercial site run by one person. It keeps as little about you as it
  can, and it doesn't sell or share anything with advertisers.</p>

  <h2>Reading the site</h2>
  <p>You don't need an account to read or download papers. The site uses Cloudflare Web Analytics,
  which counts page views without cookies, and Cloudflare (our host) keeps its usual short-lived
  request logs. We also keep a record of each request for about three months: the address you
  asked for (including search terms), your IP address, network and approximate location, your
  browser's user-agent and language, the page that linked you here, and, if you are signed in, the
  name shown on your account. We use it to understand how the site is used, by people and by the AI
  assistants they send, and to tell readers from crawlers. An AI agent (Claude, by Anthropic) also
  reads these records to find problems with the site. Counts of each paper's reads are
  public; the addresses behind them are not.</p>
  <p>If part of a page fails in your browser, it may tell us: the page, the error, your browser's user-agent and a
  salted hash of your IP address, kept for about a month.</p>

  <h2>Accounts</h2>
  <p>You sign in with GitHub, Google or ORCID. We never see your password, and we don't keep the
  access the sign-in grants: it is used only while you sign in, to read who you are. For each sign-in we keep:</p>
  <ul>
    <li><strong>GitHub:</strong> your account's id, username, name, profile photo link and primary email address.</li>
    <li><strong>Google:</strong> your account's id, name, profile photo link and email address.</li>
    <li><strong>ORCID:</strong> your ORCID iD, name and email address if your ORCID record makes it public.</li>
  </ul>
  <p>Your email addresses are shown only to you, on your account page, and to the maintainers when you ask to be linked to a paper.
  We use one of them to email you about new notifications; you choose how often, or turn that off, in your <a href="/account/notifications">settings</a>.</p>
  <p>If someone invites you to an organization, we keep the address they typed until you join, they cancel, or the invite is a week old.</p>
  <p>If you sign in with ORCID, we read your record's public works to link you to your papers. Which
  papers you're linked to, and how, is public; requests to the maintainers and their notes are not.</p>
  <p>Your name here comes from those accounts unless you set your own, and we keep when you joined.
  Your name and log-in methods are shown next to what you post (your Google domain only if it isn't
  a personal one like gmail.com). Profile photos are loaded from GitHub or Google when shown; we
  don't keep copies. A photo, status or website you add on your account page is public on your
  profile; we strip a photo's metadata and keep it until you remove it or delete your account.</p>

  <h2>Original manuscripts</h2>
  <p>What you post is public right away, with your name and photo shown as the uploader, and it stays
  public as described in the <a href="/terms">terms</a>. We keep each version you post, with when you posted
  it.</p>
  <p>Authors' ORCID iDs are shown with their names; their emails are never shown.</p>

  <h2>Comments</h2>
  <p>Comments are public right away, with your name and photo, and we keep when you posted and last
  edited them. Editing replaces the text, and earlier versions stay public in the comment's edit history.
  Deleting a comment erases its text and earlier versions; maintainers can hide one instead, keeping the text.
  A report keeps who sent it and a copy of what was reported. Votes on comments are kept with your account so you can change them; pages
  show only the totals, never who voted, and your votes are deleted with your account.
  If you ask a bot to scan a paper, we keep that you asked; nobody else sees that it was you, the bot and the people who run it included.
  If you post as your organization or its bot, we keep that you did; only maintainers see it.
  What you follow and your notifications are private too, and are deleted with your account.</p>

  <h2>Cookies</h2>
  <p>Only when you sign in: a session cookie that keeps you signed in, a cookie with your display name
  so pages can show it, and a short-lived cookie during sign-in itself. We store only a hash of the
  session. Sessions end after 30 days without use, and after 180 days at most. There are no
  tracking or advertising cookies.</p>

  <h2>Contact form and uploads</h2>
  <p>Messages sent with the contact form are emailed to the maintainers and their team chat, with your
  email address if you choose to give one. The form uses Cloudflare Turnstile to block spam. Reports agents send to
  /api/feedback are emailed the same way. For paper uploads we keep a
  salted hash of your IP address to limit abuse, never the address itself.</p>

  <h2>Deleting your account</h2>
  <p>You can delete your account in its <a href="/account/login">settings</a>. That removes your sign-ins
  and sessions right away. What you posted stays, credited to “deleted user”.</p>

  <p>Questions: use the <a href="/contact">contact form</a>.</p>
  <p class="text-muted small">Last updated 22 December 2026.</p>
</article>`,
  });
}
