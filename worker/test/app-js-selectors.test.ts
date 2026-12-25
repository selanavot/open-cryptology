import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Browsers from before 2021 throw a SyntaxError on :is(); an uncaught one in setupFolds stopped
// everything after it in app.js (log-in dialog, account link, uploads) for those visitors.
test("app.js selectors avoid :is() and :where()", () => {
  const src = readFileSync(new URL("../public/static/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /:(is|where)\(/);
});
