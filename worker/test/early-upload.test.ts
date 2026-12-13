// A PDF sent for a paper that isn't listed yet (early.ts): held, never served, then checked when
// the paper is listed: live if it matches, to a person if it doesn't, dropped if not needed.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker, type TestWorker } from "./harness";
import { makePdf } from "./makepdf";
import { HELD, holdable, settleHeld } from "../src/early";

const Y = new Date().getUTCFullYear();
const LISTED = `${Y}/100`;
const NEW = `${Y}/107`;
const TITLE = "Succinct Arguments from Lattice Commitments";
const AUTHORS = ["Ada Lovelace", "Alan Turing"];
const pdf = (title = TITLE) => makePdf({ pages: [[title, AUTHORS.join(" and "), "Abstract. We build succinct arguments."]] });

const upload = (t: TestWorker, id: string, body: ArrayBuffer) =>
  t.fetch(`/api/upload/${id}`, { method: "POST", body, headers: { "content-type": "application/pdf" } });
const uploads = (t: TestWorker, id = NEW) =>
  t.d1.rows<{ status: string; r2_key: string; checks: string | null }>("SELECT status, r2_key, checks FROM uploads WHERE paper_id = ?1 ORDER BY created_at", id);
const quarantined = (t: TestWorker) => [...t.r2.objects.keys()].filter((k) => k.startsWith("quarantine/"));
/** The harvest brings the paper. */
function list(t: TestWorker, id = NEW) {
  t.paper(id, AUTHORS);
  t.d1.run("UPDATE papers SET title = ?2 WHERE id = ?1", id, TITLE);
}
async function world() {
  const t = await testWorker();
  t.paper(LISTED, ["Ada"]);
  return t;
}

test("only a number that can be a new paper is taken ahead of its listing", async () => {
  const t = await world();
  assert.equal(await holdable(t.env, Y, 101), true);
  assert.equal(await holdable(t.env, Y, 100 + HELD.ahead), true);
  assert.equal(await holdable(t.env, Y, 101 + HELD.ahead), false);
  assert.equal(await holdable(t.env, Y - 3, 5), false);
  assert.equal(await holdable(t.env, Y - 1, 5, new Date(Date.UTC(Y, 0, 3))), true); // early January
  assert.equal(await holdable(t.env, Y - 1, 5, new Date(Date.UTC(Y, 5, 3))), false);

  const far = await upload(t, `${Y}/9999`, pdf());
  assert.equal(far.status, 404);
  assert.equal(quarantined(t).length, 0);
});

test("an early upload is held: kept once, never served", async () => {
  const t = await world();
  const res = await upload(t, NEW, pdf());
  assert.equal(res.status, 202);
  const j = (await res.json()) as { status: string; message: string };
  assert.equal(j.status, "held");
  assert.match(j.message, /no need to upload it again/);
  assert.deepEqual(uploads(t).map((u) => u.status), ["held"]);
  assert.equal(quarantined(t).length, 1);

  const again = await upload(t, NEW, pdf());
  assert.equal(again.status, 202);
  assert.match(((await again.json()) as { message: string }).message, /already received this exact file/);
  assert.equal(uploads(t).length, 1);

  assert.equal((await t.get(`/${NEW}.pdf`)).status, 404);
  assert.equal((await upload(t, NEW, new TextEncoder().encode("not a pdf").buffer as ArrayBuffer)).status, 415);

  // Nothing happens until the paper is listed.
  assert.deepEqual(await settleHeld(t.env, ORIGIN), { live: 0, review: 0, dropped: 0, expired: 0 });
  assert.deepEqual(uploads(t).map((u) => u.status), ["held"]);
});

test("at most a few files are held for one paper", async () => {
  const t = await world();
  for (let i = 0; i < HELD.perPaper; i++) assert.equal((await upload(t, NEW, pdf(`${TITLE} ${i}`))).status, 202);
  const more = await upload(t, NEW, pdf(`${TITLE} more`));
  assert.equal(more.status, 429);
  assert.equal(((await more.json()) as { error: string }).error, "held_full");
  assert.equal(quarantined(t).length, HELD.perPaper);
});

test("once the paper is listed, a matching file goes live", async () => {
  const t = await world();
  await upload(t, NEW, pdf());
  list(t);
  assert.deepEqual(await settleHeld(t.env, ORIGIN), { live: 1, review: 0, dropped: 0, expired: 0 });
  const [u] = uploads(t);
  assert.equal(u.status, "accepted");
  assert.match(u.r2_key, new RegExp(`^pdf/${NEW}/upload-`));
  assert.equal(quarantined(t).length, 0);
  const got = await t.get(`/${NEW}.pdf`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "application/pdf");
  assert.equal(t.d1.rows("SELECT 1 FROM events WHERE type = 'paper.version' AND target = ?1", NEW).length, 1);
});

test("once the paper is listed, a file that doesn't match waits for a person", async () => {
  const t = await world();
  await upload(t, NEW, pdf("A Different Paper Entirely About Isogenies"));
  list(t);
  assert.deepEqual(await settleHeld(t.env, ORIGIN), { live: 0, review: 1, dropped: 0, expired: 0 });
  const [u] = uploads(t);
  assert.equal(u.status, "pending");
  assert.equal(JSON.parse(u.checks ?? "{}").ok, false);
  assert.equal(quarantined(t).length, 1); // where /review reads it
  assert.equal((await t.get(`/${NEW}.pdf`)).status, 404);
  assert.equal(t.mail.filter((m) => /waiting for review/.test(m.subject)).length, 1);
});

test("a held file is dropped when the paper already has a PDF, or never appears", async () => {
  const t = await world();
  await upload(t, NEW, pdf());
  list(t);
  t.d1.run("UPDATE papers SET pdf_key = 'pdf/x.pdf', pdf_sha256 = 'abc', pdf_size = 1 WHERE id = ?1", NEW);
  assert.deepEqual(await settleHeld(t.env, ORIGIN), { live: 0, review: 0, dropped: 1, expired: 0 });
  assert.deepEqual(uploads(t).map((u) => u.status), ["rejected"]);
  assert.equal(quarantined(t).length, 0);

  const never = `${Y}/108`;
  await upload(t, never, pdf());
  t.d1.run("UPDATE uploads SET created_at = ?2 WHERE paper_id = ?1", never, new Date(Date.now() - (HELD.days + 1) * 86400e3).toISOString());
  assert.deepEqual(await settleHeld(t.env, ORIGIN), { live: 0, review: 0, dropped: 0, expired: 1 });
  assert.deepEqual(uploads(t, never).map((u) => u.status), ["rejected"]);
  assert.equal(quarantined(t).length, 0);
});
