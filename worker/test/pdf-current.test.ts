// pdf.current in the paper JSON (paper.ts): is the PDF we serve ePrint's current one? Known only
// from ePrint's own size for the paper as it is now (pdf_latest_size recorded at its `updated`).
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

const ID = "2024/194";
const UPDATED = "2026-01-30T09:06:28Z";

async function current(latest: { size: number; at: string } | null) {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  // Like 2024/194: a mirror copy dated after ePrint's last change, which says nothing by itself.
  t.d1.run(
    `UPDATE papers SET updated = ?2, pdf_key = 'pdf/2024/194.pdf', pdf_size = 689912, pdf_source = 'github-mirror',
       pdf_source_date = '2026-04-28T17:20:00Z', pdf_latest_size = ?3, pdf_latest_at = ?4,
       pdf_maybe_stale = CASE WHEN ?3 IS NOT NULL AND ?3 != 689912 THEN 1 ELSE 0 END WHERE id = ?1`,
    ID, UPDATED, latest?.size ?? null, latest?.at ?? null,
  );
  const j = (await (await t.get(`/api/papers/${ID}`)).json()) as { pdf: { current: boolean | null; maybe_stale: boolean } };
  return j.pdf;
}

test("ePrint's current PDF has another size: current is false", async () => {
  const pdf = await current({ size: 702311, at: UPDATED });
  assert.equal(pdf.current, false);
  assert.equal(pdf.maybe_stale, true);
});

test("ePrint's current PDF is the same size: current is true", async () => {
  const pdf = await current({ size: 689912, at: UPDATED });
  assert.equal(pdf.current, true);
  assert.equal(pdf.maybe_stale, false);
});

test("no size known, or one from before the last change: current is null", async () => {
  assert.equal((await current(null)).current, null);
  assert.equal((await current({ size: 689912, at: "2024-06-18T00:00:00Z" })).current, null);
});
