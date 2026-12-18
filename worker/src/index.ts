import { apiUpload } from "./apiupload";
import { handleReview, isReviewPath } from "./review";
import { handleModeration, isModerationPath } from "./moderation";
import { notifyReview } from "./quarantine";
import { contactPage, handleContact } from "./contact";
import { checkHarvestStaleness } from "./staleness";
import { canonicalId, nearestReplica, type Env } from "./db";
import { html } from "./html";
import { messagePage } from "./layout";
import { apiPaper, handleUpload, paperPage, servePdf } from "./paper";
import { gridFragment, yearPage } from "./years";
import { apiMissing, missingPage } from "./missing";
import { apiSearch, edgeCached, eprintPage, homePage, json, notFound, searchPage } from "./pages";
import { privacyPage } from "./privacy";
import { severityPage } from "./severity";
import { llmsTxt, robotsTxt } from "./text";
import { handleFeedback, isFeedbackPath } from "./feedback";
import { apiFulltext, serveText, serveTextPage } from "./fulltext";
import { indexNowKeyFile, pingIndexNow } from "./indexnow";
import { siteOrigin, sitemap, textSitemap } from "./seo";
import { handleAuth, isAuthPath } from "./auth";
import { botToken, handleBots } from "./bots";
import { handleAccount, isAccountPath } from "./account";
import { handleManuscripts, isManuscriptPath } from "./manuscripts";
import { handleAgentApi, isAgentApiPath } from "./agentapi";
import { handleComments, isCommentsPath } from "./comments";
import { handleScans, isScansPath } from "./scans";
import { handlePeople, isPeoplePath } from "./people";
import { logRequest } from "./reqlog";
import { prunePaperReads, recordPaperRead } from "./popular";
import { countReads, popularPage, READS_CRON } from "./reads";
import { syncVectors } from "./dense";
import { emailUnvouchedLinks, handleAuthors, isAuthorsPath } from "./authors";
import { apiEvents } from "./events";
import { apiComments, commentsPage } from "./commentsearch";
import { settleHeld } from "./early";
import { handleNotifications, isNotificationsPath } from "./notifications";
import { fanOut } from "./notify";
import { MAIL_CRON, sendDue } from "./notifymail";
import { busy, coalesced, isOverloaded, noteOverload, pageCached, pageKey, shedding } from "./burst";

// /YYYY/NNNN, optional trailing slash, .pdf, .md (the PDF's text; /text is the same as a web page),
// /upload, or /versions/<stamp>.pdf (one stored version, stamp = capture time YYYYMMDDThhmmssZ).
// Numbers may be zero-padded.
const PAPER_RE = /^\/(\d{4})\/(\d{1,6})(\.pdf|\.md|\/text\/?|\/upload|\/|\/versions\/(\d{8}T\d{6}Z)\.pdf|\/versions\/?)?$/;
const API_PAPER_RE = /^\/api\/papers\/(\d{4})\/(\d{1,6})\/?$/;
const API_UPLOAD_RE = /^\/api\/upload\/(\d{4})\/(\d{1,6})\/?$/;
const YEAR_RE = /^\/(\d{4})\/?$/;
const GRID_RE = /^\/__grid\/(\d{4})$/;

// A paper link (any prefix, any of our suffixes) followed by punctuation, quotes, brackets or a
// backslash (a link copied out of escaped JSON), maybe
// then LaTeX's "{link text" (decoded: "/2026/3145.pdf}{The").
const JUNK_TAIL_RE =
  /^((?:\/[\w.-]+)*?\/\d{4}\/\d{1,6}(?:\.pdf|\.md|\.txt|\/text|\/pdf|\/versions\/\d{8}T\d{6}Z(?:\.pdf)?|\/versions)?)\/?[)\]}>.,;:!'"\\\u201d\u2019\s]+(?:\{.*)?$/s;

function safeDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Paths people and agents guess for a paper: ePrint's own (/eprint/2013/451.pdf,
 *  /archive/versions/2013/451), other archives' (/abs/2013/451, /pdf/2013/451) and near misses of
 *  ours (/2013/451.txt, /2013/451/pdf, a sentence's full stop after /2013/451). The site's path
 *  for it, or null when the path is not one of these (ours included). A link with junk stuck on
 *  the end (a sentence's ")." or a quote, LaTeX's \href{…}{text}) goes to the link without it. */
export function guessedPath(path: string): string | null {
  const junk = JUNK_TAIL_RE.exec(safeDecode(path));
  if (junk) return guessedPath(junk[1]) ?? (PAPER_RE.test(junk[1]) ? junk[1] : null);
  const archive = /^\/archive\/(?:versions\/)?(\d{4})\/(\d{1,6})(?:\/[\w:.-]+)?\/?$/.exec(path);
  if (archive) return `/${archive[1]}/${archive[2]}/versions`;
  const version = /^\/(\d{4}\/\d{1,6}\/versions\/\d{8}T\d{6}Z)\/?$/.exec(path);
  if (version) return `/${version[1]}.pdf`;
  const m =
    /^\/(?:(eprint|papers?|pdfs?|abs|eprint\.iacr\.org)\/)?(\d{4})(?:\/(\d{1,6})(\.pdf|\.md|\.txt|\.|\/pdf|\/download|\/text|\/md|\/markdown|\/index)?)?\/?$/.exec(path);
  if (!m) return null;
  const [, prefix, year, num, suffix = ""] = m;
  if (!num) return prefix ? `/${year}` : null;
  const to =
    /^(\.pdf|\/pdf|\/download)$/.test(suffix) || (!suffix && /^pdfs?$/.test(prefix ?? ""))
      ? ".pdf"
      : /^(\.md|\.txt|\/md|\/markdown)$/.test(suffix)
        ? ".md"
        : suffix === "/text"
          ? "/text"
          : "";
  if (!prefix && to === suffix) return null;
  return `/${year}/${num}${to}`;
}

function redirect(url: URL, path: string, status = 301): Response {
  const to = new URL(path, url);
  to.search = url.search;
  return new Response(null, { status, headers: { location: to.pathname + to.search + to.hash, "cache-control": "public, max-age=86400" } });
}

// Request bodies: routes that take a PDF (or a profile picture) check their own, larger limits;
// every other POST is a small form or JSON, so anything over SMALL_BODY is refused before a
// handler parses it into memory (a 100 MB form post would otherwise cost CPU and memory).
const SMALL_BODY = 1024 * 1024;
const LARGE_BODY_RE = /^\/(?:\d{4}\/\d{1,6}\/upload|api\/upload\/|api\/manuscripts(?:\/|$)|submit$|\d{4}-\d{2}-\d{2}\/)/;

/** 413 when a request declares a body bigger than its route accepts; null when it's fine. */
export function bodyTooLarge(req: Request, path: string): Response | null {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (!(len > SMALL_BODY) || LARGE_BODY_RE.test(path)) return null;
  return new Response("Request body too large.\n", {
    status: 413,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

// On every response the Worker sends from the public site (not local dev): browsers keep to
// https for a year, and never guess a content type.
const HSTS = "max-age=31536000";

export function withBaseHeaders(res: Response, https: boolean, ms?: number): Response {
  const set: Array<[string, string]> = [];
  // Time spent in the Worker, so a client can tell it from the network (scripts/search-bench.mjs),
  // after any stages the route timed itself (search: lists, details).
  if (ms !== undefined) set.push(["server-timing", `app;dur=${ms}`]);
  if (https) set.push(["strict-transport-security", HSTS]);
  if (!set.length) return res;
  let out = res;
  try {
    for (const [k, v] of set) out.headers.append(k, v);
  } catch {
    // Immutable headers (Response.redirect, cached responses): copy, then set.
    out = new Response(res.body, res);
    for (const [k, v] of set) out.headers.append(k, v);
  }
  if (!https) return out;
  if (!out.headers.has("x-content-type-options")) out.headers.set("x-content-type-options", "nosniff");
  return out;
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed\n", { status: 405, headers: { allow, "content-type": "text/plain" } });
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const isGet = req.method === "GET" || req.method === "HEAD";

  const guessed = isGet ? guessedPath(path) : null;
  if (guessed) return redirect(url, guessed);

  const pm = PAPER_RE.exec(path);
  if (pm) {
    const year = Number(pm[1]);
    const num = Number(pm[2]);
    const suffix = pm[3] ?? "";
    if (num < 1) return notFound(env);
    const id = canonicalId(year, num);
    if (suffix === "/upload") {
      if (req.method !== "POST") {
        if (isGet) return redirect(url, `/${id}#upload`, 302);
        return methodNotAllowed("POST");
      }
      return handleUpload(env, req, url, year, num);
    }
    if (!isGet) return methodNotAllowed("GET, HEAD");
    if (pm[4]) {
      const want = `/${id}/versions/${pm[4]}.pdf`;
      if (path !== want) return redirect(url, want);
      return servePdf(env, req, year, num, ctx, pm[4]);
    }
    if (suffix.startsWith("/versions")) return redirect(url, `/${id}#versions`, 302);
    if (suffix === ".md") {
      if (path !== `/${id}.md`) return redirect(url, `/${id}.md`);
      return serveText(nearestReplica(env, req), url, year, num);
    }
    if (suffix.startsWith("/text")) {
      if (path !== `/${id}/text`) return redirect(url, `/${id}/text`);
      return serveTextPage(nearestReplica(env, req), url, year, num);
    }
    if (suffix === ".pdf") {
      if (path !== `/${id}.pdf`) return redirect(url, `/${id}.pdf`);
      return servePdf(env, req, year, num, ctx);
    }
    if (path !== `/${id}`) return redirect(url, `/${id}`);
    // The same page for every signed-out visitor: kept at the edge for a minute, read from the
    // nearest replica in one or a few batches (burst.ts). Signed in, or right after an upload or a
    // comment: made fresh from the primary, so a visitor sees their own change.
    const key = pageKey(req, url);
    const db = key ? nearestReplica(env, req) : env;
    return pageCached(env, ctx, key, path, () => paperPage({ ...db, DB: coalesced(db.DB) }, url, year, num));
  }

  if (req.method === "OPTIONS" && path.startsWith("/api/")) {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "access-control-max-age": "86400",
      },
    });
  }
  const um = API_UPLOAD_RE.exec(path);
  if (um) {
    if (req.method !== "POST") return json({ error: "method_not_allowed", message: "POST the PDF to this URL." }, 405, "no-store");
    return apiUpload(env, req, url, Number(um[1]), Number(um[2]));
  }
  if (isAuthorsPath(path)) return handleAuthors(req, env, url);
  if (isModerationPath(path)) return handleModeration(req, env, url);
  if (isReviewPath(path)) {
    if (req.method !== "GET" && req.method !== "POST") return methodNotAllowed("GET, POST");
    return handleReview(req, env, url);
  }
  if (isCommentsPath(path)) return handleComments(req, env, url);
  if (isScansPath(path)) return handleScans(req, env, url);
  if (isNotificationsPath(path)) return handleNotifications(req, env, url);
  if (isPeoplePath(path)) return handlePeople(req, env, url);
  if (isAgentApiPath(path, req)) return handleAgentApi(req, env, url);
  if (isFeedbackPath(path)) return handleFeedback(req, env, url);
  if (isAuthPath(path)) return handleAuth(req, env, url, ctx);
  if (path === "/account/bots") return handleBots(req, env, url);
  if (path === "/api/bots/token") return botToken(req, env, url);
  if (isAccountPath(path)) return handleAccount(req, env, url);
  if (isManuscriptPath(path)) return handleManuscripts(req, env, url);
  if (path === "/contact") {
    if (req.method === "POST") return handleContact(env, req, url);
    if (!isGet) return methodNotAllowed("GET, HEAD, POST");
    return contactPage(env, url);
  }
  if (!isGet) return methodNotAllowed("GET, HEAD");

  const keyFile = indexNowKeyFile(env, path);
  if (keyFile) return keyFile;

  const am = API_PAPER_RE.exec(path);
  if (am) return apiPaper(env, url, Number(am[1]), Number(am[2]));

  const gm = GRID_RE.exec(path);
  if (gm) return gridFragment(env, url.origin, Number(gm[1]));

  const ym = YEAR_RE.exec(path);
  if (ym) {
    if (path !== `/${ym[1]}`) return redirect(url, `/${ym[1]}`);
    return yearPage(env, url, Number(ym[1]));
  }

  switch (path) {
    case "/":
      return homePage(env, url);
    case "/search":
      return searchPage(isGet ? nearestReplica(env, req) : env, url);
    case "/eprint":
      return eprintPage(env, url);
    case "/api/search":
      return isGet ? edgeCached(url, ctx, 600, () => apiSearch(nearestReplica(env, req), url)) : apiSearch(env, url);
    case "/api/fulltext":
      return isGet
        ? edgeCached(url, ctx, 600, () => apiFulltext(nearestReplica(env, req), url, url.searchParams.get("q") ?? "", true))
        : apiFulltext(env, url, url.searchParams.get("q") ?? "", true);
    case "/missing":
      return missingPage(env, url);
    case "/popular":
      return popularPage(env, url);
    case "/api/missing":
      return apiMissing(env, url);
    case "/api/events":
      return apiEvents(env, req, url);
    case "/comments":
      return commentsPage(isGet ? nearestReplica(env, req) : env, url);
    case "/api/comments":
      return apiComments(isGet ? nearestReplica(env, req) : env, url);
    case "/api":
    case "/api/":
      return redirect(url, "/llms.txt", 302);
    case "/about":
      return redirect(url, "/", 302);
    case "/privacy":
      return privacyPage(env);
    case "/severity":
      return severityPage(env);
    case "/llms.txt":
      return llmsTxt(env, url.origin);
    case "/robots.txt":
      return robotsTxt(env, siteOrigin(env, url));
    case "/sitemap.xml":
      return sitemap(env, url);
    case "/sitemap-text.xml":
      return textSitemap(env, url);
  }
  if (path.startsWith("/api/"))
    return json({ error: "not_found", path, docs: `${url.origin}/llms.txt`, feedback: `${url.origin}/api/feedback` }, 404, "public, max-age=60");
  return notFound(env);
}

const notifyPeople = (env: Env): Promise<void> =>
  fanOut(env).catch((e) => console.error("notifications failed", e instanceof Error ? e.stack : String(e)));

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const u = new URL(req.url);
    const host = u.hostname;
    const t0 = Date.now();
    // One hop to https on the bare domain (local dev stays on plain http). `wrangler dev` hands the
    // Worker the production host from the routes in wrangler.jsonc, so local runs are recognized
    // by LOCAL_DEV (set by scripts/dev.sh) or a localhost AUTH_ORIGIN, as well as by the host.
    const local =
      env.LOCAL_DEV === "1" || host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost") ||
      /^http:\/\/(localhost|127\.0\.0\.1|[a-z0-9.-]+\.localhost)(:\d+)?$/.test(env.AUTH_ORIGIN ?? "");
    if (host.startsWith("www.") || (u.protocol === "http:" && !local)) {
      const to = new URL(req.url);
      if (host.startsWith("www.")) to.hostname = host.slice(4);
      if (!local) to.protocol = "https:";
      const isGet = req.method === "GET" || req.method === "HEAD";
      logRequest(env, req, u, isGet ? 301 : 308, 0);
      return Response.redirect(to.toString(), isGet ? 301 : 308);
    }
    // Private-preview gate: while REQUIRE_ACCESS=1, only serve requests that came through
    // Cloudflare Access (which adds this header after login). Remove the var to go public.
    // Access sits in front of the workers.dev hostname only; on any other hostname (the custom
    // domain) nothing is served while gated, so a forged header can't get through.
    if (
      env.REQUIRE_ACCESS === "1" &&
      (!host.endsWith(".workers.dev") || !req.headers.get("cf-access-jwt-assertion"))
    ) {
      logRequest(env, req, u, 403, 0);
      return new Response("Private preview.\n", {
        status: 403,
        headers: { "content-type": "text/plain", "cache-control": "no-store", "x-robots-tag": "noindex" },
      });
    }
    const https = u.protocol === "https:" && !local;
    try {
      const res = bodyTooLarge(req, u.pathname) ?? (await route(req, env, ctx));
      const ms = Date.now() - t0;
      const line = logRequest(env, req, u, res.status, ms, res);
      // Reads logging can wait out an overload (burst.ts): skipped while this isolate sheds load.
      if (!shedding())
        ctx.waitUntil(
          recordPaperRead(env, line).catch((e) => {
            if (isOverloaded(e)) noteOverload();
            console.error("paper read", e instanceof Error ? e.message : String(e));
          }),
        );
      // Something may have changed: tell the people who follow it (notify.ts).
      if (req.method !== "GET" && req.method !== "HEAD" && res.status < 400) ctx.waitUntil(notifyPeople(env));
      if (req.method === "HEAD" && res.body) return withBaseHeaders(new Response(null, res), https, ms);
      return withBaseHeaders(res, https, ms);
    } catch (e) {
      // D1 turning work away under load: a short 503 the client can retry, not a 500 (burst.ts).
      if (isOverloaded(e)) {
        noteOverload();
        console.error("overloaded", req.method, req.url, e instanceof Error ? e.message : String(e));
        logRequest(env, req, u, 503, Date.now() - t0);
        return withBaseHeaders(busy(env, u.pathname), https);
      }
      console.error("unhandled", req.method, req.url, e instanceof Error ? e.stack : String(e));
      logRequest(env, req, u, 500, Date.now() - t0);
      return withBaseHeaders(messagePage(
        env,
        500,
        "Something went wrong",
        html`<p>Sorry — an unexpected error occurred. If it keeps happening, please
        <a href="${env.ISSUES_URL}">report an issue</a>.</p>`,
      ), https);
    }
  },
  async scheduled(ctrl: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Every five minutes: what the metadata harvest added to the event stream (notify.ts), then the
    // emails that are due (notifymail.ts).
    if (ctrl.cron === MAIL_CRON) {
      ctx.waitUntil(
        notifyPeople(env)
          .then(() => sendDue(env))
          .then(
            (n) => n && console.log("notification emails sent", n),
            (e) => console.error("notification emails failed", e instanceof Error ? e.stack : String(e)),
          ),
      );
      return;
    }
    // Every hour, just after it ends: count paper reads (reads.ts), so they are never an hour behind.
    if (ctrl.cron === READS_CRON) {
      ctx.waitUntil(
        countReads(env).then(
          (days) => console.log("reads counted", days.join(" ")),
          (e) => console.error("reads count failed", e instanceof Error ? e.message : String(e)),
        ),
      );
      // PDFs sent before their paper was listed: check the ones whose paper has arrived (early.ts).
      if (env.SITE_URL)
        ctx.waitUntil(
          settleHeld(env, env.SITE_URL).then(
            (r) => (r.live || r.review || r.dropped || r.expired) && console.log("held uploads", JSON.stringify(r)),
            (e) => console.error("held uploads failed", e instanceof Error ? e.message : String(e)),
          ),
        );
      // Papers linked through ORCID records nobody vouches for: tell the maintainer (authors.ts).
      if (env.SITE_URL)
        ctx.waitUntil(
          emailUnvouchedLinks(env, env.SITE_URL).then(
            (n) => n && console.log("author links emailed", n),
            (e) => console.error("author links email failed", e instanceof Error ? e.message : String(e)),
          ),
        );
      // New and changed papers into the search vectors (dense.ts).
      ctx.waitUntil(
        syncVectors(env).then(
          (n) => console.log("vectors synced", n),
          (e) => console.error("vectors sync failed", e instanceof Error ? e.message : String(e)),
        ),
      );
      return;
    }
    // The metadata harvest runs on GitHub Actions; this emails the maintainer if it stops succeeding.
    ctx.waitUntil(
      checkHarvestStaleness(env).then(
        (r) => console.log("harvest staleness", JSON.stringify(r)),
        (e) => console.error("harvest staleness check failed", e instanceof Error ? e.stack : String(e)),
      ),
    );
    // Tell search engines (IndexNow) about new and changed paper pages and new text pages.
    ctx.waitUntil(
      pingIndexNow(env).then(
        (r) => console.log("indexnow", JSON.stringify(r)),
        (e) => console.error("indexnow failed", e instanceof Error ? e.stack : String(e)),
      ),
    );
    // Review emails are throttled per upload; this sends one for uploads queued since the last.
    if (env.SITE_URL) ctx.waitUntil(notifyReview(env, env.SITE_URL));
    // Old read events (the hourly counts are kept for good).
    ctx.waitUntil(
      prunePaperReads(env)
        .then(
          (n) => console.log("paper reads pruned", n),
          (e) => console.error("paper reads prune failed", e instanceof Error ? e.message : String(e)),
        ),
    );
  },
} satisfies ExportedHandler<Env>;
