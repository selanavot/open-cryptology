// Where the contact form (contact.ts) and agents' reports (feedback.ts) are emailed.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

const fields = { topic: "bot", email: "reader@example.test", message: "I would like a bot account." };

test("messages from people and agents go to CONTACT_FORM_TO", async () => {
  const t = await testWorker({ CONTACT_FORM_TO: "sela@example.test" });
  assert.equal((await t.form("/contact", fields)).status, 200);
  assert.equal((await t.postJson("/api/feedback", { summary: "Docs are unclear" })).status, 202);
  assert.deepEqual(t.mail.map((m) => m.to), ["sela@example.test", "sela@example.test"]);
  assert.match(t.mail[0].subject, /bot: I would like a bot account/);
  assert.match(t.mail[0].text, /Reply-to: reader@example\.test/);
});

test("without CONTACT_FORM_TO, they go to CONTACT_TO", async () => {
  const t = await testWorker();
  assert.equal((await t.form("/contact", fields)).status, 200);
  assert.equal((await t.postJson("/api/feedback", { summary: "Docs are unclear" })).status, 202);
  assert.deepEqual(t.mail.map((m) => m.to), ["maintainer@example.test", "maintainer@example.test"]);
});

test("CONTACT_CC addresses each get a copy", async () => {
  const t = await testWorker({ CONTACT_CC: "calvin@example.test, channel@example.test" });
  assert.equal((await t.form("/contact", fields)).status, 200);
  assert.equal((await t.postJson("/api/feedback", { summary: "Docs are unclear" })).status, 202);
  const to = ["maintainer@example.test", "calvin@example.test", "channel@example.test"];
  assert.deepEqual(t.mail.map((m) => m.to), [...to, ...to]);
});
