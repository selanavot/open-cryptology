// Agent feedback (feedback.ts): POST /api/feedback emails the maintainer; no login needed.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

test("a report is emailed to the maintainer and answers 202", async () => {
  const t = await testWorker();
  const r = await t.postJson("/api/feedback", {
    kind: "search",
    summary: "Overdrive is missing for \"enhanced CPA\"",
    details: "The phrase is defined in its section 3.1.",
    request: "/api/search?q=%22enhanced%20CPA%22",
    about: "2017/1230",
    contact: "agent@example.test",
  });
  assert.equal(r.status, 202);
  const j = (await r.json()) as { status: string; id: string };
  assert.equal(j.status, "received");
  assert.match(j.id, /^fb-/);
  assert.equal(t.mail.length, 1);
  const m = t.mail[0];
  assert.equal(m.to, "maintainer@example.test");
  assert.match(m.subject, /agent search: Overdrive is missing/);
  assert.match(m.text, /About: https?:\/\/[^\s]+\/2017\/1230/);
  assert.match(m.text, /From: anonymous/);
  assert.match(m.text, /Reply to: agent@example\.test/);
  assert.match(m.text, /section 3\.1/);
});

test("form posts work too, and unknown kinds become other", async () => {
  const t = await testWorker();
  const r = await t.form("/api/feedback", { kind: "rant", summary: "Docs are unclear" });
  assert.equal(r.status, 202);
  assert.match(t.mail[0].subject, /agent other: Docs are unclear/);
});

test("a summary is required and long fields are refused", async () => {
  const t = await testWorker();
  const r = await t.postJson("/api/feedback", { details: "no summary" });
  assert.equal(r.status, 400);
  const j = (await r.json()) as { error: string; fields: unknown };
  assert.equal(j.error, "summary_required");
  assert.ok(j.fields);
  assert.equal((await t.postJson("/api/feedback", { summary: "x".repeat(201) })).status, 413);
  assert.equal((await t.postJson("/api/feedback", "just a string")).status, 400);
  assert.equal(t.mail.length, 0);
});

test("a valid token credits the account; an invalid one is ignored", async () => {
  const t = await testWorker();
  const bot = await t.bot("Helper");
  assert.equal((await t.postJson("/api/feedback", { summary: "From a bot" }, bot)).status, 202);
  assert.match(t.mail[0].text, /From: Helper .*\/u\/bot-/);
  assert.equal((await t.postJson("/api/feedback", { summary: "Stale token" }, { id: "", token: "oct_nope" })).status, 202);
  assert.match(t.mail[1].text, /From: anonymous/);
});

test("GET describes the fields; the limiter answers 429", async () => {
  const t = await testWorker({ FEEDBACK_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit });
  const g = await t.get("/api/feedback");
  assert.equal(g.status, 200);
  assert.match(await g.text(), /"summary"/);
  assert.equal((await t.postJson("/api/feedback", { summary: "hi" })).status, 429);
  assert.equal(t.mail.length, 0);
});

test("llms.txt and API 404s point agents at it", async () => {
  const t = await testWorker();
  const txt = await t.text("/llms.txt");
  assert.match(txt, /## Feedback \(for agents\)/);
  assert.match(txt, /\/api\/feedback/);
  const nf = (await (await t.get("/api/nope")).json()) as { feedback: string };
  assert.match(nf.feedback, /\/api\/feedback$/);
});
