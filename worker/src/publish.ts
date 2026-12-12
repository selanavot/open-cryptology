// Making an uploaded PDF a paper's live copy: the one path for verified uploads (paper.ts, the web
// form), the agent API (apiupload.ts) and a maintainer's approval (review.ts).
// A version's stamp is its capture time to the second (/YYYY/NNNN/versions/<stamp>.pdf), so two
// uploads of one paper in the same second would share it. Here the file goes under a key no other
// upload can have, the stamp is the next second no version of the paper holds, and the version row,
// the paper's pointer and the stream event are one batch: if a parallel upload takes the stamp
// first, the batch fails as a whole and is tried again with the next second.
import { randomId } from "./auth";
import { STALE_AFTER_UPLOAD, type Env } from "./db";
import { paperVersionEvent } from "./events";
import { queueText } from "./textjob";

const TRIES = 5;
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export interface Published {
  stamp: string;
  key: string;
  at: string; // ISO, the version's capture time
}

/**
 * Store `body` as a new version of the paper and serve it. `also` adds statements to the same batch
 * (the upload's own row). Returns null when the paper already has this file as a version (a parallel
 * upload of the same file won): nothing is changed then.
 */
export async function publishUpload(
  env: Env,
  f: {
    paperId: string;
    body: ArrayBuffer | ReadableStream;
    sha: string;
    size: number;
    source: string; // R2 metadata: 'upload' | 'upload-api'
    created?: string | null; // the PDF's own creation date (verify.ts authoredAt), for STALE_AFTER_UPLOAD
    also?: (p: Published) => D1PreparedStatement[];
  },
): Promise<Published | null> {
  const has = () => env.DB.prepare("SELECT 1 FROM versions WHERE paper_id = ?1 AND lower(sha256) = ?2").bind(f.paperId, f.sha.toLowerCase()).first();
  if (await has()) return null;
  const now = Date.now();
  const base = Math.floor(now / 1000) * 1000;
  const taken = new Set(
    (await env.DB.prepare("SELECT stamp FROM versions WHERE paper_id = ?1 AND stamp >= ?2").bind(f.paperId, stampOf(base)).all<{ stamp: string }>()).results.map((r) => r.stamp),
  );
  let s = 0;
  while (taken.has(stampOf(base + s * 1000))) s++;
  const key = `pdf/${f.paperId}/upload-${stampOf(base + s * 1000)}-${randomId(6)}.pdf`;
  await env.PDFS.put(key, f.body, {
    httpMetadata: { contentType: "application/pdf" },
    customMetadata: { paper_id: f.paperId, sha256: f.sha, source: f.source },
  });
  for (let i = 0; i < TRIES; i++, s++) {
    const at = s === 0 ? new Date(now).toISOString() : new Date(base + s * 1000).toISOString();
    const p: Published = { stamp: stampOf(base + s * 1000), key, at };
    try {
      await env.DB.batch([
        // A plain INSERT: a stamp (or the file) already there fails the whole batch.
        env.DB.prepare(
          `INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, source_url, captured_at, added_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'upload', NULL, ?6, ?6)`,
        ).bind(f.paperId, p.stamp, key, f.sha, f.size, at),
        paperVersionEvent(env, f.paperId, p.stamp, at),
        env.DB.prepare(
          `UPDATE papers SET pdf_key = ?1, pdf_sha256 = ?2, pdf_size = ?3, pdf_source = 'upload',
             pdf_source_date = ?4, pdf_maybe_stale = ${STALE_AFTER_UPLOAD} WHERE id = ?5`,
        ).bind(key, f.sha, f.size, at, f.paperId, f.created ?? null),
        ...(f.also?.(p) ?? []),
      ]);
      await queueText(env, f.paperId); // its text, from the new PDF (textjob.ts)
      return p;
    } catch (e) {
      if (!/UNIQUE/i.test(String(e))) {
        await env.PDFS.delete(key);
        throw e;
      }
      if (await has()) {
        await env.PDFS.delete(key);
        return null;
      }
    }
  }
  await env.PDFS.delete(key);
  throw new Error(`no free version stamp for ${f.paperId}`);
}
