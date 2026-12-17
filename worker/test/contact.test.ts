// Contact form (contact.ts): POST /contact emails the maintainer.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

const fields = { topic: "bot", email: "reader@example.test", message: "I would like a bot account." };

test("a message goes to CONTACT_FORM_TO; other mail still goes to CONTACT_TO", async () => {
  const t = await testWorker({ CONTACT_FORM_TO: "sela@example.test" });
  assert.equal((await t.form("/contact", fields)).status, 200);
  assert.equal((await t.postJson("/api/feedback", { summary: "Docs are unclear" })).status, 202);
  assert.deepEqual(t.mail.map((m) => m.to), ["sela@example.test", "maintainer@example.test"]);
  assert.match(t.mail[0].subject, /bot: I would like a bot account/);
  assert.match(t.mail[0].text, /Reply-to: reader@example\.test/);
});

test("without CONTACT_FORM_TO, a message goes to CONTACT_TO", async () => {
  const t = await testWorker();
  assert.equal((await t.form("/contact", fields)).status, 200);
  assert.deepEqual(t.mail.map((m) => m.to), ["maintainer@example.test"]);
});
