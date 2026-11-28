// Uploads for a paper marked "may be outdated" (apiupload.ts, paper.ts): a live upload that still
// differs from ePrint's current PDF size says so, and names a viewer or print-to-PDF re-save.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { makePdf } from "./makepdf";
import { resavedBy, verifyPdf } from "../src/verify";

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
