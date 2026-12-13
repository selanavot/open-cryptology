// A PDF sent for an ePrint paper that isn't listed here yet. The harvest brings new papers every
// 8 hours, and whoever holds the file now may not come back, so the upload API (apiupload.ts)
// takes it ahead of the listing: the file waits in quarantine as an `uploads` row with status
// 'held', and is never served. Once the paper is listed, the hourly cron checks it like any API
// upload (settleHeld): it goes live if it matches the paper, joins the review queue if it doesn't,
// and is dropped if the paper has a PDF by then. A held file whose paper never appears is deleted
// after HELD.days.
import { getPaper, knownCopy, parseAuthors, type Env } from "./db";
import { publishUpload } from "./publish";
import { notifyReview } from "./quarantine";
import { activeContentScan, REVIEW_QUEUE } from "./uploadguard";
import { authoredAt, verifyPdf } from "./verify";
import { coverageChanged } from "./years";

/** How far past a year's newest listed paper a number may be, and how much we hold. */
export const HELD = { ahead: 500, perPaper: 3, perIpPerDay: 100, total: 500, days: 14 };

/** Could ePrint YYYY/NNN be a paper the harvest hasn't brought yet? This year's numbers (in
 *  January, last year's too) up to HELD.ahead past the newest we list. */
export async function holdable(env: Env, year: number, num: number, now = new Date()): Promise<boolean> {
  const y = now.getUTCFullYear();
  if (num < 1 || !(year === y || (year === y - 1 && now.getUTCMonth() === 0))) return false;
  const max = (await env.DB.prepare("SELECT max(num) AS m FROM papers WHERE year = ?1").bind(year).first<{ m: number | null }>())?.m ?? 0;
  return num <= max + HELD.ahead;
}

/** What a 404 says about a paper we don't list: for a new one, where to send its PDF now. */
export async function unlisted(env: Env, origin: string, year: number, num: number, id: string): Promise<{ early: boolean; message: string }> {
  if (!(await holdable(env, year, num))) return { early: false, message: `ePrint ${id} isn't in the mirror.` };
  return {
    early: true,
    message:
      `ePrint ${id} isn't in the mirror yet. New ePrint papers show up here within a few hours. ` +
      `If you have its PDF, please upload it now, and it goes live once the paper is listed: POST it to ${origin}/api/upload/${id}.`,
  };
}

/** Keep a checked, well-formed PDF for a paper that isn't listed yet. The API's answer. */
export async function holdUpload(env: Env, id: string, buf: ArrayBuffer, sha: string, ip: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const say = (again: boolean) =>
    (again ? "We already received this exact file. " : "Received, thank you. ") +
    `ePrint ${id} isn't listed here yet. When it is (new papers show up within a few hours), we check this file against it, ` +
    "and it goes live if it matches. There is no need to upload it again.";
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const r = await env.DB.prepare(
    `SELECT SUM(paper_id = ?1 AND sha256 = ?2) AS same, SUM(paper_id = ?1) AS paper,
            SUM(ip_hash = ?3 AND created_at > ?4) AS mine, COUNT(*) AS total
       FROM uploads WHERE status = 'held'`,
  )
    .bind(id, sha, ip, since)
    .first<{ same: number | null; paper: number | null; mine: number | null; total: number }>();
  if (r?.same) return { status: 202, body: { status: "held", id, sha256: sha, message: say(true) } };
  if ((r?.paper ?? 0) >= HELD.perPaper || (r?.mine ?? 0) >= HELD.perIpPerDay || (r?.total ?? 0) >= HELD.total)
    return { status: 429, body: { error: "held_full", id, message: `We can't keep more files ahead of the listing right now. Please upload it once ${id} is listed.` } };
  const uploadId = crypto.randomUUID();
  const key = `quarantine/${uploadId}.pdf`;
  await env.PDFS.put(key, buf, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { paper_id: id, sha256: sha } });
  await env.DB.prepare(
    `INSERT INTO uploads (id, paper_id, r2_key, sha256, size, uploader, created_at, status, checks, ip_hash)
     VALUES (?1, ?2, ?3, ?4, ?5, 'api', ?6, 'held', NULL, ?7)`,
  )
    .bind(uploadId, id, key, sha, buf.byteLength, new Date().toISOString(), ip)
    .run();
  return { status: 202, body: { status: "held", id, sha256: sha, size: buf.byteLength, message: say(false) } };
}

interface Held {
  id: string;
  paper_id: string;
  r2_key: string;
  sha256: string;
  size: number;
}

/**
 * The cron's part: delete held files whose paper never appeared, then check up to `limit` held
 * files whose paper is now listed, oldest first, as the upload API would have.
 */
export async function settleHeld(env: Env, origin: string, limit = 5): Promise<{ live: number; review: number; dropped: number; expired: number }> {
  const out = { live: 0, review: 0, dropped: 0, expired: 0 };
  const drop = async (u: Pick<Held, "id" | "r2_key">, why: string) => {
    await env.PDFS.delete(u.r2_key);
    await env.DB.prepare("UPDATE uploads SET status = 'rejected', checks = ?2 WHERE id = ?1 AND status = 'held'")
      .bind(u.id, JSON.stringify({ held: true, dropped: why }))
      .run();
  };
  /** To a person: the file is already where the review page reads it. It joins the queue now. */
  const toReview = (u: Held, checks: unknown) =>
    env.DB.prepare("UPDATE uploads SET status = 'pending', checks = ?2, created_at = ?3 WHERE id = ?1 AND status = 'held'")
      .bind(u.id, JSON.stringify(checks), new Date().toISOString())
      .run();

  const before = new Date(Date.now() - HELD.days * 86400e3).toISOString();
  const old = await env.DB.prepare(
    `SELECT u.id, u.r2_key FROM uploads u
      WHERE u.status = 'held' AND u.created_at < ?1 AND NOT EXISTS (SELECT 1 FROM papers p WHERE p.id = u.paper_id) LIMIT 50`,
  )
    .bind(before)
    .all<Pick<Held, "id" | "r2_key">>();
  for (const u of old.results ?? []) {
    await drop(u, "the paper was never listed");
    out.expired++;
  }

  const listed = await env.DB.prepare(
    `SELECT u.id, u.paper_id, u.r2_key, u.sha256, u.size FROM uploads u JOIN papers p ON p.id = u.paper_id
      WHERE u.status = 'held' ORDER BY u.created_at, u.id LIMIT ?1`,
  )
    .bind(limit)
    .all<Held>();
  for (const u of listed.results ?? []) {
    try {
      const p = await getPaper(env, u.paper_id);
      if (!p) continue;
      if ((p.pdf_key && !p.pdf_maybe_stale) || (await knownCopy(env, p, u.sha256.toLowerCase()))) {
        await drop(u, "the paper has this PDF, or a current one");
        out.dropped++;
        continue;
      }
      const obj = await env.PDFS.get(u.r2_key);
      if (!obj) {
        await drop(u, "the file is gone");
        out.dropped++;
        continue;
      }
      const buf = await obj.arrayBuffer();
      const report = await verifyPdf(buf, p.title, parseAuthors(p.authors));
      const active = activeContentScan(buf);
      if (active && !report.active) report.active = active;
      if (report.error) {
        await drop(u, `unreadable: ${report.error.slice(0, 200)}`);
        out.dropped++;
        continue;
      }
      if (report.active || !report.ok) {
        const pending = (await env.DB.prepare("SELECT COUNT(*) AS n FROM uploads WHERE status = 'pending'").first<{ n: number }>())?.n ?? 0;
        if (pending >= REVIEW_QUEUE.pendingTotal) continue; // stays held until the queue has room
        await toReview(u, report.active ? { ...report, ok: false } : report);
        await coverageChanged(origin, p.id);
        out.review++;
        continue;
      }
      const v = await publishUpload(env, {
        paperId: p.id, body: buf, sha: u.sha256, size: u.size, source: "upload-api", created: authoredAt(report),
        also: (v) => [env.DB.prepare("UPDATE uploads SET status = 'accepted', r2_key = ?2, checks = ?3 WHERE id = ?1").bind(u.id, v.key, JSON.stringify(report))],
      });
      // Null: the paper already has this file as a version (it went live another way meanwhile).
      if (!v)
        await env.DB.prepare(
          "UPDATE uploads SET status = 'accepted', r2_key = (SELECT r2_key FROM versions WHERE paper_id = ?2 AND lower(sha256) = lower(?3)) WHERE id = ?1",
        ).bind(u.id, p.id, u.sha256).run();
      await env.PDFS.delete(u.r2_key);
      await coverageChanged(origin, p.id);
      out.live++;
    } catch (e) {
      // One file must not hold up the rest at every run: a person looks at it instead.
      console.error("held upload", u.paper_id, u.id, e instanceof Error ? e.message : String(e));
      const moved = await toReview(u, { ok: false, error: `could not be checked when the paper was listed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) }).catch(() => null);
      if (moved?.meta.changes) out.review++;
    }
  }
  if (out.review) await notifyReview(env, origin);
  return out;
}
