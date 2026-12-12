import { getPaper, parseAuthors, type Env } from "./db";
import { publishUpload } from "./publish";
import { authoredAt, resavedBy } from "./verify";
import { coverageChanged } from "./years";
import { html } from "./html";
import { pageTitle, pager, reviewNav, row, rows } from "./ui";
import { hasTex, messagePage, page } from "./layout";
import { isAuthFailure, redirect303, requireUser } from "./auth";
import { openReportCount } from "./moderation";

// Maintainer review of uploads that couldn't be verified automatically.
// /review lists pending uploads (newest first, in pages); /review/<uploadId> shows one. Pending uploads
// trigger a (throttled) summary email linking to /review (quarantine.ts). Only maintainers get in:
// accounts whose id is listed in MAINTAINER_ACCOUNT_IDS (auth.ts). Logged-out
// visitors are sent to log in first. Approve / Reject are same-origin POSTs, so link scanners in
// email clients can't trigger them.

interface UploadRow {
  id: string;
  paper_id: string;
  r2_key: string;
  sha256: string;
  size: number;
  uploader: string | null;
  created_at: string;
  status: string;
  checks: string | null;
}

const REVIEW_RE = /^\/review\/([0-9a-f-]{36})(\/file)?$/;
const INDEX_RE = /^\/review\/?$/;

export function isReviewPath(path: string): boolean {
  return INDEX_RE.test(path) || REVIEW_RE.test(path);
}

/** One line summary of a stored verification report (uploads.checks). */
function checkSummary(checks: string | null): string {
  if (!checks) return "no check";
  try {
    const c = JSON.parse(checks) as { titleScore?: number; authorHit?: string | null; noText?: boolean; error?: string; skipped?: string; active?: string; producer?: string };
    if (c.active) return `⚠ contains ${c.active}`;
    if (c.skipped) return c.skipped;
    if (c.error) return `couldn’t parse: ${c.error}`;
    const parts = [`title ${Math.round((c.titleScore ?? 0) * 100)}%`, c.authorHit ? `author found (${c.authorHit})` : "no author found"];
    if (c.noText) parts.push("no readable text on pages 1–2");
    const resaved = resavedBy(c.producer);
    if (resaved) parts.push(`⚠ re-saved by ${resaved}, not ePrint’s file`);
    return parts.join(" · ");
  } catch {
    return checks.slice(0, 200);
  }
}

const NO_STORE = { cache: "no-store", noindex: true } as const;

const PER_PAGE = 50;
const when = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const mb = (size: number): string => `${(size / 1e6).toFixed(1)} MB`;
const via = (uploader: string | null): string => (uploader === "api" ? "agent" : "web form");

/** Approve / Reject buttons for one pending upload. */
const decide = (id: string) =>
  html`<form method="post" action="/review/${id}" class="review-decide">
  <button class="btn btn-outline-dark btn-sm" name="action" value="approve">Approve</button>
  <button class="btn btn-outline-dark btn-sm" name="action" value="reject">Reject</button>
</form>`;

/** Pending uploads, newest first, PER_PAGE at a time. */
async function reviewIndex(env: Env, url: URL): Promise<Response> {
  const pg = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
  const [total, r, reports] = await Promise.all([
    env.DB.prepare("SELECT count(*) AS n FROM uploads WHERE status = 'pending'").first<number>("n"),
    env.DB.prepare(
      `SELECT u.id, u.paper_id, u.size, u.created_at, u.checks, u.uploader, p.title, (p.pdf_key IS NOT NULL) AS has_pdf
         FROM uploads u LEFT JOIN papers p ON p.id = u.paper_id
        WHERE u.status = 'pending' ORDER BY u.created_at DESC, u.id LIMIT ?1 OFFSET ?2`,
    ).bind(PER_PAGE, (pg - 1) * PER_PAGE)
      .all<{ id: string; paper_id: string; size: number; created_at: string; checks: string | null; uploader: string | null; title: string | null; has_pdf: number }>(),
    openReportCount(env),
  ]);
  const ups = r.results ?? [];
  const pages = Math.max(1, Math.ceil((total ?? 0) / PER_PAGE));
  const link = (n: number) => (n > 1 ? `/review?page=${n}` : "/review");
  const done = url.searchParams.get("done");
  const action = url.searchParams.get("action");
  return page(env, {
    title: "Uploads",
    status: 200,
    ...NO_STORE,
    width: "list",
    katex: hasTex(...ups.map((u) => u.title)),
    body: html`${reviewNav(reports)}
${pageTitle("Uploads")}
${done && /^\d{4}\/\d+$/.test(done) && (action === "approved" || action === "rejected")
  ? html`<p class="upload-notice upload-notice-ok" role="status">Upload for <a href="/${done}">${done}</a> ${action}.</p>`
  : ""}
<p class="small text-muted">${total ? `${total} pending, newest first` : "Nothing is waiting for review."}</p>
${ups.length > 0 &&
rows(
  ups.map((u) =>
    row(
      html`<a class="result-title tex" href="/review/${u.id}">${u.title ?? u.paper_id}</a>${u.has_pdf ? html` <span class="small text-muted">· has a PDF now</span>` : ""}`,
      html`${checkSummary(u.checks)} · <a href="/review/${u.id}/file" target="_blank" rel="noopener">PDF ↗</a> · <a href="${env.ORIGIN_BASE}/${u.paper_id}" target="_blank" rel="noopener">ePrint ↗</a>`,
      html`<div><a class="paperlink" href="/${u.paper_id}">${u.paper_id}</a> · ${u.created_at.slice(0, 10)} · ${mb(u.size)} · ${via(u.uploader)}</div>${decide(u.id)}`,
    ),
  ),
)}
${pager({ prev: pg > 1 ? link(pg - 1) : null, next: pg < pages ? link(pg + 1) : null, at: { page: pg, pages }, label: "Uploads pages" })}
<details class="review-more mt-4">
  <summary class="small">Remove an original manuscript</summary>
  <form method="post" action="/manuscripts/remove" class="d-flex gap-2 mt-2" id="ms-remove">
    <input class="form-control form-control-sm" name="id" placeholder="2026-11-15/3 or its link" required aria-label="Original manuscript to remove">
    <button class="btn btn-outline-dark btn-sm">Remove</button>
  </form>
  <label class="acct-check mt-2"><input type="checkbox" name="revoke" value="yes" form="ms-remove"> Also disconnect the uploader’s agents</label>
</details>`,
  });
}

export async function handleReview(req: Request, env: Env, url: URL): Promise<Response> {
  const isPost = req.method === "POST";
  const who = await requireUser(env, req, { role: "maintainer" });
  if (isAuthFailure(who)) {
    if (who.code === "signin" && !isPost) return redirect303(`/account?next=${encodeURIComponent(url.pathname)}`);
    return messagePage(env, 403, "Maintainers only", html`<p>Reviewing uploads is for maintainers.</p>`, NO_STORE);
  }
  if (INDEX_RE.test(url.pathname)) {
    if (isPost) return messagePage(env, 405, "Method not allowed", html`<p>Use the buttons next to each upload.</p>`, NO_STORE);
    return reviewIndex(env, url);
  }
  const m = REVIEW_RE.exec(url.pathname)!;
  const uploadId = m[1];
  const form = isPost ? await req.formData() : null;
  /** After approving or rejecting: back to the list, which says what was done. */
  const done = (paperId: string, action: string) =>
    new Response(null, { status: 303, headers: { location: `/review?done=${encodeURIComponent(paperId)}&action=${action}`, "cache-control": "no-store" } });

  const up = await env.DB.prepare("SELECT * FROM uploads WHERE id = ?1").bind(uploadId).first<UploadRow>();
  if (!up) return messagePage(env, 404, "Upload not found", html`<p>No such upload.</p>`, { cache: "no-store", noindex: true });

  if (m[2]) {
    if (up.status !== "pending") return messagePage(env, 410, "Already handled", html`<p>This upload was already ${up.status}.</p>`, { cache: "no-store", noindex: true });
    const obj = await env.PDFS.get(up.r2_key);
    if (!obj) return messagePage(env, 404, "File missing", html`<p>The uploaded file is gone.</p>`, { cache: "no-store", noindex: true });
    return new Response(obj.body, {
      headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="upload-${up.paper_id.replace("/", "-")}.pdf"`, "cache-control": "no-store", "x-robots-tag": "noindex" },
    });
  }

  const p = await getPaper(env, up.paper_id);
  if (!p) return messagePage(env, 404, "Paper not found", html`<p>Paper ${up.paper_id} isn’t in the mirror.</p>`, { cache: "no-store", noindex: true });

  if (isPost) {
    if (up.status !== "pending") return messagePage(env, 409, "Already handled", html`<p>This upload was already ${up.status}.</p><p><a href="/${p.id}">Paper ${p.id}</a></p>`, { cache: "no-store", noindex: true });
    const action = String(form!.get("action") ?? "");
    if (action === "approve") {
      const obj = await env.PDFS.get(up.r2_key);
      if (!obj) return messagePage(env, 404, "File missing", html`<p>The uploaded file is gone.</p>`, { cache: "no-store", noindex: true });
      let checks: { created?: string; producer?: string } | null = null;
      try {
        checks = up.checks ? JSON.parse(up.checks) : null;
      } catch {}
      const v = await publishUpload(env, {
        paperId: p.id, body: obj.body, sha: up.sha256, size: up.size, source: "upload", created: authoredAt(checks),
        also: (v) => [env.DB.prepare("UPDATE uploads SET status = 'accepted', r2_key = ?2 WHERE id = ?1").bind(up.id, v.key)],
      });
      // Null: the paper already has this file as a version (it went live another way meanwhile).
      if (!v)
        await env.DB.prepare(
          "UPDATE uploads SET status = 'accepted', r2_key = (SELECT r2_key FROM versions WHERE paper_id = ?2 AND lower(sha256) = lower(?3)) WHERE id = ?1",
        ).bind(up.id, p.id, up.sha256).run();
      await env.PDFS.delete(up.r2_key);
      await coverageChanged(url.origin, p.id);
      return done(p.id, "approved");
    }
    if (action === "reject") {
      await env.PDFS.delete(up.r2_key);
      await env.DB.prepare("UPDATE uploads SET status = 'rejected' WHERE id = ?1").bind(up.id).run();
      await coverageChanged(url.origin, p.id);
      return done(p.id, "rejected");
    }
    return messagePage(env, 400, "Unknown action", html`<p>Choose approve or reject.</p>`, { cache: "no-store", noindex: true });
  }

  const authors = parseAuthors(p.authors);
  return page(env, {
    title: `Upload for ${p.id}`,
    status: 200,
    ...NO_STORE,
    width: "narrow",
    katex: hasTex(p.title),
    body: html`${reviewNav(await openReportCount(env))}
${pageTitle(html`Upload for <a href="/${p.id}">${p.id}</a>`)}
<div class="mb-2"><div class="result-title tex">${p.title}</div>${authors.length ? html`<div class="row-sub">${authors.join(", ")}</div>` : ""}</div>
<p class="small text-muted mb-1">${when(up.created_at)} · ${mb(up.size)} · ${via(up.uploader)}${up.status !== "pending" ? ` · ${up.status}` : p.pdf_key ? " · paper has a PDF now" : ""}</p>
<p class="small mb-1">${checkSummary(up.checks)}</p>
${up.checks ? html`<details class="small mb-2"><summary class="text-muted">Check report</summary><pre class="review-checks">${up.checks}</pre></details>` : ""}
<p class="small"><a href="/review/${up.id}/file" target="_blank" rel="noopener">Uploaded PDF ↗</a> · <a href="${env.ORIGIN_BASE}/${p.id}" target="_blank" rel="noopener">ePrint ↗</a></p>
${up.status === "pending" ? decide(up.id) : ""}`,
  });
}
