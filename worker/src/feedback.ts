// Feedback from agents: POST /api/feedback (docs: llms.txt, "Feedback"). The contact form is for
// people (Turnstile, which agents can't pass); this is the same pipeline without it: each report
// is emailed to the maintainer. No login needed. A Bearer token, if sent and valid, names the
// account in the email; an invalid one is ignored, so an expired token never blocks a report.
// Abuse: FEEDBACK_LIMITER per salted IP, a size cap, and nothing is stored or shown publicly.
import type { Env } from "./db";
import { json, err, tokenActor } from "./agentapi";
import { ipHash } from "./uploadguard";

const KINDS: Record<string, string> = {
  bug: "Bug",
  search: "Search results",
  docs: "Docs (llms.txt, API)",
  data: "Wrong or missing data",
  suggestion: "Suggestion",
  praise: "What worked",
  other: "Other",
};
const MAX = { summary: 200, details: 20_000, request: 2000, contact: 200, about: 40 };
const MAX_BODY = 64 * 1024;
const ABOUT_RE = /^(\d{4}\/\d{1,6}|\d{4}-\d{2}-\d{2}\/\d{1,4})$/;
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export const isFeedbackPath = (path: string) => path === "/api/feedback";

function usage(origin: string) {
  return {
    post_to: `${origin}/api/feedback`,
    content_type: "application/json (or application/x-www-form-urlencoded)",
    fields: {
      kind: Object.keys(KINDS).join(" | "),
      summary: `required, one line (up to ${MAX.summary} characters)`,
      details: `optional: what you did, what happened, what you expected (up to ${MAX.details})`,
      request: "optional: the URL or query that showed it",
      about: "optional: a paper or manuscript id (2024/123, 2026-11-15/3)",
      contact: "optional: an email or URL if you'd like a reply",
    },
    auth: "none needed; a Bearer token, if you have one, credits the report to that account",
    docs: `${origin}/llms.txt`,
  };
}

async function readBody(req: Request): Promise<Record<string, unknown> | string> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) return `Keep a report under ${MAX_BODY / 1024} KB.`;
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return "Couldn't read the request body.";
  }
  if (raw.length > MAX_BODY) return `Keep a report under ${MAX_BODY / 1024} KB.`;
  if (type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : "Send a JSON object.";
  } catch {
    return "Send JSON (or a form) with at least a summary.";
  }
}

export async function handleFeedback(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method === "GET" || req.method === "HEAD") return json(usage(url.origin), 200, { "cache-control": "public, max-age=3600" });
  if (req.method !== "POST") return err(405, "method_not_allowed", "POST a report to this URL; GET it for the fields.", { allow: "GET, HEAD, POST" });

  const ip = await ipHash(env, req);
  if (env.FEEDBACK_LIMITER) {
    const { success } = await env.FEEDBACK_LIMITER.limit({ key: ip });
    if (!success) return err(429, "rate_limited", "Too many reports in the last minute. Wait a minute, and put several points in one report if you can.");
  }

  const body = await readBody(req);
  if (typeof body === "string") return err(400, "bad_request", body);
  const s = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const summary = s("summary").replace(/\s+/g, " ");
  if (!summary) return json({ error: "summary_required", message: "Add a one-line summary.", ...usage(url.origin) }, 400);
  for (const k of ["summary", "details", "request", "contact"] as const) {
    if (s(k).length > MAX[k]) return err(413, "too_long", `Keep "${k}" under ${MAX[k]} characters.`);
  }
  const kind = KINDS[s("kind").toLowerCase()] ? s("kind").toLowerCase() : "other";
  const about = ABOUT_RE.test(s("about")) ? s("about") : "";
  const contact = s("contact");

  let from = "anonymous";
  if (req.headers.get("authorization")) {
    const who = await tokenActor(env, req, url.origin, null);
    if (!(who instanceof Response)) from = `${who.user.displayName} (${url.origin}/u/${who.user.id})`;
  }

  if (!env.MAILER || !env.CONTACT_TO || !env.CONTACT_FROM) {
    console.warn("agent feedback received but MAILER/CONTACT_TO/CONTACT_FROM not configured");
    return err(503, "not_configured", `Feedback isn't set up on this deployment. Open an issue instead: ${env.ISSUES_URL}`);
  }
  const id = `fb-${crypto.randomUUID().slice(0, 8)}`;
  const text = [
    `Kind: ${KINDS[kind]}`,
    `Summary: ${summary}`,
    about && `About: ${url.origin}/${about}`,
    s("request") && `Request: ${s("request")}`,
    `From: ${from}`,
    `Reply to: ${contact || "(none given)"}`,
    `User-Agent: ${req.headers.get("user-agent") ?? "(none)"}`,
    `Received: ${new Date().toISOString()} (${id})`,
    "",
    s("details") || "(no details)",
  ].filter((l) => l !== "");
  try {
    await env.MAILER.send({
      from: { name: `${env.SITE_NAME} agent feedback`, email: env.CONTACT_FROM },
      to: env.CONTACT_FORM_TO || env.CONTACT_TO,
      ...(EMAIL_RE.test(contact) ? { replyTo: contact } : {}),
      subject: `[${env.SITE_NAME}] agent ${kind}: ${summary.slice(0, 80)}`,
      text: text.join("\n"),
    });
  } catch (e) {
    console.error("agent feedback send failed", e instanceof Error ? e.message : String(e));
    return err(502, "send_failed", `Couldn't deliver your report. Try again later, or open an issue: ${env.ISSUES_URL}`);
  }
  return json({ status: "received", id, message: "Thanks. A maintainer reads every report." }, 202);
}
