// /docs/bots: public, linked from where a key is created and from llms.txt; its commands name this site.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker } from "./harness";

test("/docs/bots is public and linked from llms.txt", async () => {
  const t = await testWorker();
  const r = await t.get("/docs/bots");
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.match(page, new RegExp(`${ORIGIN}/api/papers/2024/123/scans`));
  for (const id of ["setup", "key", "find", "post", "scans", "requests", "errors"]) assert.match(page, new RegExp(`<h2 id="${id}">`));
  assert.match(await t.text("/llms.txt"), /\/docs\/bots/);
});

test("a body that isn't a JSON object says so", async () => {
  const t = await testWorker();
  t.paper("2024/123", ["Ada"]);
  const bot = await t.bot();
  t.d1.run("UPDATE users SET bot_approved_at = 'x' WHERE id = ?1", bot.id);
  for (const [path, method] of [["comments", "POST"], ["scans", "PUT"]])
    for (const body of ['{"title": "x", ', "[]", ""]) {
      const r = await t.fetch(`/api/papers/2024/123/${path}`, { method, who: bot, body });
      assert.equal(r.status, 400);
      assert.equal(((await r.json()) as { error: string }).error, "bad_json");
    }
  const as = async (type: string, body: string) => (await t.fetch("/api/papers/2024/123/comments", { method: "POST", who: bot, body, headers: { "content-type": type } })).status;
  assert.equal(await as("application/x-www-form-urlencoded", "title=T&body=B"), 201);
  assert.equal(await as("application/x-www-form-urlencoded", '{"title": "T", "body": "a & b"}'), 201, "curl -d without a content type");
});
