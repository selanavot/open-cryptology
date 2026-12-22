// What breaks in visitors' browsers, where our logs show nothing (2026-12-18: the log-in buttons did
// nothing in Chrome and Safari for three days, while every request answered 303). Browsers POST here:
//   - what the Content-Security-Policy blocked (its report-uri, layout.ts);
//   - errors in our own scripts (public/static/errors.js).
// The maintainer is emailed about a problem once enough visitors met it (threshold), at most one
// email an hour, and a problem already emailed stays quiet for a week.
//
// Browser extensions run in our pages and are blocked or crash too, far more often than we break
// something. So only what can be ours is kept: our own scripts, our own addresses, and hosts the
// policy names. Anyone can POST here: a report is a hint, and never shown on the site.
import type { Env } from "./db";
import { SECURITY_HEADERS } from "./layout";
import { clientOf, requestLine } from "./reqlog";
import { ipHash } from "./uploadguard";

export const REPORT_PATH = "/api/browser-report";
const MAX_BODY = 16 * 1024;
const MAX_ROWS_A_DAY = 2000;
const KEEP_MS = 30 * 86400_000;
const WINDOW_MS = 86400_000;
const QUIET_MS = 7 * 86400_000;
const EMAIL_GAP_MS = 3600_000;
const LAST_EMAIL_KEY = "browser_report_email_at";
const MAX_LISTED = 10;

/** Visitors in a day before a problem is emailed. One is enough when the policy blocked our own
 *  address: no extension does that. */
const threshold = (problem: string): number => (/^blocked \S+ \//.test(problem) ? 1 : 3);

/** A connection lost or a page left mid-request, not a bug. */
const NETWORK_RE = /failed to fetch|load failed|networkerror|network connection|abort|cancell?ed|timed out/i;

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
const parse = (u: string): URL | null => {
  try {
    return new URL(u);
  } catch {
    return null;
  }
};

const policyHosts = [...SECURITY_HEADERS["content-security-policy"]!.matchAll(/https:\/\/(\*\.)?([a-z0-9.-]+)/g)].map((m) => ({ any: !!m[1], host: m[2]! }));
const inPolicy = (u: URL): boolean => u.protocol === "https:" && policyHosts.some((h) => (h.any ? u.hostname.endsWith(`.${h.host}`) : u.hostname === h.host));

/** One report: which problem it is (the same for everyone who meets it), what the browser said
 *  (each words a crash its own way), and the page's path. */
export function readReport(body: unknown, origin: string): { problem: string; detail: string; page: string } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const csp = b["csp-report"] as Record<string, unknown> | undefined;
  if (csp && typeof csp === "object") {
    const page = parse(str(csp["document-uri"], 2000));
    if (!page || page.origin !== origin) return null; // a copy of our page elsewhere
    const source = str(csp["source-file"], 2000);
    if (/^[a-z-]*extension\b/i.test(source)) return null;
    const blocked = parse(str(csp["blocked-uri"], 2000)); // "inline", "eval": extensions
    if (!blocked) return null;
    const own = blocked.origin === origin;
    if (!own && !inPolicy(blocked)) return null;
    const directive = str(csp["effective-directive"], 40) || str(csp["violated-directive"], 40).split(" ")[0]!;
    if (!/^[a-z-]+$/.test(directive)) return null;
    // We have no <base> tag: an extension or a page saver added one, and it names our own address.
    if (directive === "base-uri") return null;
    // We ship no web fonts: a font blocked on our own address is a stylesheet an extension injected.
    if (own && directive === "font-src") return null;
    // Numbers out of the path, so a button on every paper is one problem. Never the query.
    const what = own ? blocked.pathname.replace(/\d+/g, "N") : blocked.host;
    return { problem: `blocked ${directive} ${what}`.slice(0, 300), detail: "", page: page.pathname.slice(0, 200) };
  }
  const message = str(b.message, 200);
  const file = parse(str(b.file, 500));
  if (!message || NETWORK_RE.test(message) || !file || file.origin !== origin || !file.pathname.startsWith("/static/")) return null;
  const line = Number.isInteger(b.line) && (b.line as number) > 0 ? `:${b.line as number}` : "";
  return { problem: `script ${file.pathname}${line}`, detail: message, page: str(b.page, 200).split(/[?#]/)[0]! };
}

const done = (status = 204): Response => new Response(null, { status, headers: { "cache-control": "no-store" } });

/** POST /api/browser-report. The answer says nothing about what was kept. */
export async function handleBrowserReport(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return new Response("Method not allowed\n", { status: 405, headers: { allow: "POST", "content-type": "text/plain" } });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return done(413);
  const visitor = await ipHash(env, req);
  if (env.FEEDBACK_LIMITER && !(await env.FEEDBACK_LIMITER.limit({ key: `browser:${visitor}` })).success) return done(429);
  const raw = await req.text().catch(() => "");
  if (raw.length > MAX_BODY) return done(413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return done(400);
  }
  const r = readReport(body, url.origin);
  // Crawlers run old or odd browsers in which our scripts fail for reasons people never meet.
  if (!r || clientOf(requestLine(req, url, 204, 0)).client === "crawler") return done();
  const at = new Date();
  await env.DB.prepare(
    `INSERT INTO browser_reports (problem, visitor, at, page, browser, detail)
     SELECT ?1, ?2, ?3, ?4, ?5, ?8 WHERE (SELECT COUNT(*) FROM browser_reports WHERE at > ?6) < ?7
     ON CONFLICT (problem, visitor) DO UPDATE SET at = excluded.at, page = excluded.page, browser = excluded.browser, detail = excluded.detail`,
  )
    .bind(r.problem, visitor, at.toISOString(), r.page, str(req.headers.get("user-agent"), 300), new Date(at.getTime() - WINDOW_MS).toISOString(), MAX_ROWS_A_DAY, r.detail)
    .run();
  return done();
}

interface Row {
  problem: string;
  visitors: number;
  page: string;
  browser: string;
  detail: string;
}

const describe = (r: Row): string => {
  const m = /^blocked (\S+) (.+)$/.exec(r.problem);
  return m ? `Our security policy (${m[1]}) blocked ${m[2]}` : `${r.problem.replace(/^script /, "Script error in ")}: ${r.detail}`;
};

/** Every five minutes: emails the maintainer the problems enough visitors met. Returns how many. */
export async function emailBrowserReports(env: Env, now = Date.now()): Promise<number> {
  const iso = (ms: number) => new Date(ms).toISOString();
  // page, browser and detail come from the row with MAX(at) (SQLite's bare columns).
  const { results } = await env.DB.prepare(
    `SELECT problem, COUNT(*) AS visitors, MAX(at) AS last, page, browser, detail FROM browser_reports r
     WHERE at > ?1 AND NOT EXISTS (SELECT 1 FROM browser_reports e WHERE e.problem = r.problem AND e.emailed_at > ?2)
     GROUP BY problem ORDER BY visitors DESC`,
  )
    .bind(iso(now - WINDOW_MS), iso(now - QUIET_MS))
    .all<Row>();
  const due = results.filter((r) => r.visitors >= threshold(r.problem)).slice(0, MAX_LISTED);
  if (!due.length) return 0;
  if (!env.MAILER || !env.CONTACT_TO || !env.CONTACT_FROM) {
    console.error("browser reports are due but MAILER/CONTACT_TO/CONTACT_FROM are not configured");
    return 0;
  }
  // Claim the hour, so overlapping runs send one email between them; given back if it fails.
  const claim = await env.DB.prepare(
    `INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE meta.value < ?3`,
  )
    .bind(LAST_EMAIL_KEY, iso(now), iso(now - EMAIL_GAP_MS))
    .run();
  if (!claim.meta.changes) return 0;
  try {
    await env.MAILER.send({
      from: { name: `${env.SITE_NAME} monitor`, email: env.CONTACT_FROM },
      to: env.CONTACT_TO,
      subject: `[${env.SITE_NAME}] Broken in visitors' browsers: ${describe(due[0]!).slice(0, 100)}`,
      text: [
        "Visitors' browsers reported this in the last day:",
        ...due.map((r) =>
          ["", describe(r), `  Visitors: ${r.visitors}`, `  Last seen on: ${env.SITE_URL ?? ""}${r.page}`, `  Browser: ${r.browser || "(unknown)"}`].join("\n"),
        ),
        "",
        "You won't be emailed about the same problem again for a week.",
      ].join("\n"),
    });
  } catch (e) {
    await env.DB.prepare("UPDATE meta SET value = '' WHERE key = ?1").bind(LAST_EMAIL_KEY).run();
    throw e;
  }
  await env.DB.prepare("UPDATE browser_reports SET emailed_at = ?1 WHERE problem IN (SELECT value FROM json_each(?2))")
    .bind(iso(now), JSON.stringify(due.map((r) => r.problem)))
    .run();
  // An error in the log too, so Cloudflare's Issues hands it to the agent that looks into errors.
  // The error itself is the same every time (Issues groups by it); what varies goes on its own line.
  for (const r of due) {
    console.log("browser report", { detail: r.detail, page: r.page, visitors: r.visitors, browser: r.browser });
    console.error(`browser report: ${r.problem}`);
  }
  return due.length;
}

/** Old reports go after 30 days. */
export async function pruneBrowserReports(env: Env, now = Date.now()): Promise<number> {
  const r = await env.DB.prepare("DELETE FROM browser_reports WHERE at < ?1").bind(new Date(now - KEEP_MS).toISOString()).run();
  return r.meta.changes ?? 0;
}
