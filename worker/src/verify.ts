import { getDocumentProxy } from "unpdf";
import { joinItems, matchPaper, type TextItem } from "./match";
import { pdfIntegrity } from "./pdfcheck";
import { activeContentScan } from "./uploadguard";

// Instant upload verification: does this PDF look like the paper it was uploaded for?
// Extract the text of the first two pages and require most of the title's words together near the
// top of a page, plus an author's name (matching rules: match.ts, measured with
// pipeline/verify_bench.mjs). Passing uploads are published immediately; others stay in quarantine
// for review. The same parse also looks for active content (scripts, XFA forms) that the
// raw-byte scan in uploadguard.ts can't see inside compressed object streams.
// Only pages 1-2 are read, so pdf.js would happily verify a file that is cut off after them (it
// rebuilds a damaged cross-reference table): the end of the file is checked first (pdfcheck.ts).

export interface VerifyReport {
  ok: boolean;
  titleScore: number; // fraction of significant title words found together near the top of page 1 or 2
  authorHit: string | null; // first author name found, if any
  pages: number;
  /** Pages 1-2 have no readable text (scan, or fonts without a Unicode map). */
  noText?: boolean;
  /** Set when the PDF carries active content; the upload must be rejected. */
  active?: string;
  /** The PDF's Producer / Creator (document information), to spot re-saved copies (resavedBy). */
  producer?: string;
  /** When the PDF says it was created (document information), ISO UTC (pdfDate). */
  created?: string;
  error?: string;
}

// Programs whose name in Producer/Creator means the file was written by a viewer or a print
// dialog, not by the authors' toolchain: an opened-and-saved or printed copy. Such a copy has the
// right content but not ePrint's bytes, so it never matches ePrint's PDF size and the paper stays
// "may be outdated" (2026/856: PDFium; 2026/2863: Skia, a browser's print-to-PDF).
const RESAVERS: [RegExp, string][] = [
  [/\bPDFium\b/i, "PDFium (Chrome's PDF viewer)"],
  [/\bSkia\b/i, "Skia (a browser's print to PDF)"],
  [/Microsoft: Print To PDF/i, "Microsoft Print to PDF"],
  [/Quartz PDFContext/i, "macOS Quartz (Preview or print to PDF)"],
  [/\bcairo\b/i, "cairo (print to PDF)"],
];

/** The viewer or print dialog that wrote this PDF, from its Producer/Creator, or null. */
export function resavedBy(producer: string | null | undefined): string | null {
  if (!producer) return null;
  for (const [re, name] of RESAVERS) if (re.test(producer)) return name;
  return null;
}

/** A PDF date ("D:20261212145011Z", "D:20261208102542-05'00'") as ISO UTC, or null. One without a
 *  time zone is read as the earliest moment it can mean (UTC+14), so "created after" holds wherever
 *  it was written. */
export function pdfDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*(?:(Z)|([+-])(\d{2})'?(\d{2})?)?/i.exec(raw);
  if (!m) return null;
  const n = (v: string | undefined, d: number) => (v == null ? d : Number(v));
  const offset = m[7] ? 0 : m[8] ? (m[8] === "-" ? -1 : 1) * (n(m[9], 0) * 60 + n(m[10], 0)) : 14 * 60;
  const ms = Date.UTC(n(m[1], 0), n(m[2], 1) - 1, n(m[3], 1), n(m[4], 0), n(m[5], 0), n(m[6], 0)) - offset * 60_000;
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d+Z$/, "Z") : null;
}

/** When the authors' toolchain wrote the file: its creation date, unless a viewer or print dialog
 *  wrote it (those stamp the moment of the re-save). */
export const authoredAt = (r: { created?: string; producer?: string } | null | undefined): string | null =>
  r?.created && !resavedBy(r.producer) ? r.created : null;

/** "Producer / Creator" and the creation date from the document information dictionary (any may be
 *  missing; a creation date more than a day ahead of now is a wrong clock and is dropped). */
async function docInfo(pdf: Doc): Promise<{ producer?: string; created?: string }> {
  try {
    const info = (await pdf.getMetadata()).info as { Producer?: unknown; Creator?: unknown; CreationDate?: unknown };
    const parts = [info.Producer, info.Creator].filter((v): v is string => typeof v === "string" && v.trim() !== "");
    const created = pdfDate(info.CreationDate);
    return {
      ...(parts.length ? { producer: [...new Set(parts.map((v) => v.trim()))].join(" / ").slice(0, 200) } : {}),
      ...(created && Date.parse(created) < Date.now() + 86_400_000 ? { created } : {}),
    };
  } catch {
    return {};
  }
}

/** Only these pages are read: the title and authors are on page 1 (2 for cover sheets). */
const TEXT_PAGES = 2;

type Doc = Awaited<ReturnType<typeof getDocumentProxy>>;

/** Document-level scripts or XFA forms: things that can run code in a reader and a paper never
 *  needs. Attachments are allowed (see uploadguard.ts). */
async function activeContent(pdf: Doc): Promise<string | null> {
  if (await pdf.getJSActions()) return "scripts";
  if (pdf.isPureXfa) return "XFA forms";
  return null;
}

/** Pages checked for page-level scripts by inspectPdf (papers' scripts, if any, are document-level). */
const INSPECT_PAGES = 100;

/** The safety checks without matching against a known paper (original manuscripts): a complete,
 *  readable PDF with no active content. `problem` means unreadable or damaged; `active` names the
 *  active content found (raw bytes, document, or the first INSPECT_PAGES pages). */
export async function inspectPdf(buf: ArrayBuffer): Promise<{ pages: number; problem?: string; active?: string }> {
  const incomplete = pdfIntegrity(buf);
  if (incomplete) return { pages: 0, problem: incomplete };
  const raw = activeContentScan(buf);
  let pdf: Doc | null = null;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buf.slice(0)));
    const pages = pdf.numPages;
    if (pages < 1) return { pages, problem: "no pages" };
    const active = raw ?? (await activeContent(pdf));
    if (active) return { pages, active };
    for (let i = 1; i <= Math.min(INSPECT_PAGES, pages); i++) {
      const page = await pdf.getPage(i);
      const js = await page.getJSActions();
      page.cleanup();
      if (js) return { pages, active: "scripts" };
    }
    return { pages };
  } catch (e) {
    return { pages: 0, problem: e instanceof Error ? e.message : String(e) };
  } finally {
    await pdf?.loadingTask.destroy().catch(() => {});
  }
}

export async function verifyPdf(buf: ArrayBuffer, title: string, authors: string[]): Promise<VerifyReport> {
  const incomplete = pdfIntegrity(buf);
  if (incomplete) return { ok: false, titleScore: 0, authorHit: null, pages: 0, error: incomplete };
  let pdf: Doc | null = null;
  try {
    // pdf.js takes ownership of (detaches) the buffer it is given, so hand it a copy.
    pdf = await getDocumentProxy(new Uint8Array(buf.slice(0)));
    const pages = pdf.numPages;
    if (pages < 1) return { ok: false, titleScore: 0, authorHit: null, pages, error: "no pages" };
    const active = await activeContent(pdf);
    if (active) return { ok: false, titleScore: 0, authorHit: null, pages, active };

    const texts: string[] = [];
    for (let i = 1; i <= Math.min(TEXT_PAGES, pages); i++) {
      const page = await pdf.getPage(i);
      if (await page.getJSActions()) return { ok: false, titleScore: 0, authorHit: null, pages, active: "scripts" };
      const tc = await page.getTextContent();
      texts.push(joinItems(tc.items as TextItem[]));
      page.cleanup();
    }
    return { ...matchPaper(texts, title, authors), pages, ...(await docInfo(pdf)) };
  } catch (e) {
    return { ok: false, titleScore: 0, authorHit: null, pages: 0, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await pdf?.loadingTask.destroy().catch(() => {});
  }
}
