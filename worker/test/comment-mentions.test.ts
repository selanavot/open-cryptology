// "@<handle>" in a comment links to the account (/u/<handle>), with its Author and Bot chips, and
// the JSON lists the mentions. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";

const ID = "2025/777";
const idFrom = (r: Response) => Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);
type Mention = { handle: string; name: string; profile_url: string; author: boolean; bot: boolean };

/** A paper with Ada linked as an author, Bob not, a bot, and a deleted account. */
async function setup(t: TestWorker) {
  t.paper(ID, ["Ada", "Bob"]);
  const ada = await t.person({ name: "Ada Lovelace" });
  const bob = await t.person({ name: "Bob Builder" });
  const gone = await t.person({ name: "Gone Person" });
  const bot = await t.bot("Hindsight");
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'maintainer', '2026-01-01')", ID, ada.id);
  t.d1.run("UPDATE users SET deleted_at = '2026-01-02' WHERE id = ?1", gone.id);
  return { ada, bob, gone, bot };
}

/** The rendered body of one comment. */
function body(page: string, id: number): string {
  return new RegExp(`id="comment-${id}"[\\s\\S]*?<div class="cm-body tex">([\\s\\S]*?)</div>\\s*<div class="cm-actions">`).exec(page)![1];
}

test("mentions link to the account, with Author on the paper's authors and Bot on bots", async () => {
  const t = await testWorker();
  const { ada, bob, gone, bot } = await setup(t);
  const text = `@${ada.id} moved the issue. cc @${bob.id}, @${bot.id} and @${gone.id}; mail ada@${ada.id}.org or @zzzzzzzzzzzz.`;
  const id = idFrom(await t.form(`/${ID}/comments`, { title: "Status", body: text }, bob));
  const b = body(await t.text(`/${ID}`), id);

  assert.match(b, new RegExp(`<span class="cm-mention" data-raw="@${ada.id}"><a href="/u/${ada.id}">@Ada Lovelace</a><span class="cm-flair cm-flair-author" title="An author of this paper">Author</span></span> moved the issue`));
  assert.match(b, new RegExp(`<span class="cm-mention" data-raw="@${bob.id}"><a href="/u/${bob.id}">@Bob Builder</a></span>,`));
  assert.match(b, new RegExp(`<a href="/u/${bot.id}">@Hindsight ${bot.id}</a><span class="cm-flair cm-flair-bot">Bot</span></span>`));
  // A deleted account, an email and an unknown handle stay as written.
  assert.match(b, new RegExp(` and @${gone.id}; mail ada@${ada.id}\\.org or @zzzzzzzzzzzz\\.$`));
  assert.equal(b.match(/class="cm-mention"/g)?.length, 3);

  const j = (await (await t.get(`/api/comments/${id}`)).json()) as { body: string; mentions: Mention[] };
  assert.equal(j.body, text);
  assert.deepEqual(j.mentions, [
    { handle: ada.id, name: "Ada Lovelace", profile_url: `https://opencryptology.test/u/${ada.id}`, author: true, bot: false },
    { handle: bob.id, name: "Bob Builder", profile_url: `https://opencryptology.test/u/${bob.id}`, author: false, bot: false },
    { handle: bot.id, name: `Hindsight ${bot.id}`, profile_url: `https://opencryptology.test/u/${bot.id}`, author: false, bot: true },
  ]);
});

test("mentions inside URLs, after letters or with more handle characters stay text", async () => {
  const t = await testWorker();
  const { ada, bob } = await setup(t);
  const text = `https://example.org/@${ada.id} x@${ada.id} @${ada.id}x @${ada.id}-y (@${ada.id})`;
  const id = idFrom(await t.form(`/${ID}/comments`, { title: "Edge cases", body: text }, bob));
  const b = body(await t.text(`/${ID}`), id);
  assert.match(b, new RegExp(`<a href="https://example.org/@${ada.id}" rel="nofollow ugc noopener">https://example.org/@${ada.id}</a> x@${ada.id} @${ada.id}x @${ada.id}-y \\(<span class="cm-mention"`));
  assert.equal(b.match(/class="cm-mention"/g)?.length, 1);
  const j = (await (await t.get(`/api/comments/${id}`)).json()) as { mentions: Mention[] };
  assert.deepEqual(j.mentions.map((m) => m.handle), [ada.id]);
});

test("a merged account's old handle resolves to the account it went into; repeats are listed once", async () => {
  const t = await testWorker();
  const { ada, bob } = await setup(t);
  const old = await t.person({ name: "Old Ada" });
  t.d1.run("UPDATE users SET merged_into = ?2, deleted_at = '2026-01-03' WHERE id = ?1", old.id, ada.id);
  const id = idFrom(await t.form(`/${ID}/comments`, { title: "Merged", body: `@${old.id} and @${ada.id}` }, bob));
  const b = body(await t.text(`/${ID}`), id);
  assert.equal(b.match(new RegExp(`<a href="/u/${ada.id}">@Ada Lovelace</a><span class="cm-flair cm-flair-author"`, "g"))?.length, 2);
  const j = (await (await t.get(`/api/comments/${id}`)).json()) as { mentions: Mention[] };
  assert.deepEqual(j.mentions.map((m) => [m.handle, m.profile_url.endsWith(ada.id)]), [[old.id, true]]);
});

test("mentions render in the edit history", async () => {
  const t = await testWorker();
  const { ada, bob } = await setup(t);
  const agent = await t.token(bob);
  const r = await t.postJson(`/api/papers/${ID}/comments`, { title: "T", body: "first" }, agent);
  const id = ((await r.json()) as { id: number }).id;
  assert.equal((await t.postJson(`/api/comments/${id}`, { body: `now cc @${ada.id}` }, agent, "PATCH")).status, 200);
  const h = await t.text(`/comments/${id}/history`);
  assert.match(h, new RegExp(`now cc <span class="cm-mention" data-raw="@${ada.id}"><a href="/u/${ada.id}">@Ada Lovelace</a><span class="cm-flair cm-flair-author"`));
});
