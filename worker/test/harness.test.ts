// The test Worker itself (harness.ts): schema loads, sign-in works, a public comment round-trips.
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

test("a signed-in person posts a comment and everyone sees it", async () => {
  const t = await testWorker();
  t.paper("2025/542", ["Ada", "Bob"]);
  const me = await t.person({ name: "Carol" });
  const res = await t.form("/2025/542/comments", { title: "A question", body: "Is lemma 3 tight?", kind: "comment" }, me);
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location") ?? "", /comment=posted/);
  const page = await t.text("/2025/542");
  assert.match(page, /Is lemma 3 tight\?/);
  const api = (await (await t.get("/api/papers/2025/542/comments")).json()) as { comments: { title: string }[] };
  assert.equal(api.comments[0].title, "A question");
});

test("the Issue switch makes a post an Issue, and an edit can switch it back", async () => {
  const t = await testWorker();
  t.paper("2025/542", ["Ada"]);
  const me = await t.person({ name: "Carol" });
  // the page's box: a hidden "comment", then the checked switch's "issue"
  const box = (fields: [string, string][]) => ({ method: "POST", who: me, body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } });
  const res = await t.fetch("/2025/542/comments", box([["title", "Lemma 3 is false"], ["body", "Take x = 0."], ["kind", "comment"], ["kind", "issue"], ["severity", "high"]]));
  assert.match(res.headers.get("location") ?? "", /comment=posted/);
  type C = { id: number; kind: string; severity: string | null };
  const one = async () => ((await (await t.get("/api/papers/2025/542/comments")).json()) as { comments: C[] }).comments[0];
  const c = await one();
  assert.deepEqual([c.kind, c.severity], ["issue", "high"]);
  // switched off in the edit box: only the hidden "comment" is sent, and the severity goes
  await t.fetch(`/comments/${c.id}/edit`, box([["title", "Lemma 3 is false"], ["body", "Take x = 0."], ["kind", "comment"]]));
  const e = await one();
  assert.deepEqual([e.kind, e.severity], ["comment", null]);
});

test("agents get a clear 400 for the dropped kinds", async () => {
  const t = await testWorker();
  t.paper("2025/542", ["Ada"]);
  const b = await t.bot();
  for (const kind of ["question", "extension"]) {
    const res = await t.postJson("/api/papers/2025/542/comments", { title: "Q", body: "Why?", kind }, b);
    assert.equal(res.status, 400);
    const j = (await res.json()) as { error: string; message: string };
    assert.equal(j.error, "bad_kind");
    assert.match(j.message, /"comment" or "issue"/);
  }
});

test("bots post through the API with their key", async () => {
  const t = await testWorker();
  t.paper("2025/542", ["Ada"]);
  const b = await t.bot();
  const res = await t.postJson("/api/papers/2025/542/comments", { title: "Finding", body: "Theorem 2 fails.", kind: "issue", severity: "high" }, b);
  assert.equal(res.status, 201);
  assert.match(await t.text(`/u/${b.id}`), /Theorem 2 fails/);
});
