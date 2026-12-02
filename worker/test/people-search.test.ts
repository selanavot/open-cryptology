// Finding people by name: /api/people (the comment box's @ suggestions) and People in the site
// search. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";

const ID = "2025/888";
type Hit = { handle: string; name: string; bot: boolean; detail: string | null; papers: number; author?: boolean; in_thread?: boolean };
const people = async (t: TestWorker, qs: string) => ((await (await t.get(`/api/people?${qs}`)).json()) as { results: Hit[] }).results;

async function setup(t: TestWorker) {
  t.paper(ID, ["Ada", "Bob"]);
  const author = await t.person({ name: "Ada Lovelace", orcid: "0000-0002-1825-0097" });
  const twin = await t.person({ name: "Ada Lovelace" }); // same name, comments elsewhere
  const bob = await t.person({ name: "Bob Builder" });
  const quiet = await t.person({ name: "Ada Quiet" }); // never did anything public
  const bot = await t.bot("Hindsight");
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'maintainer', '2026-01-01')", ID, author.id);
  t.paper("2025/889", ["Someone"]);
  assert.equal((await t.form(`/2025/889/comments`, { title: "Hi", body: "x" }, twin)).status, 303);
  assert.equal((await t.form(`/${ID}/comments`, { title: "Q", body: "y" }, bob)).status, 303);
  return { author, twin, bob, quiet, bot };
}

test("a name finds accounts that did something public; same names are told apart", async () => {
  const t = await testWorker();
  const { author, twin, quiet, bot } = await setup(t);
  const hits = await people(t, "q=ada lov");
  assert.deepEqual(hits.map((h) => h.handle).sort(), [author.id, twin.id].sort());
  const a = hits.find((h) => h.handle === author.id)!;
  assert.equal(a.detail, "ORCID 0000-0002-1825-0097");
  assert.equal(a.papers, 1);
  assert.equal(hits[0].handle, author.id, "the one with linked papers first");
  assert.ok(!(await people(t, "q=quiet")).some((h) => h.handle === quiet.id));
  // Word starts only, accents ignored; logins and iDs too.
  assert.equal((await people(t, "q=velace")).length, 0);
  assert.deepEqual((await people(t, "q=hinds")).map((h) => [h.handle, h.bot]), [[bot.id, true]]);
  assert.deepEqual((await people(t, "q=0000-0002-1825")).map((h) => h.handle), [author.id]);
});

test("on a paper, its authors and commenters come first and are marked; '@' alone lists them", async () => {
  const t = await testWorker();
  const { author, twin, bob } = await setup(t);
  const all = await people(t, `on=${ID}`);
  assert.deepEqual(all.map((h) => [h.handle, h.author, h.in_thread]), [[author.id, true, false], [bob.id, false, true]]);
  const ada = await people(t, `q=ada&on=${ID}`);
  assert.deepEqual(ada.map((h) => h.handle), [author.id, twin.id]);
});

test("the site search lists people", async () => {
  const t = await testWorker();
  const { author, bot } = await setup(t);
  const page = await t.text("/search?q=ada");
  assert.match(page, /<h4 class="results-h">People<\/h4>/);
  assert.match(page, new RegExp(`href="/u/${author.id}">.*?<span class="people-name">Ada Lovelace</span></a><span class="people-detail">ORCID 0000-0002-1825-0097 · 1 paper</span>`));
  assert.match(await t.text("/search?q=author:hindsight"), new RegExp(`href="/u/${bot.id}"`));
  assert.doesNotMatch(await t.text("/search?q=title:ada"), /results-h">People/);
});
