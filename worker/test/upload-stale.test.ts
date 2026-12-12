// Uploads for a paper marked "may be outdated" (apiupload.ts, paper.ts): a live upload that still
// differs from ePrint's current PDF size says so, and names a viewer or print-to-PDF re-save. One
// written after the ePrint version that size belongs to isn't flagged; the harvest checks it.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testWorker } from "./harness";
import { makePdf } from "./makepdf";
import { authoredAt, pdfDate, resavedBy, verifyPdf } from "../src/verify";

const PIPELINE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "pipeline");
const hasPython = spawnSync("python3", ["--version"]).status === 0;

const ID = "2026/856";
const TITLE = "Succinct Arguments from Lattice Commitments";
const AUTHORS = ["Ada Lovelace", "Alan Turing"];
const pdf = (info?: Record<string, string>) =>
  makePdf({ pages: [[TITLE, AUTHORS.join(" and "), "Abstract. We build succinct arguments."]], info });

/** A paper whose old copy is flagged, with ePrint's current PDF size known from the RSS feed. */
async function flagged(eprintSize: number) {
  const t = await testWorker();
  t.paper(ID, AUTHORS);
  t.d1.run(
    `UPDATE papers SET title = ?2, updated = '2026-11-26T18:04:57Z', pdf_key = 'pdf/2026/856/old.pdf', pdf_size = 1,
       pdf_source = 'upload', pdf_source_date = '2026-11-14T03:35:38Z', pdf_maybe_stale = 1,
       pdf_latest_size = ?3, pdf_latest_at = '2026-11-26T18:04:57Z' WHERE id = ?1`,
    ID, TITLE, eprintSize,
  );
  return t;
}

const upload = (t: Awaited<ReturnType<typeof testWorker>>, body: ArrayBuffer) =>
  t.fetch(`/api/upload/${ID}`, { method: "POST", body, headers: { "content-type": "application/pdf" } });

const staleFlag = (t: Awaited<ReturnType<typeof testWorker>>) =>
  t.d1.rows<{ s: number }>("SELECT pdf_maybe_stale AS s FROM papers WHERE id = ?1", ID)[0].s;

test("resavedBy: names viewers and print dialogs, not authors' toolchains", () => {
  assert.match(resavedBy("PDFium") ?? "", /PDFium/);
  assert.match(resavedBy("Skia/PDF m131 / Mozilla/5.0 Chrome") ?? "", /Skia/);
  assert.match(resavedBy("macOS Version 15.5 (Build 24F74) Quartz PDFContext") ?? "", /Quartz/);
  assert.match(resavedBy("Microsoft: Print To PDF") ?? "", /Print to PDF/);
  assert.equal(resavedBy("pdfTeX-1.40.29 / LaTeX with hyperref"), null);
  assert.equal(resavedBy("LuaTeX-1.17.0"), null);
  assert.equal(resavedBy(undefined), null);
});

test("verifyPdf reports the Producer / Creator", async () => {
  const r = await verifyPdf(pdf({ Producer: "PDFium", Creator: "PDFium" }), TITLE, AUTHORS);
  assert.equal(r.ok, true);
  assert.equal(r.producer, "PDFium");
  const tex = await verifyPdf(pdf({ Producer: "pdfTeX-1.40.29", Creator: "LaTeX with hyperref" }), TITLE, AUTHORS);
  assert.equal(tex.producer, "pdfTeX-1.40.29 / LaTeX with hyperref");
  assert.equal((await verifyPdf(pdf(), TITLE, AUTHORS)).producer, undefined);
});

test("a live upload that differs from ePrint's size stays flagged and says why", async () => {
  const t = await flagged(7750130);
  const res = await upload(t, pdf({ Producer: "PDFium", Creator: "PDFium" }));
  assert.equal(res.status, 201);
  const j = (await res.json()) as Record<string, unknown>;
  assert.equal(j.status, "live");
  assert.equal(j.maybe_stale, true);
  assert.deepEqual(j.eprint_pdf, { size: 7750130, as_of: "2026-11-26T18:04:57Z" });
  assert.match(String(j.resaved_by), /PDFium/);
  assert.match(String(j.message), /exactly as downloaded/);
  assert.equal(staleFlag(t), 1);
  const page = await t.text(`/${ID}`);
  assert.match(page, /Our PDF differs from ePrint’s/);
  assert.doesNotMatch(page, /ePrint has a newer PDF/);
  const missing = (await (await t.get("/api/missing?status=outdated")).json()) as { results: { id: string; eprint_size: number }[] };
  assert.equal(missing.results.find((r) => r.id === ID)?.eprint_size, 7750130);
});

test("a live upload of ePrint's exact size clears the flag", async () => {
  const body = pdf({ Producer: "pdfTeX-1.40.29" });
  const t = await flagged(body.byteLength);
  const res = await upload(t, body);
  assert.equal(res.status, 201);
  const j = (await res.json()) as Record<string, unknown>;
  assert.equal(j.maybe_stale, false);
  assert.equal(j.resaved_by, undefined);
  assert.equal(staleFlag(t), 0);
});

// ePrint's size (flagged()) is of its 2026-11-26 version. A file written after that is most likely
// a revision posted since the last harvest (2026/3265).
const AFTER = "D:20261127090000Z";
const BEFORE = "D:20261120090000Z";

test("pdfDate: PDF dates as ISO UTC; without a zone, the earliest moment it can mean", () => {
  assert.equal(pdfDate("D:20261212145011Z"), "2026-12-12T14:50:11Z");
  assert.equal(pdfDate("D:20261208102542-05'00'"), "2026-12-08T15:25:42Z");
  assert.equal(pdfDate("D:20261208102542+09'30'"), "2026-12-08T00:55:42Z");
  assert.equal(pdfDate("D:20261208102542"), "2026-12-07T20:25:42Z");
  assert.equal(pdfDate("D:2026"), "2025-12-31T10:00:00Z");
  assert.equal(pdfDate("yesterday"), null);
  assert.equal(pdfDate(undefined), null);
});

test("verifyPdf reports the creation date; a viewer's re-save doesn't count as the authors'", async () => {
  const r = await verifyPdf(pdf({ Producer: "pdfTeX-1.40.29", CreationDate: AFTER }), TITLE, AUTHORS);
  assert.equal(r.created, "2026-11-27T09:00:00Z");
  assert.equal(authoredAt(r), "2026-11-27T09:00:00Z");
  assert.equal(authoredAt({ created: r.created, producer: "PDFium" }), null);
  assert.equal(authoredAt(await verifyPdf(pdf(), TITLE, AUTHORS)), null);
  // A wrong clock: a date in the future says nothing.
  assert.equal((await verifyPdf(pdf({ CreationDate: "D:20990101000000Z" }), TITLE, AUTHORS)).created, undefined);
});

test("an upload written after the ePrint version our size is of isn't flagged", async () => {
  const t = await flagged(7750130);
  const res = await upload(t, pdf({ Producer: "pdfTeX-1.40.29", CreationDate: AFTER }));
  assert.equal(res.status, 201);
  const j = (await res.json()) as Record<string, unknown>;
  assert.equal(j.status, "live");
  assert.equal(j.maybe_stale, false);
  assert.equal(j.message, undefined);
  assert.equal(staleFlag(t), 0);
  assert.doesNotMatch(await t.text(`/${ID}`), /differs from ePrint|newer PDF|may be outdated/);
  // Until the next harvest we don't know ePrint's current size.
  const paper = (await (await t.get(`/api/papers/${ID}`)).json()) as { pdf: Record<string, unknown> };
  assert.equal(paper.pdf.maybe_stale, false);
  assert.equal(paper.pdf.current, null);
  assert.equal(paper.pdf.newer_on_eprint, null);
  assert.equal(paper.pdf.eprint_size, null);
  const missing = (await (await t.get("/api/missing?status=outdated")).json()) as { results: { id: string }[] };
  assert.equal(missing.results.find((r) => r.id === ID), undefined);
});

test("written before that version, or re-saved by a viewer since: still flagged", async () => {
  const old = await flagged(7750130);
  const a = (await (await upload(old, pdf({ Producer: "pdfTeX-1.40.29", CreationDate: BEFORE }))).json()) as Record<string, unknown>;
  assert.equal(a.maybe_stale, true);
  assert.equal(staleFlag(old), 1);
  const resaved = await flagged(7750130);
  const b = (await (await upload(resaved, pdf({ Producer: "Quartz PDFContext", CreationDate: AFTER }))).json()) as Record<string, unknown>;
  assert.equal(b.maybe_stale, true);
  assert.match(String(b.resaved_by), /Quartz/);
  assert.equal(staleFlag(resaved), 1);
});

test("the harvest flags such an upload when ePrint turns out unchanged", { skip: !hasPython && "no python3" }, async () => {
  const code = `import sys; sys.path.insert(0, ${JSON.stringify(PIPELINE)}); import harvest_remote as h; print(h.RECHECK_SIZE)`;
  const py = spawnSync("python3", ["-I", "-c", code], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  const recheck = (t: Awaited<ReturnType<typeof testWorker>>, started: string) => t.d1.run(py.stdout.trim(), started);
  const uploaded = async () => {
    const t = await flagged(7750130);
    await upload(t, pdf({ Producer: "pdfTeX-1.40.29", CreationDate: AFTER }));
    assert.equal(staleFlag(t), 0);
    return t;
  };
  const later = new Date(Date.now() + 60_000).toISOString();

  // A run that started before the upload leaves it for the next one.
  const t = await uploaded();
  recheck(t, "2026-11-27T00:00:00Z");
  assert.equal(staleFlag(t), 0);
  // The next run: the paper's datestamp did not move, so ePrint still has the PDF of that size.
  recheck(t, later);
  assert.equal(staleFlag(t), 1);
  const page = await t.text(`/${ID}`);
  assert.match(page, /Our PDF differs from ePrint’s/);

  // ePrint did post a revision: the datestamp moved, and the old size no longer counts.
  const revised = await uploaded();
  revised.d1.run("UPDATE papers SET updated = '2026-11-27T08:30:00Z' WHERE id = ?1", ID);
  recheck(revised, later);
  assert.equal(staleFlag(revised), 0);
});
