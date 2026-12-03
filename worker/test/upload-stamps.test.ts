// Uploads of one paper that go live in the same second (publish.ts): each gets its own file and its
// own version stamp, also when they run in parallel; the same file twice becomes one version.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { makePdf } from "./makepdf";
import { publishUpload } from "../src/publish";

const ID = "2025/542";
const TITLE = "Succinct Arguments from Lattice Commitments";
const pdf = (extra: string) => makePdf({ pages: [[TITLE, "Ada Lovelace", extra]] });
const sha = async (b: ArrayBuffer) => Buffer.from(await crypto.subtle.digest("SHA-256", b)).toString("hex");

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada Lovelace"]);
  t.d1.run("UPDATE papers SET title = ?2 WHERE id = ?1", ID, TITLE);
  return t;
}
const versions = (t: Awaited<ReturnType<typeof setup>>) =>
  t.d1.rows<{ stamp: string; r2_key: string; sha256: string }>("SELECT stamp, r2_key, sha256 FROM versions WHERE paper_id = ?1 ORDER BY stamp", ID);
/** Hashed first, so parallel calls reach the database together. */
const files = (...bodies: ArrayBuffer[]) => Promise.all(bodies.map(async (body) => ({ body, sha: await sha(body), size: body.byteLength })));
const publish = (t: Awaited<ReturnType<typeof setup>>, f: { body: ArrayBuffer; sha: string; size: number }) =>
  publishUpload(t.env, { paperId: ID, ...f, source: "upload" });

test("two files in the same second: two versions, two files, the paper serves the later one", async () => {
  const t = await setup();
  const a = pdf("First."), b = pdf("Second.");
  const r = await t.fetch(`/api/upload/${ID}`, { method: "POST", body: a, headers: { "content-type": "application/pdf" } });
  assert.equal(r.status, 201, await r.clone().text());
  t.d1.run("UPDATE papers SET pdf_maybe_stale = 1 WHERE id = ?1", ID);
  const r2 = await t.fetch(`/api/upload/${ID}`, { method: "POST", body: b, headers: { "content-type": "application/pdf" } });
  assert.equal(r2.status, 201, await r2.clone().text());
  const v = versions(t);
  assert.equal(v.length, 2);
  assert.notEqual(v[0].stamp, v[1].stamp);
  assert.notEqual(v[0].r2_key, v[1].r2_key);
  for (const x of v) assert.equal(await sha(await (await t.r2.get(x.r2_key))!.arrayBuffer()), x.sha256, "each file is its own");
  const p = t.d1.rows<{ pdf_key: string }>("SELECT pdf_key FROM papers WHERE id = ?1", ID)[0];
  assert.equal(p.pdf_key, v[1].r2_key);
  assert.equal(t.d1.rows("SELECT 1 FROM uploads WHERE status = 'accepted'").length, 2);
  assert.equal(t.d1.rows("SELECT 1 FROM events WHERE type = 'paper.version'").length, 2);
});

test("in parallel: the loser of a stamp takes the next second", async () => {
  const t = await setup();
  const fs = await files(pdf("A."), pdf("B."), pdf("C."));
  const [x, y, z] = await Promise.all(fs.map((f) => publish(t, f)));
  const stamps = [x, y, z].map((p) => p!.stamp);
  assert.equal(new Set(stamps).size, 3, stamps.join(" "));
  assert.equal(versions(t).length, 3);
  assert.equal(t.r2.objects.size, 3);
  assert.deepEqual(t.d1.rows<{ v: string }>("SELECT json_extract(data, '$.version') AS v FROM events ORDER BY id").map((r) => r.v).sort(), [...stamps].sort());
});

test("the same file twice in parallel: one version, and the other file is not kept", async () => {
  const t = await setup();
  const [a] = await files(pdf("Same."));
  const out = await Promise.all([publish(t, a), publish(t, a)]);
  assert.equal(out.filter((p) => p === null).length, 1);
  assert.equal(versions(t).length, 1);
  assert.equal(t.r2.objects.size, 1);
  assert.equal(t.d1.rows("SELECT 1 FROM events").length, 1);
});
