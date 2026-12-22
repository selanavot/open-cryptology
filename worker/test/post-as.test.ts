// "Post as" (comments.ts, auth.ts postsAs): people in an organization comment as it or as its bots, and
// edit, close and delete what those posted. Pages never show who wrote it; maintainers see it.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type Who } from "./harness";

const ID = "2025/542";

async function setup() {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const mod = await t.person({ maintainer: true });
  const org = await t.person({ name: "Lab" });
  const ann = await t.person({ name: "Ann" });
  const bob = await t.person({ name: "Bob" });
  t.d1.run("UPDATE users SET bot_limit = 3 WHERE id = ?1", org.id);
  t.d1.run("INSERT INTO bot_admins VALUES (?1, ?2, ?1, 'x')", org.id, ann.id);
  for (const [name, handle] of [["Reader", "reader"], ["Off", "off"]]) await t.form("/account/bots", { id: `bot-${handle}`, action: "create", owner: org.id, name, handle, bio: "" }, ann);
  await t.form("/account/bots", { id: "bot-off", action: "unapprove" }, mod); // a maintainer turned off its access
  const as = async (who: Who) => ((await (await t.get(`/${ID}/comments/votes`, who)).json()) as { as: { id: string; name: string }[] }).as;
  const post = async (who: Who, fields: Record<string, string>) => (await t.form(`/${ID}/comments`, { title: "T", body: "B", ...fields }, who)).headers.get("location") ?? "";
  const last = () => t.d1.rows("SELECT id, user_id, posted_by, state, issue_state, body FROM comments ORDER BY id DESC LIMIT 1")[0] as Record<string, unknown>;
  return { t, mod, org, ann, bob, as, post, last };
}

test("the choice: yourself, your organization and its bots", async () => {
  const { t, mod, org, ann, bob, as } = await setup();
  assert.deepEqual((await as(ann)).map((x) => x.id), [ann.id, org.id, "bot-reader"]);
  assert.deepEqual((await as(org)).map((x) => x.id), [org.id, "bot-reader"]);
  assert.deepEqual(await as(bob), []);
  assert.deepEqual(await as(mod), [], "maintainers manage bots but don't speak for them");
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = 'bot-reader'");
  assert.deepEqual((await as(ann)).map((x) => x.id), [ann.id, org.id]);
  t.d1.run("UPDATE users SET suspended_at = NULL, bot_retired_at = 'x' WHERE id = 'bot-reader'");
  assert.deepEqual((await as(ann)).map((x) => x.id), [ann.id, org.id]);
});

test("posting as a bot or the organization; only those in it can", async () => {
  const { t, mod, org, ann, bob, post, last } = await setup();
  assert.match(await post(ann, { as: "bot-reader", title: "From the bot" }), /comment=posted(?!.*followed)/);
  assert.deepEqual([last().user_id, last().posted_by], ["bot-reader", ann.id]);
  const id = last().id;
  await post(ann, { as: org.id });
  assert.deepEqual([last().user_id, last().posted_by], [org.id, ann.id]);
  for (const own of [{}, { as: ann.id }]) {
    await post(ann, own as Record<string, string>);
    assert.deepEqual([last().user_id, last().posted_by], [ann.id, null]);
  }
  const n = t.d1.rows("SELECT 1 FROM comments").length;
  for (const [who, account] of [[bob, "bot-reader"], [bob, org.id], [mod, "bot-reader"], [ann, "bot-off"], [ann, bob.id], [org, ann.id]] as [Who, string][])
    assert.match(await post(who, { as: account }), /comment=not_yours/);
  assert.equal(t.d1.rows("SELECT 1 FROM comments").length, n);

  // Not public; maintainers see it.
  const list = await t.text(`/api/papers/${ID}/comments`);
  assert.match(list, /From the bot/);
  assert.doesNotMatch(list, /posted_by/);
  assert.match(await t.text(`/review/comments/${id}`, mod), /written by <a[^>]*>Ann</);
});

test("its people edit, close and delete what the bot posted; others don't", async () => {
  const { t, ann, bob, post, last } = await setup();
  await post(ann, { as: "bot-reader", kind: "issue", severity: "low" });
  const id = last().id;
  const row = () => t.d1.rows("SELECT body, state, issue_state FROM comments WHERE id = ?1", id)[0] as Record<string, unknown>;
  await t.form(`/comments/${id}/edit`, { title: "T", body: "Mine now" }, bob);
  await t.form(`/comments/${id}/status`, { state: "closed" }, bob);
  await t.form(`/comments/${id}/delete`, {}, bob);
  assert.deepEqual({ ...row() }, { body: "B", state: "visible", issue_state: "open" });
  await t.form(`/comments/${id}/edit`, { title: "T", body: "Better" }, ann);
  assert.equal(row().body, "Better");
  await t.form(`/comments/${id}/status`, { state: "closed" }, ann);
  assert.equal(row().issue_state, "closed");
  assert.deepEqual([last().user_id, last().posted_by], ["bot-reader", ann.id], "the bot closed it");
  await t.form(`/comments/${id}/delete`, {}, ann);
  assert.equal(row().state, "deleted");
});

test("leaving the organization, or being suspended, ends it", async () => {
  const { t, org, ann, post } = await setup();
  t.d1.run("UPDATE users SET suspended_at = 'x' WHERE id = ?1", ann.id);
  assert.match(await post(ann, { as: "bot-reader" }), /comment=suspended/);
  t.d1.run("UPDATE users SET suspended_at = NULL WHERE id = ?1", ann.id);
  t.d1.run("DELETE FROM bot_admins WHERE bot_id = ?1", org.id);
  assert.match(await post(ann, { as: "bot-reader" }), /comment=not_yours/);
});

test("whoever wrote it isn't notified of their own comment; other followers are", async () => {
  const { t, ann, bob, post } = await setup();
  for (const who of [ann, bob]) await t.form("/notifications/follow", { target: ID, post: "", on: "1" }, who);
  await post(ann, { as: "bot-reader" });
  await t.settle();
  assert.deepEqual(t.d1.rows<{ user_id: string }>("SELECT user_id FROM notifications").map((r) => r.user_id), [bob.id]);
});
