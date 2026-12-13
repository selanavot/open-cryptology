import { aheadOfHarvest, canonicalId, confirmCurrent, eprintSize, getPaper, knownCopy, parseAuthors, type Env } from "./db";
import { publishUpload } from "./publish";
import { coverageChanged } from "./years";
import { pendingDuplicate, queueForReview } from "./quarantine";
import { activeContentScan, API_LIMITS, ipHash, overLimit, reviewQueueFull, scanPdf } from "./uploadguard";
import { authoredAt, resavedBy, verifyPdf } from "./verify";
import { html, type Html } from "./html";

// Upload API for AI agents: POST /api/upload/YYYY/NNNN with the PDF as the request body
// (Content-Type: application/pdf) or as a multipart "file" field. No CAPTCHA. Files that pass the
// instant title + author check go live (201). A well-formed PDF that doesn't pass is kept in
// quarantine for the maintainer to review, like web-form uploads (202 queued_for_review), so an
// agent never needs to retry. Broken files, active content and unneeded uploads are refused (4xx).
// Rate-limited per IP (API_UPLOAD_LIMITER + daily caps, plus a cap on uploads queued for review).

/** Said wherever a paper has no PDF here (404s, the paper JSON): how to send it. */
export const uploadAsk = (origin: string, id: string): string =>
  `If you have the PDF, please upload it so everyone can get it: POST it to ${origin}/api/upload/${id} (or use the form at ${origin}/${id}#upload).`;

/** Said wherever a paper isn't listed yet (404s): uploads open once the harvest has brought it. */
export const notListed = (origin: string, id: string): string =>
  `ePrint ${id} isn't in the mirror yet. New ePrint papers show up here within a few hours. ` +
  `If you have its PDF, please upload it once the paper is listed: POST it to ${origin}/api/upload/${id}`;

/** The same on a web page, as one line: an agent reading the page can't use the form (CAPTCHA). */
export const agentUploadLine = (origin: string, id: string, listed = true): Html =>
  html`<p class="small text-muted">Agents: ${listed ? "" : "once it’s listed, "}POST the PDF to ${origin}/api/upload/${id}</p>`;

const MAX_API_UPLOAD = 30 * 1024 * 1024; // larger files: use the web form (they need human review)
const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function j(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" },
  });
}

export async function apiUpload(env: Env, req: Request, url: URL, year: number, num: number): Promise<Response> {
  const id = canonicalId(year, num);
  const p = await getPaper(env, id);
  if (!p) return j(404, { error: "not_found", id, message: `${notListed(url.origin, id)}.` });
  const pdfUrl = `${url.origin}/${id}.pdf`;
  if (p.pdf_key && !p.pdf_maybe_stale)
    return j(409, { error: "already_have_it", id, pdf_url: pdfUrl, message: "This paper already has an up-to-date PDF here." });

  const ip = await ipHash(env, req);
  const limited = await overLimit(env, ip, API_LIMITS, env.API_UPLOAD_LIMITER);
  if (limited) return j(429, { error: "rate_limited", message: limited });

  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_API_UPLOAD + 64 * 1024)
    return j(413, { error: "too_large", message: "API uploads must be 30 MB or smaller; larger PDFs can be uploaded on the paper page." });

  let buf: ArrayBuffer;
  const ctype = req.headers.get("content-type") ?? "";
  if (ctype.startsWith("multipart/form-data")) {
    const f = (await req.formData()).get("file");
    if (!f || typeof f === "string") return j(400, { error: "no_file", message: 'Send the PDF as the body, or as a multipart field named "file".' });
    buf = await f.arrayBuffer();
  } else {
    buf = await req.arrayBuffer();
  }
  if (buf.byteLength === 0) return j(400, { error: "empty", message: "The request body is empty." });
  if (buf.byteLength > MAX_API_UPLOAD) return j(413, { error: "too_large", message: "API uploads must be 30 MB or smaller." });
  if (new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength))) !== "%PDF-")
    return j(415, { error: "not_pdf", message: "That doesn't look like a PDF (it must start with %PDF)." });
  const bad = scanPdf(buf);
  if (bad) return j(422, { error: "bad_pdf", message: bad });

  const sha = toHex(await crypto.subtle.digest("SHA-256", buf));
  const known = await knownCopy(env, p, sha);
  if (known === "current") {
    // The copy we serve: for an outdated paper, that confirms it is ePrint's latest version.
    const confirmed = await confirmCurrent(env, p);
    if (confirmed) await coverageChanged(url.origin, id);
    if (confirmed || !p.pdf_maybe_stale) return j(200, { status: confirmed ? "confirmed_current" : "already_have_it", id, pdf_url: pdfUrl, sha256: sha, maybe_stale: false });
    // Still flagged: the size we last saw on ePrint (RSS, for its revision of pdf_latest_at) differs
    // from this file. Either ePrint posted a newer revision since our last harvest (the flag then
    // clears by itself at the next one) or the file isn't ePrint's.
    const latest = eprintSize(p);
    return j(200, {
      status: "already_have_it", id, pdf_url: pdfUrl, sha256: sha, maybe_stale: true,
      eprint_pdf: { size: latest, as_of: p.pdf_latest_at },
      message:
        `This is the copy we serve, but the paper stays marked outdated: ePrint's PDF was ${latest} bytes ` +
        `as of its ${p.pdf_latest_at} version, this file is ${buf.byteLength} bytes. Either ePrint posted a newer ` +
        `version since (the flag then clears at the next metadata harvest, every 8 hours, once the sizes match), ` +
        `or this isn't ePrint's file byte for byte (for example, it was opened and saved again): then upload ` +
        `the PDF exactly as downloaded from ePrint.`,
    });
  }
  if (known === "older")
    return j(409, {
      error: "older_version", id, pdf_url: pdfUrl, sha256: sha,
      message: "We already have this file as an earlier version of the paper. Please upload the latest version from ePrint.",
    });

  const queuedMsg = (again: boolean) =>
    (again ? "We already received this exact file; it is waiting for review. " : "Received, thank you. ") +
    `We couldn't automatically confirm from the title and author names on its first pages that this PDF is ${id} ("${p.title}"), ` +
    "so a person will review it before it goes live. There is no need to upload it again.";
  const dup = await pendingDuplicate(env, id, sha);
  if (dup) {
    let check: unknown = null;
    try {
      check = dup.checks ? JSON.parse(dup.checks) : null;
    } catch {}
    return j(202, { status: "queued_for_review", id, sha256: sha, check, message: queuedMsg(true) });
  }

  const rawActive = activeContentScan(buf);
  const report = await verifyPdf(buf, p.title, parseAuthors(p.authors));
  if (rawActive && !report.active) report.active = rawActive;
  if (report.active) {
    // Active content (scripts, launch actions, XFA): never auto-published, but kept for a person to review.
    const full = await reviewQueueFull(env, ip);
    if (full) return j(429, { error: "review_queue_full", id, check: report, message: full });
    await queueForReview(env, url.origin, { paperId: id, body: buf, size: buf.byteLength, sha, checks: JSON.stringify({ ...report, ok: false }), ip, uploader: "api" });
    return j(202, {
      status: "queued_for_review", id, sha256: sha, size: buf.byteLength, check: report,
      message: `Received, thank you. This PDF contains active content (${report.active}), so a person will review it before it goes live. There is no need to upload it again.`,
    });
  }
  if (report.error) return j(422, { error: "bad_pdf", message: `We couldn't read that PDF (${report.error.slice(0, 200)}).` });
  if (!report.ok) {
    const full = await reviewQueueFull(env, ip);
    if (full) return j(429, { error: "review_queue_full", id, check: report, message: full });
    await queueForReview(env, url.origin, { paperId: id, body: buf, size: buf.byteLength, sha, checks: JSON.stringify(report), ip, uploader: "api" });
    return j(202, { status: "queued_for_review", id, sha256: sha, size: buf.byteLength, check: report, message: queuedMsg(false) });
  }

  // Null: a parallel upload of this same file won; it's live too.
  const made = authoredAt(report);
  await publishUpload(env, {
    paperId: id, body: buf, sha, size: buf.byteLength, source: "upload-api", created: made,
    also: (v) => [
      env.DB.prepare(
        `INSERT INTO uploads (id, paper_id, r2_key, sha256, size, uploader, created_at, status, checks, ip_hash)
         VALUES (?1, ?2, ?3, ?4, ?5, 'api', ?6, 'accepted', ?7, ?8)`,
      ).bind(crypto.randomUUID(), id, v.key, sha, buf.byteLength, v.at, JSON.stringify(report), ip),
    ],
  });
  await coverageChanged(url.origin, id);
  // Same rule as STALE_AFTER_UPLOAD: the paper stays outdated when ePrint's known current PDF has
  // another size, unless this file was written after that PDF's version. Say so, so the uploader
  // isn't left thinking the flag is our bug.
  const latest = eprintSize(p);
  if (latest == null || latest === buf.byteLength || aheadOfHarvest(p, made))
    return j(201, { status: "live", id, pdf_url: pdfUrl, sha256: sha, size: buf.byteLength, check: report, maybe_stale: false });
  const resaved = resavedBy(report.producer);
  return j(201, {
    status: "live", id, pdf_url: pdfUrl, sha256: sha, size: buf.byteLength, check: report, maybe_stale: true,
    eprint_pdf: { size: latest, as_of: p.pdf_latest_at },
    ...(resaved ? { resaved_by: resaved } : {}),
    message:
      `Live, thank you. The paper stays marked outdated, though: this file is ${buf.byteLength} bytes, but ePrint's PDF ` +
      `for its ${p.pdf_latest_at} version is ${latest} bytes` +
      (resaved ? `, and this file was written by ${resaved}: it was opened and saved again, or printed` : "") +
      `. Upload the PDF exactly as downloaded from ePrint, without opening and saving it. (If ePrint posted a newer ` +
      `version after ${p.pdf_latest_at}, the flag clears by itself at the next metadata harvest, every 8 hours, once the sizes match.)`,
  });
}
