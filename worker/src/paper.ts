import { paperReads, readsJson } from "./reads";
import { paperCitations } from "./citations";
import { publications } from "./venues";
import { pendingDuplicate, queueForReview } from "./quarantine";
import { publishUpload } from "./publish";
import { activeContentScan, ipHash, overLimit, scanPdf } from "./uploadguard";
import { authoredAt, verifyPdf } from "./verify";
import { turnstileOk, turnstileWidget } from "./turnstile";
import { responseFacts } from "./burst";
import type { PdfFacts } from "./prebuilt";
import { aheadOfHarvest, canonicalId, type CommentStats, commentStats, confirmCurrent, eprintSize, getNeighbors, getPaper, getSources, getVersion, getVersions, knownCopy, parseAuthors, type Env, type Neighbor, type Paper } from "./db";
import { coverageChanged, navArrow } from "./years";
import { versionJson, versionsList } from "./versions";
import { html, safeUrl, type Html } from "./html";
import { categoryBadge, citeControl, hasTex, messagePage, page } from "./layout";
import { bibtex, licenseInfo, originalUrl, versionsUrl, type LicenseInfo } from "./license";
import { day, json } from "./pages";
import { recordBody } from "./record";
import { ogImage, paperHead, siteOrigin } from "./seo";
import { loadThread, threadHasTex } from "./comments";
import { commentInfo, commentsJson, setCommentHeaders } from "./commentinfo";
import { authorHref, claimLink, linkedPositions } from "./authors";
import { loadScans } from "./scans";
import { textDoc, textJson } from "./fulltext";
import { agentUploadLine, uploadAsk } from "./apiupload";
import { holdable, unlisted } from "./early";

export const MAX_UPLOAD = 95 * 1024 * 1024; // Workers accept request bodies up to 100 MB
/** Above this, the upload is streamed (no in-memory copy) and sent to review instead of auto-verified. */
const INLINE_MAX = 30 * 1024 * 1024;

// ---------------------------------------------------------------------------- paper page

export async function paperPage(
  env: Env,
  url: URL,
  year: number,
  num: number,
): Promise<Response> {
  const id = canonicalId(year, num);
  const orig = originalUrl(env.ORIGIN_BASE, id);
  // Everything that needs only the id starts at once: with a coalesced DB (burst.ts) these
  // queries go to D1 as one batch.
  const parts = Promise.all([
    getVersions(env, id), loadThread(env, id), paperReads(env, id), linkedPositions(env, id),
    commentStats(env, [id]), paperCitations(env, id, true), publications(env, id),
    getNeighbors(env, year, num),
  ]);
  parts.catch(() => {}); // awaited below; not left unhandled if getPaper fails first
  const p = await getPaper(env, id);
  if (!p) {
    return paperMissing(env, url.origin, id, orig, await holdable(env, year, num));
  }
  const withdrawn = !!p.withdrawn;
  // We have a PDF, but ePrint changed the paper after it was captured: ask for the latest version.
  const outdated = !withdrawn && !!p.pdf_key && !!p.pdf_maybe_stale;

  const lic = licenseInfo(p, env.ORIGIN_BASE);
  const authors = parseAuthors(p.authors);
  const affs = parseAffiliations(p.affiliations);
  const pdfHref = p.pdf_key ? `/${id}.pdf` : null;
  const [[versions, thread, reads, linked, counts, citations, published, beside], doc] = await Promise.all([parts, pdfHref ? textDoc(env, id) : null]);
  const scans = await loadScans(env, thread, !withdrawn);
  const title = p.title || `Withdrawn paper ${id}`;

  // ‹ is the older paper and › the newer one, the way ePrint's numbers run (← and → in app.js)
  const arrow = (dir: "prev" | "next", label: string, n: Neighbor | null) =>
    navArrow(dir, n && { href: `/${n.id}`, label: `${label} (${n.id})`, title: `${n.id}: ${n.title}` });

  const authorLink = (a: string, i: number): Html =>
    html`<span class="authorName">${linked.has(i) ? html`<a href="${authorHref(id, i, linked)}">${a}</a>` : html`<a href="${authorHref(id, i, linked)}" rel="nofollow">${a}</a>`}</span>`;
  // beside the paper's number: when ePrint got it (its last change there is in the tooltip), and its category
  const dates = p.submitted && `Submitted ${day(p.submitted)}${!withdrawn && p.updated && day(p.updated) !== day(p.submitted) ? `, updated ${day(p.updated)}` : ""}`;
  const body = recordBody({
    id,
    url,
    head: html`
    <div class="paper-head">
      <h4>${id}</h4>
      ${dates && html`<time datetime="${p.submitted}" title="${dates}">${day(p.submitted)}</time>`}
      ${p.category && html`<a rel="nofollow" href="/search?${new URLSearchParams({ q: p.category }).toString()}">${categoryBadge(p.category)}</a>`}
      <div class="paper-nav">${arrow("prev", "Older paper", beside.older)}${arrow("next", "Newer paper", beside.newer)}</div>
    </div>
    ${withdrawn && html`<div class="alert alert-warning withdrawn-notice" role="note">
      <strong>Withdrawn</strong> by the authors on ePrint${p.withdrawn_on ? html` on <time datetime="${p.withdrawn_on}">${day(p.withdrawn_on)}</time>` : ""}.
      ${pdfHref ? "The last version we have is kept for reference." : ""}
    </div>`}
    <h3 class="paper-title tex"><a href="${pdfHref ?? orig}">${title}</a></h3>
    ${affs.some(Boolean)
      ? html`${authors.map((a, i) => html`<div class="author">${authorLink(a, i)}${affs[i] && html`<span class="affiliation">, ${affs[i]}</span>`}</div>`)}${claimLink(id)}`
      : html`<p class="authors">${authors.map((a, i) => html`${i ? ", " : ""}${authorLink(a, i)}`)}${authors.length ? " · " : ""}${claimLink(id)}</p>`}
    ${pdfHref && !outdated ? uploadNotice(url.searchParams.get("upload")) : ""}
    ${(!pdfHref || outdated) && uploadForm(env, p, orig, uploadNotice(url.searchParams.get("upload")))}`,
    abstract: p.abstract,
    pdfHref,
    note: outdated && html`<p class="meta-note"><a href="#upload">PDF may be outdated</a></p>`,
    versions: versionsList(id, versions),
    reads,
    citations: withdrawn ? null : citations,
    links: citeControl(bibtex(p, env.ORIGIN_BASE), html`
      ${doc && html`<a href="/${id}/text" title="Machine-generated text of the PDF, for search. The PDF is the source of truth.">Text</a>`}
      <a href="${orig}" rel="noopener">ePrint ↗</a>
      ${published.map((v) => html`<a href="${v.url}" title="Published version · ${v.doi}" rel="noopener">${v.venue} ↗</a>`)}
      ${!withdrawn && connectedPapersLink(citations?.s2_id, title)}
      ${licenseLink(lic)}`),
    scans,
    thread,
  });

  const origin = siteOrigin(env, url);
  const description = `${withdrawn ? "Withdrawn. " : ""}${(p.abstract ?? "").replace(/\s+/g, " ")}`.slice(0, 200);
  const res = page(env, {
    title: `${id}: ${title}${withdrawn ? " (withdrawn)" : ""}`,
    description,
    body,
    katex: hasTex(p.title, p.abstract) || threadHasTex(thread),
    texPreview: true,
    original: orig,
    originalLabel: `View paper ${id} on the original ePrint`,
    canonical: `${origin}/${id}`,
    ogType: "article",
    ogImage: ogImage(origin),
    head: paperHead(p, title, pdfHref && `${origin}${pdfHref}`),
    // Pages that can still change through an upload must not be served stale from a browser cache.
    cache: url.searchParams.has("upload") || url.searchParams.has("comment") || url.searchParams.has("scan") || scans.bots.some((b) => b.run) ? "no-store" : pdfHref && !p.pdf_maybe_stale ? "public, max-age=600" : "no-cache",
    headers: lic.url ? { link: `<${lic.url}>; rel="license"` } : undefined,
  });
  // Kept with the pre-built copy (prebuilt.ts), so a signed-out /YYYY/NNNN.pdf needs no D1.
  if (p.pdf_key) {
    const facts: PdfFacts = {
      k: p.pdf_key, h: p.pdf_sha256, z: p.pdf_size, d: p.pdf_source_date, m: p.pdf_maybe_stale ? 1 : 0, w: p.withdrawn ? 1 : 0,
      lc: p.license_code, lu: p.license_url, c: counts ? counts(id) : null,
    };
    responseFacts.set(res, facts);
  }
  return res;
}


/** Connected Papers identifies the graph by Semantic Scholar ID. The title is cosmetic. */
function connectedPapersLink(id: string | undefined, title: string): Html | "" {
  if (!id || !/^[a-f0-9]{40}$/i.test(id)) return "";
  const slug = title.replace(/[^a-z0-9]+/gi, "-").slice(0, 120).replace(/^-|-$/g, "") || "paper";
  const url = `https://www.connectedpapers.com/main/${id.toLowerCase()}/${slug}/graph`;
  return html`<a href="${url}" target="_blank" rel="noopener noreferrer"
    title="Explore this paper on Connected Papers" aria-label="Graph explore on Connected Papers (opens in a new tab)">Graph explore ↗</a>`;
}

/** The license, last of the side column's links; its full name is the tooltip. */
function licenseLink(lic: LicenseInfo): Html {
  if (!lic.code) return html`<span class="text-muted">${lic.label}</span>`;
  const u = safeUrl(lic.url);
  const title = lic.retroactive ? `${lic.label} (assigned retroactively by the IACR)` : lic.label;
  return u ? html`<a href="${u}" rel="license noopener" title="${title}">${lic.code}</a>` : html`<span title="${title}">${lic.code}</span>`;
}




// After an upload we redirect (303) back to the paper page with ?upload=<code>, so there's no
// separate result page, Back works, and the page shows the new PDF straight away.
const UPLOAD_NOTICES: Record<string, { ok: boolean; text: string }> = {
  live: { ok: true, text: "Thank you! The PDF is now live." },
  live_differs: {
    ok: true,
    text: "Thank you, it’s live. Please also upload ePrint’s file exactly as downloaded, without opening and saving it.",
  },
  review: { ok: true, text: "Thank you! It will appear after review." },
  have: { ok: true, text: "We already have that exact file." },
  have_flagged: {
    ok: true,
    text: "We already have that exact file. It stays marked outdated because ePrint lists a different size; we check again within 8 hours.",
  },
  confirmed: { ok: true, text: "Same file as ours: now marked as the latest. Thank you!" },
  older: { ok: false, text: "That’s an earlier version. Please upload the latest from ePrint." },
  cross_site: { ok: false, text: "Cross-site uploads aren’t accepted." },
  not_needed: { ok: false, text: "This paper already has an up-to-date PDF." },
  too_large: { ok: false, text: "That file is too large: PDFs must be 95 MB or smaller." },
  unreadable: { ok: false, text: "We couldn’t read that upload. Please try again." },
  turnstile: { ok: false, text: "The anti-spam check didn’t pass. Please try again." },
  rate: { ok: false, text: "Too many uploads right now. Please wait a bit and try again." },
  no_file: { ok: false, text: "Please choose a PDF file to upload." },
  empty: { ok: false, text: "That file is empty." },
  not_pdf: { ok: false, text: "That file doesn’t look like a PDF." },
  bad_pdf: { ok: false, text: "That PDF couldn’t be accepted: it looks truncated or damaged." },
};

function uploadNotice(code: string | null): Html | "" {
  const n = code ? UPLOAD_NOTICES[code] : undefined;
  if (!n) return "";
  return html`<div class="upload-notice ${n.ok ? "upload-notice-ok" : "upload-notice-err"}" role="status">${n.text}</div>`;
}

function uploadRedirect(url: URL, id: string, code: keyof typeof UPLOAD_NOTICES): Response {
  const to = new URL(`/${id}`, url);
  to.searchParams.set("upload", code);
  to.hash = UPLOAD_NOTICES[code].ok && code === "live" ? "" : "upload";
  return new Response(null, { status: 303, headers: { location: to.pathname + to.search + to.hash, "cache-control": "no-store" } });
}

/** An upload of a file we already hold: the current copy (confirms an outdated one) or an older one. */
async function knownSha(env: Env, url: URL, p: Paper, sha: string): Promise<"have" | "have_flagged" | "confirmed" | "older" | null> {
  const k = await knownCopy(env, p, sha);
  if (k === "current") {
    if (!(await confirmCurrent(env, p))) return p.pdf_maybe_stale ? "have_flagged" : "have";
    await coverageChanged(url.origin, p.id);
    return "confirmed";
  }
  return k === "older" ? "older" : null;
}

function uploadForm(env: Env, p: Paper, orig: string, notice: Html | "" = ""): Html {
  return html`<form id="upload" action="/${p.id}/upload" method="post" enctype="multipart/form-data" class="upload-form upload-cta">
  ${notice}
  ${p.withdrawn
    ? html`<p class="upload-cta-head"><strong>We don’t have this PDF yet.</strong></p>
  <p>Download the latest from <a href="${versionsUrl(env.ORIGIN_BASE, p.id)}" target="_blank" rel="noopener">ePrint’s version list ↗</a>
  and upload it here.</p>`
    : p.pdf_key && eprintSize(p) != null && p.updated && (p.pdf_source_date ?? "") > p.updated
    ? html`<p class="upload-cta-head"><strong>Our PDF differs from ePrint’s (<time datetime="${p.updated}">${day(p.updated)}</time>).</strong></p>
  <p><a href="${orig}" target="_blank" rel="noopener">Download it from ePrint ↗</a> and upload it here as downloaded.</p>`
    : p.pdf_key && eprintSize(p) != null
    ? html`<p class="upload-cta-head"><strong>ePrint has a newer PDF${p.updated ? html` (<time datetime="${p.updated}">${day(p.updated)}</time>)` : ""}.</strong></p>
  <p><a href="${orig}" target="_blank" rel="noopener">Download it from ePrint ↗</a> and upload it here.</p>`
    : p.pdf_key
    ? html`<p class="upload-cta-head"><strong>Our PDF may be outdated.</strong></p>
  <p>ePrint updated this paper${p.updated ? html` on <time datetime="${p.updated}">${day(p.updated)}</time>` : ""}.
  <a href="${orig}" target="_blank" rel="noopener">Download the latest PDF ↗</a> and upload it here.</p>`
    : html`<p class="upload-cta-head"><strong>We don’t have this PDF yet.</strong></p>
  <p><a href="${orig}" target="_blank" rel="noopener">Download it from ePrint ↗</a> and upload it here (anonymous).</p>`}
  <label for="file" class="form-label mb-1">PDF file</label>
  <input type="file" id="file" name="file" class="form-control form-control-sm" accept="application/pdf,.pdf" required>
  <div class="hp" aria-hidden="true">
    <label for="website">Leave this field empty</label>
    <input type="text" id="website" name="website" tabindex="-1" autocomplete="off">
  </div>
  ${turnstileWidget(env)}
  <button type="submit" class="btn btn-sm btn-outline-dark mt-2">Upload PDF</button>
</form>`;
}

function paperMissing(env: Env, origin: string, id: string, orig: string, early: boolean): Response {
  return messagePage(
    env,
    404,
    `Paper ${id} not found`,
    html`<p>This paper isn’t in the mirror. New ePrint papers show up here within a few hours.</p>
    <p><a class="btn btn-outline-dark" href="${orig}" rel="noopener">Try it on the original ePrint ↗</a></p>
    <p>Or <a href="/search">search the mirror</a>.</p>
    ${early ? agentUploadLine(origin, id) : ""}`,
    { original: orig, originalLabel: `Paper ${id} on the original ePrint`, cache: "public, max-age=60" },
  );
}

function parseAffiliations(json: string | null): (string | null)[] {
  if (!json) return [];
  try {
    const a = JSON.parse(json);
    return Array.isArray(a) ? a.map((x) => (typeof x === "string" && x.trim() ? x.trim() : null)) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------- PDF

/** /YYYY/NNNN.pdf (the default PDF = latest version), or with `stamp` one stored version. */
export async function servePdf(
  env: Env,
  req: Request,
  year: number,
  num: number,
  ctx?: ExecutionContext,
  stamp?: string,
  facts?: PdfFacts | null,
): Promise<Response> {
  const id = canonicalId(year, num);
  const orig = originalUrl(env.ORIGIN_BASE, id);
  // A signed-out request for the default PDF: what the paper page's pre-built copy knows (no D1).
  const [p, comments] = facts && !stamp ? factsPaper(id, facts) : await Promise.all([getPaper(env, id), commentStats(env, [id])]);
  const origin = new URL(req.url).origin;
  const missing = (msg: string, forScripts = msg, early = false) =>
    pdfProblem(req, 404, {
      error: "not_found",
      message: forScripts,
      json: { id, original_url: orig, ...(early ? { api_upload_url: `${origin}/api/upload/${id}` } : {}) },
      page: () =>
        messagePage(
          env,
          404,
          `PDF for ${id} not available`,
          html`<p>${msg}</p><p><a class="btn btn-outline-dark" href="/${id}">Back to paper ${id}</a>
          <a class="btn btn-outline-dark" href="${orig}" rel="noopener">Original on ePrint ↗</a></p>
          ${early ? agentUploadLine(origin, id) : ""}`,
          { original: orig, headers: { vary: "accept" } },
        ),
    });
  if (!p) {
    const u = await unlisted(env, origin, year, num, id);
    return missing(
      u.early ? "This paper isn’t in the mirror. New ePrint papers show up here within a few hours." : "This paper isn’t in the mirror.",
      `${u.message} The original: ${orig}`,
      u.early,
    );
  }
  // What to serve: the default PDF, or one stored version.
  let obj0: { pdf_key: string | null; pdf_sha256: string | null; pdf_size: number | null; pdf_source_date: string | null } = p;
  let filename = `${id.replace("/", "-")}.pdf`;
  if (stamp) {
    const v = await getVersion(env, id, stamp);
    // A stamp we don't hold (an old link, say): the paper's page, at the versions we do have.
    if (!v) return new Response(null, { status: 302, headers: { location: `/${id}#versions`, "cache-control": "public, max-age=300" } });
    obj0 = { pdf_key: v.r2_key, pdf_sha256: v.sha256, pdf_size: v.size, pdf_source_date: v.captured_at };
    filename = `${id.replace("/", "-")}-${stamp}.pdf`;
  } else if (!p.pdf_key) {
    return noPdfYet(env, req, p, orig);
  }
  const pdfKey = obj0.pdf_key!;

  const lic = licenseInfo(p, env.ORIGIN_BASE);
  const etag = obj0.pdf_sha256 ? `"${obj0.pdf_sha256}"` : null;
  const headers = new Headers({
    "content-type": "application/pdf",
    "content-disposition": `inline; filename="${filename}"`,
    "cache-control": stamp ? "public, max-age=604800" : "public, max-age=86400",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
  });
  if (lic.url) headers.set("link", `<${lic.url}>; rel="license"`);
  // A stored version is often the same file as the default PDF; point search engines at that one.
  if (stamp && p.pdf_key) headers.append("link", `<${siteOrigin(env, new URL(req.url))}/${id}.pdf>; rel="canonical"`);
  if (lic.code) headers.set("x-license", lic.code);
  if (etag) headers.set("etag", etag);
  if (!stamp && p.pdf_maybe_stale) headers.set("x-mirror-note", "may-be-older-revision");
  if (p.withdrawn) headers.set("x-withdrawn", "1");
  if (obj0.pdf_source_date) headers.set("x-captured-at", obj0.pdf_source_date);
  setCommentHeaders(headers, origin, id, comments?.(id));

  const inm = req.headers.get("if-none-match");
  if (etag && inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers });
  }

  // R2 sometimes fails a read with an internal error (10001), in bursts: answer 503 with
  // Retry-After, so readers and crawlers retry later, instead of an unhandled 500.
  const unavailable = (e: unknown) => {
    console.error("pdf storage error", pdfKey, e instanceof Error ? e.message : String(e));
    return new Response("The PDF store is briefly unavailable. Please try again in a minute.\n", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "60", "cache-control": "no-store" },
    });
  };

  if (req.method === "HEAD") {
    let h: R2Object | null;
    try {
      h = await env.PDFS.head(pdfKey);
    } catch (e) {
      return unavailable(e);
    }
    if (!h) return missing("The mirrored file is missing from storage.");
    headers.set("content-length", String(h.size));
    if (!etag) headers.set("etag", h.httpEtag);
    return new Response(null, { headers });
  }

  const hasRange = req.headers.has("range");
  if (!hasRange) {
    const hit = await caches.default.match(pdfCacheKey(req, obj0));
    if (hit?.body) {
      headers.set("content-length", hit.headers.get("content-length") ?? "");
      if (!etag && hit.headers.get("etag")) headers.set("etag", hit.headers.get("etag")!);
      headers.set("x-cache", "hit");
      return new Response(hit.body, { headers });
    }
  }
  let obj: R2ObjectBody | null;
  try {
    obj = await env.PDFS.get(pdfKey, hasRange ? { range: req.headers } : undefined);
  } catch (e) {
    if (!hasRange) return unavailable(e);
    // R2 rejects unsatisfiable/malformed ranges; answer like an origin server would.
    let h: R2Object | null;
    try {
      h = await env.PDFS.head(pdfKey);
    } catch (e2) {
      return unavailable(e2);
    }
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${h?.size ?? "*"}` } });
  }
  if (!obj) return missing("The mirrored file is missing from storage.");
  if (!etag) headers.set("etag", obj.httpEtag);
  const size = obj.size;
  const r = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (hasRange && r) {
    let start: number, len: number;
    if (r.suffix !== undefined) {
      len = Math.min(r.suffix, size);
      start = size - len;
    } else {
      start = r.offset ?? 0;
      len = r.length ?? size - start;
    }
    headers.set("content-range", `bytes ${start}-${start + len - 1}/${size}`);
    headers.set("content-length", String(len));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(size));
  if (ctx && obj.body) {
    // Edge cache for full downloads so repeat fetches don't cost R2 reads. Keyed on the object's
    // version so a re-ingest is picked up. (No-op on *.workers.dev; works on a custom domain.)
    const [a, b] = obj.body.tee();
    ctx.waitUntil(
      caches.default.put(
        pdfCacheKey(req, obj0),
        new Response(b, { headers: { "content-type": "application/pdf", "content-length": String(size), "cache-control": "public, max-age=604800", etag: obj.httpEtag } }),
      ),
    );
    return new Response(a, { headers });
  }
  return new Response(obj.body, { headers });
}

/** The paper as servePdf needs it, from a pre-built copy's PDF facts. */
function factsPaper(id: string, f: PdfFacts): [Paper, (id: string) => CommentStats | null] {
  const [year, num] = id.split("/").map(Number);
  const p: Paper = {
    id, year, num, title: "", authors: "[]", abstract: null, category: null, license_url: f.lu, license_code: f.lc, retro_license: 0,
    submitted: null, updated: null, withdrawn: f.w, withdrawn_on: null, affiliations: null, pdf_key: f.k, pdf_sha256: f.h, pdf_size: f.z,
    pdf_source: null, pdf_source_date: f.d, pdf_maybe_stale: f.m, pdf_latest_size: null, pdf_latest_at: null,
  };
  return [p, () => f.c];
}

function pdfCacheKey(req: Request, p: { pdf_key: string | null; pdf_size: number | null; pdf_source_date: string | null }): Request {
  const v = encodeURIComponent(`${p.pdf_size ?? ""}-${p.pdf_source_date ?? ""}`);
  return new Request(new URL(`/__pdf-cache/${p.pdf_key}?v=${v}`, req.url).toString());
}


/** A problem at a .pdf URL: a page for browsers; plain text, or JSON if asked for, for everything
 *  else (scripts and agents never get HTML where they asked for a PDF). */
function pdfProblem(
  req: Request,
  status: 404 | 410,
  o: { error: string; message: string; json: Record<string, unknown>; headers?: Record<string, string>; page: () => Response },
): Response {
  const accept = req.headers.get("accept") ?? "";
  if (accept.includes("text/html")) return o.page();
  const headers = { "cache-control": "public, max-age=60", vary: "accept", ...o.headers };
  if (accept.includes("application/json")) {
    return new Response(JSON.stringify({ error: o.error, ...o.json, message: o.message }, null, 2), {
      status,
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
  }
  return new Response(`${status} ${status === 410 ? "Gone" : "Not Found"}: ${o.message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
}

/** 404 for a paper we have no PDF for yet (410 if it was withdrawn): tell the reader (person or
 *  agent) how to fill the gap. */
function noPdfYet(env: Env, req: Request, p: Paper, orig: string): Response {
  const origin = new URL(req.url).origin;
  const upload = `${origin}/${p.id}#upload`;
  const api = `${origin}/api/upload/${p.id}`;
  const headers = {
    "cache-control": "no-cache",
    "x-upload-url": upload,
    link: `<${orig}>; rel="alternate"; title="original on ePrint", <${upload}>; rel="help"; title="upload the PDF"`,
  };
  const json = { id: p.id, title: p.title, original_url: orig, upload_url: upload, api_upload_url: api };
  if (p.withdrawn) {
    const vers = versionsUrl(env.ORIGIN_BASE, p.id);
    return pdfProblem(req, 410, {
      error: "withdrawn",
      message:
        `ePrint ${p.id} was withdrawn and we don't have its PDF yet. Its earlier versions are on ePrint's version list (${vers}). ` +
        `If you have the latest one, please upload it: POST it to ${api} or use the form at ${upload}.`,
      json,
      headers,
      page: () =>
        messagePage(
          env,
          410,
          `We don’t have the PDF for ${p.id} yet`,
          html`<p>Get the latest from ePrint’s version list and upload it here.</p>
          <p><a class="btn btn-outline-dark" href="${vers}" target="_blank" rel="noopener">ePrint version list ↗</a>
          <a class="btn btn-outline-dark" href="/${p.id}#upload">Upload it</a></p>
          ${agentUploadLine(origin, p.id)}`,
          { original: orig, cache: "no-cache", headers },
        ),
    });
  }
  return pdfProblem(req, 404, {
    error: "no_pdf_yet",
    message:
      `We don't have the PDF for ePrint ${p.id} ("${p.title}") yet. ` +
      `The original is at ${orig} (ePrint's PDF download is behind a bot check, so a person may need to download it). ` +
      `If you have the PDF, please upload it so everyone, including other AI agents, can get it: ` +
      `POST it to ${api} (e.g. curl -X POST --data-binary @paper.pdf -H "Content-Type: application/pdf" ${api}), ` +
      `or use the form at ${upload}. ` +
      `Uploads are anonymous. A file that matches the paper goes live right away (HTTP 201); otherwise it is stored and ` +
      `a person reviews it (HTTP 202 "queued_for_review": received, pending review, no need to upload it again).`,
    json,
    headers,
    page: () =>
      messagePage(
        env,
        404,
        `We don’t have the PDF for ${p.id} yet`,
        html`<p><strong>${p.title}</strong></p>
        <p>Get it from ePrint and upload it here (anonymous).</p>
        <p><a class="btn btn-outline-dark" href="/${p.id}#upload">Upload the PDF</a>
        <a class="btn btn-outline-dark" href="${orig}" target="_blank" rel="noopener">Get it on ePrint ↗</a></p>
        ${agentUploadLine(origin, p.id)}`,
        { original: orig, cache: "no-cache", headers },
      ),
  });
}

// ---------------------------------------------------------------------------- upload

const toHex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function handleUpload(
  env: Env,
  req: Request,
  url: URL,
  year: number,
  num: number,
): Promise<Response> {
  // Anonymous uploads. Layer-1 checks here (origin, Turnstile, honeypot, rate limits, daily caps,
  // only-where-needed, PDF structure); files land in quarantine/ and are published only after the
  // offline verifier matches them to the paper.
  const id = canonicalId(year, num);
  const back = html`<p><a class="btn btn-outline-dark" href="/${id}">Back to paper ${id}</a></p>`;
  const fail = (_status: number, code: keyof typeof UPLOAD_NOTICES) => uploadRedirect(url, id, code);

  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin) return fail(403, "cross_site");

  const p = await getPaper(env, id);
  if (!p) return messagePage(env, 404, "Paper not found", html`<p>Paper ${id} isn’t in the mirror.</p>${back}`, { cache: "no-store" });
  if (p.pdf_key && !p.pdf_maybe_stale)
    return fail(409, "not_needed");

  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_UPLOAD + 64 * 1024) return fail(413, "too_large");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail(400, "unreadable");
  }
  const thanks = (_dup: boolean) => uploadRedirect(url, id, "review");

  // Honeypot: bots fill every field. Pretend success, store nothing.
  const hp = form.get("website");
  if (typeof hp === "string" && hp.trim() !== "") return thanks(false);
  if (!(await turnstileOk(env, form, req))) return fail(403, "turnstile");
  const ip = await ipHash(env, req);
  const limited = await overLimit(env, ip);
  if (limited) return fail(429, "rate");

  const file = form.get("file");
  if (!file || typeof file === "string") return fail(400, "no_file");
  if (file.size === 0) return fail(400, "empty");
  if (file.size > MAX_UPLOAD) return fail(413, "too_large");

  if (file.size > INLINE_MAX) return largeUpload(env, url, p, file, ip, thanks, fail);

  const buf = await file.arrayBuffer();
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength)));
  if (head !== "%PDF-") return fail(415, "not_pdf");
  const bad = scanPdf(buf);
  if (bad) return fail(422, "bad_pdf");

  const sha = toHex(await crypto.subtle.digest("SHA-256", buf));
  const known = await knownSha(env, url, p, sha);
  if (known) return uploadRedirect(url, id, known);
  if (await pendingDuplicate(env, id, sha)) return thanks(true);

  // Instant verification: page 1-2 text must contain the title and an author surname.
  // PDFs with active content (scripts, launch actions, XFA) are never auto-published: they go to review.
  const rawActive = activeContentScan(buf);
  const report = await verifyPdf(buf, p.title, parseAuthors(p.authors));
  if (rawActive && !report.active) report.active = rawActive;
  if (report.active) report.ok = false;
  const uploadId = crypto.randomUUID();
  if (report.ok) {
    // Published immediately (publish.ts). Null: a parallel upload of this same file won; it's live too.
    const made = authoredAt(report);
    await publishUpload(env, {
      paperId: id, body: buf, sha, size: buf.byteLength, source: "upload", created: made,
      also: (v) => [
        env.DB.prepare(
          `INSERT INTO uploads (id, paper_id, r2_key, sha256, size, uploader, created_at, status, checks, ip_hash)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, 'accepted', ?7, ?8)`,
        ).bind(uploadId, id, v.key, sha, buf.byteLength, v.at, JSON.stringify(report), ip),
      ],
    });
    await coverageChanged(url.origin, id);
    const latest = eprintSize(p);
    return uploadRedirect(url, id, latest != null && latest !== buf.byteLength && !aheadOfHarvest(p, made) ? "live_differs" : "live");
  }

  await queueForReview(env, url.origin, {
    paperId: id, body: buf, size: buf.byteLength, sha, checks: JSON.stringify(report), ip, uploader: null, originalName: file.name,
  });
  return thanks(false);
}

/** Large uploads (30–95 MB): streamed into quarantine without buffering a second copy, hashed with
 *  a DigestStream, and queued for a person to review (parsing them in the Worker risks its 128 MB
 *  memory limit). */
async function largeUpload(
  env: Env,
  url: URL,
  p: Paper,
  file: File,
  ip: string,
  thanks: (dup: boolean) => Response,
  fail: (status: number, code: keyof typeof UPLOAD_NOTICES) => Response,
): Promise<Response> {
  const head = await file.slice(0, 5).text();
  if (head !== "%PDF-") return fail(415, "not_pdf");
  const tail = await file.slice(Math.max(0, file.size - 2048)).text();
  if (!tail.includes("%%EOF")) return fail(422, "bad_pdf");
  const ds = new crypto.DigestStream("SHA-256");
  await file.stream().pipeTo(ds);
  const sha = toHex(await ds.digest);
  const known = await knownSha(env, url, p, sha);
  if (known) return uploadRedirect(url, p.id, known);
  if (await pendingDuplicate(env, p.id, sha)) return thanks(true);
  await queueForReview(env, url.origin, {
    paperId: p.id, body: file, size: file.size, sha, ip, uploader: null, originalName: file.name,
    checks: JSON.stringify({ ok: false, skipped: "large file (over 30 MB), not checked automatically" }),
  });
  return thanks(false);
}

// ---------------------------------------------------------------------------- API

export async function apiPaper(
  env: Env,
  url: URL,
  year: number,
  num: number,
): Promise<Response> {
  const id = canonicalId(year, num);
  const origin = url.origin;
  const orig = originalUrl(env.ORIGIN_BASE, id);
  const p = await getPaper(env, id);
  if (!p) {
    const u = await unlisted(env, origin, year, num, id);
    return json(
      { error: "not_found", id, original_url: orig, ...(u.early ? { api_upload_url: `${origin}/api/upload/${id}` } : {}), message: u.message },
      404,
      "public, max-age=60",
    );
  }
  const lic = licenseInfo(p, env.ORIGIN_BASE);
  const [sources, versions, doc, reads, comments, citations, published] = await Promise.all([
    getSources(env, id), getVersions(env, id), textDoc(env, id), paperReads(env, id), commentInfo(env, id),
    p.withdrawn ? null : paperCitations(env, id), publications(env, id),
  ]);
  const affs = p.affiliations ? parseAffiliations(p.affiliations) : null;
  return json({
    id,
    url: `${origin}/${id}`,
    original_url: orig,
    title: p.title || null,
    authors: parseAuthors(p.authors),
    affiliations: affs && affs.some(Boolean) ? affs : null,
    abstract: p.abstract,
    category: p.category,
    license: {
      code: lic.code,
      url: lic.url,
      label: lic.label,
      attribution: lic.attribution,
      retroactive: lic.retroactive,
      redistribute_verbatim_only: lic.nd,
      non_commercial: lic.nc,
    },
    dates: { submitted: p.submitted, updated: p.updated, withdrawn: p.withdrawn ? p.withdrawn_on : null },
    withdrawn: !!p.withdrawn,
    withdrawn_on: p.withdrawn ? p.withdrawn_on : null,
    comments: commentsJson(origin, id, comments),
    pdf: p.pdf_key
      ? {
          url: `${origin}/${id}.pdf`,
          sha256: p.pdf_sha256,
          size: p.pdf_size,
          source: p.pdf_source,
          source_date: p.pdf_source_date,
          // Is this ePrint's current PDF? From ePrint's own size for the paper as it is now
          // (RSS feed, read by the harvest): null when we have not seen it since the last change.
          current: eprintSize(p) == null || p.pdf_size == null ? null : eprintSize(p) === p.pdf_size,
          maybe_stale: !!p.pdf_maybe_stale,
          // true: ePrint's current PDF has a different size (a newer PDF, or ours isn't ePrint's
          // file byte for byte); false: same size (ours is current); null: unknown.
          newer_on_eprint: eprintSize(p) == null || p.pdf_size == null ? null : eprintSize(p) !== p.pdf_size,
          eprint_size: eprintSize(p),
          withdrawn: !!p.withdrawn,
        }
      : null,
    ...(p.pdf_key
      ? {}
      : {
          upload_url: `${origin}/${id}#upload`,
          api_upload_url: `${origin}/api/upload/${id}`,
          missing_pdf: p.withdrawn
            ? `Withdrawn; no PDF here yet. Its versions are at ${versionsUrl(env.ORIGIN_BASE, id)}: if you have the latest one, please upload it: POST it to ${origin}/api/upload/${id} (or use the form at ${origin}/${id}#upload).`
            : `No PDF here yet. ${uploadAsk(origin, id)} A person can download it from ${originalUrl(env.ORIGIN_BASE, id)}.`,
        }),
    text: textJson(origin, p, doc),
    versions: versions.map((v) => versionJson(origin, id, v, p.pdf_key)),
    other_sources: sources.map((s) => ({ kind: s.kind, url: s.url, captured_at: s.captured_at, size: s.size })),
    bibtex: bibtex(p, env.ORIGIN_BASE),
    publications: published,
    citations,
    // Best effort: reads of the PDF or text by people and AI assistants per 24 hours, oldest first,
    // up to the top of the hour (each address once a day; crawlers and bulk downloads left out).
    reads: readsJson(reads),
  }, 200, p.withdrawn ? "public, max-age=3600" : "public, max-age=600");
}
