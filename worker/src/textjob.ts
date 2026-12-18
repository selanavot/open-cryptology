// On-upload paper text: when a paper's default PDF changes, its text (db/text-schema.sql) is made
// again within a minute, by the open-cryptology-text Worker (worker/wrangler.text.jsonc,
// src/textworker.ts) and its container, which runs pipeline/extract_text.py's own code
// (pipeline/text_server.py). The scheduled job (.github/workflows/text.yml) stays the sweeper.
//   - publishUpload (publish.ts) sends the paper to the queue as soon as the new PDF is live, and
//     manuscripts.ts a manuscript when it or a new version is posted;
//   - sweepEvents, every 15 minutes, sends the papers of paper.version events since its last run,
//     so a PDF changed elsewhere (pipeline/repair_truncated.py) is caught too;
//   - extractPaper, the queue's consumer, one paper at a time: PDF from R2 to the container, its
//     statements into TEXT as one batch.
import type { Env } from "./db";
import { MANUSCRIPT_ID, pageRowid, textKey } from "./fulltext";

export interface TextMessage {
  paper: string;
}

const MAX_PAGE = 9999;
const CURSOR = "text_events_after"; // meta: the last events.id sweepEvents has sent

/** Queue the paper's text to be made again (its default PDF changed). Never throws: the sweeps catch a miss. */
export async function queueText(env: Env, paperId: string): Promise<void> {
  if (!env.TEXT_QUEUE) return;
  try {
    await env.TEXT_QUEUE.send({ paper: paperId });
  } catch (e) {
    console.error(`text queue: ${paperId}: ${e}`);
  }
}

/** Send the papers of paper.version events newer than the cursor, and manuscripts posted, changed or removed. The first run only sets the cursor. */
export async function sweepEvents(env: Env): Promise<number> {
  const cur = await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(CURSOR).first<string>("value");
  const setCursor = (id: number) =>
    env.DB.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(CURSOR, String(id)).run();
  if (cur == null) {
    const top = await env.DB.prepare("SELECT coalesce(max(id), 0) AS m FROM events").first<number>("m");
    await setCursor(top ?? 0);
    return 0;
  }
  const rows = (
    await env.DB.prepare("SELECT id, target FROM events WHERE id > ?1 AND type IN ('paper.version', 'manuscript.new', 'manuscript.version', 'manuscript.removed') ORDER BY id LIMIT 500")
      .bind(Number(cur))
      .all<{ id: number; target: string }>()
  ).results;
  if (!rows.length) return 0;
  const papers = [...new Set(rows.map((r) => r.target).filter(Boolean))];
  for (let i = 0; i < papers.length; i += 100) await env.TEXT_QUEUE!.sendBatch(papers.slice(i, i + 100).map((paper) => ({ body: { paper } })));
  await setCursor(rows[rows.length - 1].id);
  return papers.length;
}

/** The paper row the container needs for its statements (extract_text.paper_stmts). A manuscript's year
 *  and num are its textKey (fulltext.ts). */
export interface PaperRow {
  id: string;
  year: number;
  num: number;
  title: string;
  authors: string;
  abstract: string | null;
}

/** POST the PDF to the container's /extract (text_server.py). */
export type Extract = (pdf: ReadableStream, size: number, row: PaperRow) => Promise<Response>;

type Stmt = [string, unknown[]];

// The statements extract_text.paper_stmts (short=True) and delete_stmts write, and what each may
// touch: only this paper's rows. The container parses untrusted PDFs, so its answer is checked
// before it reaches D1. A change to that SQL fails here (and in test/textjob.test.ts) until this
// list follows it.
const TEMPLATES: Record<string, (p: unknown[], r: (page: number) => number, id: string) => boolean> = {
  "DELETE FROM paper_fts WHERE rowid = CAST(?1 AS INTEGER)": (p, r) => p.length === 1 && p[0] === r(0),
  "DELETE FROM pages_fts WHERE rowid BETWEEN CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)": (p, r) =>
    p.length === 2 && p[0] === r(1) && p[1] === r(MAX_PAGE),
  "INSERT INTO pages_fts (rowid, body) VALUES (CAST(?1 AS INTEGER), ?2)": (p, r) =>
    p.length === 2 && typeof p[0] === "number" && p[0] >= r(1) && p[0] <= r(MAX_PAGE) && typeof p[1] === "string",
  "INSERT INTO paper_fts (rowid, title, authors, abstract, body) SELECT CAST(?1 AS INTEGER), ?2, ?3, ?4, substr(coalesce(group_concat(body, char(10) || char(10)), ''), 1, 1000000) FROM (SELECT body FROM pages_fts WHERE rowid BETWEEN CAST(?5 AS INTEGER) AND CAST(?6 AS INTEGER) ORDER BY rowid)":
    (p, r) => p.length === 6 && p[0] === r(0) && p[4] === r(1) && p[5] === r(MAX_PAGE),
  "INSERT INTO docs (paper_id, pdf_sha256, extractor, pages, chars, extracted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (paper_id) DO UPDATE SET pdf_sha256 = excluded.pdf_sha256, extractor = excluded.extractor, pages = excluded.pages, chars = excluded.chars, extracted_at = excluded.extracted_at":
    (p, _r, id) => p.length === 6 && p[0] === id,
  "DELETE FROM docs WHERE paper_id = ?1": (p, _r, id) => p.length === 1 && p[0] === id,
};

/** Throws unless every statement is one extract_text.py writes, for this paper only. */
export function checkStmts(stmts: unknown, year: number, num: number, id: string): Stmt[] {
  const r = (page: number) => pageRowid(year, num, page);
  if (!Array.isArray(stmts) || !stmts.length) throw new Error("no statements");
  for (const s of stmts) {
    const ok = Array.isArray(s) && s.length === 2 && typeof s[0] === "string" && Array.isArray(s[1]) && TEMPLATES[s[0]]?.(s[1], r, id);
    if (!ok) throw new Error(`unexpected statement: ${JSON.stringify(s).slice(0, 200)}`);
  }
  return stmts as Stmt[];
}

/** The paper's text gone: its pages, its ranking row and its docs row (as extract_text.delete_stmts). */
function deleteText(text: D1Database, id: string, year: number, num: number) {
  return text.batch([
    text.prepare("DELETE FROM pages_fts WHERE rowid BETWEEN CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)").bind(pageRowid(year, num, 1), pageRowid(year, num, MAX_PAGE)),
    text.prepare("DELETE FROM paper_fts WHERE rowid = CAST(?1 AS INTEGER)").bind(pageRowid(year, num, 0)),
    text.prepare("DELETE FROM docs WHERE paper_id = ?1").bind(id),
  ]);
}

/**
 * Make the paper's text match its default PDF now. Returns what was done, for the log. Throws on
 * a failure worth retrying (container or D1 errors).
 */
export async function extractPaper(env: Env, paperId: string, extract: Extract): Promise<string> {
  const text = env.TEXT!;
  const key = textKey(paperId);
  if (!key) return "not a paper id";
  const [year, num] = key;
  // A manuscript's text is its latest version's; a removed one has none.
  const p = await env.DB.prepare(
    MANUSCRIPT_ID.test(paperId)
      ? `SELECT m.id, v.title, v.authors, v.abstract, v.file_key AS pdf_key, lower(v.sha256) AS sha FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id
          WHERE m.id = ?1 AND m.removed_at IS NULL ORDER BY v.v DESC LIMIT 1`
      : "SELECT id, title, authors, abstract, pdf_key, lower(pdf_sha256) AS sha FROM papers WHERE id = ?1",
  )
    .bind(paperId)
    .first<PaperRow & { pdf_key: string | null; sha: string | null }>();
  if (!p?.pdf_key) {
    await deleteText(text, paperId, year, num);
    return "no PDF: text removed";
  }
  const doc = await text.prepare("SELECT lower(pdf_sha256) AS sha FROM docs WHERE paper_id = ?1").bind(paperId).first<{ sha: string }>();
  if (doc && p.sha && doc.sha === p.sha) return "text already from this PDF";
  const obj = await env.PDFS.get(p.pdf_key);
  if (!obj) return `no file at ${p.pdf_key}`; // nothing to retry; the scheduled job reports it
  const row: PaperRow = { id: p.id, year, num, title: p.title, authors: p.authors, abstract: p.abstract };
  const res = await extract(obj.body, obj.size, row);
  if (res.status === 422) return `broken PDF: ${((await res.json()) as { broken: string }).broken}`;
  if (!res.ok) throw new Error(`container: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const out = (await res.json()) as { sha256: string; extractor: string; pages: number; ocr: number; stmts: unknown };
  const stmts = checkStmts(out.stmts, year, num, paperId);
  await text.batch(stmts.map(([sql, params]) => text.prepare(sql).bind(...params)));
  return `${out.pages} pages${out.ocr ? `, ${out.ocr} by OCR` : ""} (${out.extractor})`;
}

/** The queue's consumer: one paper at a time; a failure is retried with a growing delay. */
export async function handleBatch(batch: MessageBatch<TextMessage>, env: Env, extract: Extract): Promise<void> {
  for (const msg of batch.messages) {
    const id = String(msg.body?.paper ?? "");
    const t0 = Date.now();
    try {
      console.log(`text ${id}: ${await extractPaper(env, id, extract)}, ${Date.now() - t0} ms`);
      msg.ack();
    } catch (e) {
      console.error(`text ${id}: try ${msg.attempts} failed: ${e}`);
      msg.retry({ delaySeconds: Math.min(900, 60 * 2 ** (msg.attempts - 1)) });
    }
  }
}
