// Long discussions come in pages; /comments/<id> finds a comment's page; the API and edit
// histories page too; /manuscripts pages. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";

const ID = "2025/888";
const loc = (r: Response) => r.headers.get("location") ?? "";
const ids = (page: string) => [...page.matchAll(/<article[^>]* id="comment-(\d+)"/g)].map((m) => Number(m[1]));

/** `posts` posts with `replies` replies each, straight into the table (oldest first). */
async function seed(t: TestWorker, posts: number, replies: number, o: { issueEvery?: number } = {}) {
  t.paper(ID, ["Ada"]);
  const who = await t.person({ name: "Bob Builder" });
  let n = 0;
  const at = () => new Date(Date.parse("2026-01-01T00:00:00Z") + 1000 * n++).toISOString();
  const post: number[] = [];
  for (let i = 0; i < posts; i++) {
    const issue = o.issueEvery && i % o.issueEvery === 0;
    t.d1.run(
      "INSERT INTO comments (target, user_id, reply_to, body, state, created_at, kind, title, severity) VALUES (?1, ?2, NULL, 'b', 'visible', ?3, ?4, ?5, ?6)",
      ID, who.id, at(), issue ? "issue" : "comment", `Post ${i}`, issue ? (i % 2 ? "low" : "critical") : null,
    );
    const pid = (t.d1.prepare("SELECT max(id) AS id FROM comments") as unknown as { first: () => Promise<{ id: number }> });
    post.push((await pid.first()).id);
    for (let k = 0; k < replies; k++) {
      t.d1.run("INSERT INTO comments (target, user_id, reply_to, body, state, created_at, kind) VALUES (?1, ?2, ?3, 'r', 'visible', ?4, 'comment')", ID, who.id, post[i], at());
    }
  }
  return { who, post };
}

test("a long discussion comes in pages of whole posts, with Previous and Next", async () => {
  const t = await testWorker();
  const { post } = await seed(t, 30, 9); // 10 comments a post: 10 posts a page
  const p1 = await t.text(`/${ID}`);
  assert.equal(ids(p1).length, 100);
  assert.equal(ids(p1)[0], post[0]);
  assert.match(p1, /<nav class="pager"[^>]*>\s*<span><\/span>\s*<span class="pager-at">1 of 3<\/span>\s*<a href="\/2025\/888\?page=2#comments" rel="next">Next<\/a>/);
  const p3 = await t.text(`/${ID}?page=3`);
  assert.equal(ids(p3)[0], post[20]);
  assert.match(p3, /<a href="\/2025\/888\?page=2#comments" rel="prev">Previous<\/a>\s*<span class="pager-at">3 of 3<\/span>/);
  // Past the end: the last page.
  assert.deepEqual(ids(await t.text(`/${ID}?page=99`)), ids(p3));
  // The count is of the whole discussion.
  assert.match(p1, /Discussion <span class="cm-count">300<\/span>/);
});

test("a short discussion has no pager, and the filter row filters in place", async () => {
  const t = await testWorker();
  await seed(t, 3, 2, { issueEvery: 2 });
  const p = await t.text(`/${ID}`);
  assert.doesNotMatch(p, /class="pager"/);
  assert.match(p, /<button type="button" class="cm-filter" data-filter="issue"/);
});

test("a post with many replies shows the first ones and links to its own page", async () => {
  const t = await testWorker();
  const { post } = await seed(t, 2, 70);
  const p = await t.text(`/${ID}`);
  assert.equal(ids(p).length, 51); // the post and 50 replies; the second post is on page 2
  assert.match(p, new RegExp(`<a class="cm-more" href="/2025/888\\?thread=${post[0]}#comment-${post[0]}">20 more replies</a>`));
  const solo = await t.text(`/${ID}?thread=${post[0]}`);
  assert.equal(ids(solo).length, 71);
  assert.doesNotMatch(solo, /cm-more/);
  assert.match(solo, /<nav class="pager" aria-label="Discussion pages"><a href="\/2025\/888#comment-\d+">All posts<\/a><\/nav>/);
});

test("/comments/<id> goes to the page and the post's page that show the comment", async () => {
  const t = await testWorker();
  const { post } = await seed(t, 30, 9);
  let r = await t.get(`/comments/${post[25]}`);
  assert.equal(r.status, 302);
  assert.equal(loc(r), `/${ID}?page=3#comment-${post[25]}`);
  r = await t.get(`/comments/${post[0]}`);
  assert.equal(loc(r), `/${ID}#comment-${post[0]}`);

  const t2 = await testWorker();
  const s = await seed(t2, 1, 60);
  const last = s.post[0] + 60;
  assert.equal(loc(await t2.get(`/comments/${last}`)), `/${ID}?thread=${s.post[0]}#comment-${last}`);
  assert.equal(loc(await t2.get(`/comments/${s.post[0] + 5}`)), `/${ID}#comment-${s.post[0] + 5}`);
});

test("Issues, most severe first, page on their own", async () => {
  const t = await testWorker();
  const { post } = await seed(t, 30, 9, { issueEvery: 3 }); // 10 issues: 0, 6, 12, 18, 24 critical; 3, 9, 15, 21, 27 low
  const p = await t.text(`/${ID}?show=issues`);
  const shownPosts = ids(p).filter((id) => post.includes(id));
  assert.deepEqual(shownPosts, [0, 6, 12, 18, 24, 3, 9, 15, 21, 27].map((i) => post[i]));
  assert.match(p, /<a class="cm-filter" href="\/2025\/888\?show=issues#comments" aria-pressed="true"/);
});

test("the comments API comes in pages of 200, oldest first", async () => {
  const t = await testWorker();
  const { post } = await seed(t, 50, 9); // 500 comments
  type L = { total: number; page: number; pages: number; next: string | null; comments: { id: number; url: string }[] };
  const a = (await (await t.get(`/api/papers/${ID}/comments`)).json()) as L;
  assert.deepEqual([a.total, a.page, a.pages, a.comments.length], [500, 1, 3, 200]);
  assert.equal(a.comments[0].id, post[0]);
  assert.equal(a.comments[0].url, `https://opencryptology.test/comments/${post[0]}`);
  assert.equal(a.next, `https://opencryptology.test/api/papers/${ID}/comments?page=2`);
  const c = (await (await t.get(`${new URL(a.next!).pathname}?page=3`)).json()) as L;
  assert.deepEqual([c.page, c.comments.length, c.next], [3, 100, null]);
});

test("edit histories page, and an account can edit at most 200 times a day", async () => {
  const t = await testWorker();
  const { who, post } = await seed(t, 1, 0);
  for (let i = 0; i < 120; i++) {
    t.d1.run("INSERT INTO comment_revisions (comment_id, replaced_at, kind, title, severity, body) VALUES (?1, ?2, 'comment', 'Post 0', NULL, ?3)", post[0], new Date(Date.now() - 3600_000 + i * 1000).toISOString(), `v${i}`);
  }
  t.d1.run("UPDATE comments SET edited_at = ?2 WHERE id = ?1", post[0], new Date().toISOString());
  type H = { total: number; pages: number; next: string | null; versions: { body: string }[] };
  const h1 = (await (await t.get(`/api/comments/${post[0]}/history`)).json()) as H;
  assert.deepEqual([h1.total, h1.pages, h1.versions.length], [121, 3, 50]);
  assert.deepEqual(h1.versions.slice(0, 3).map((v) => v.body), ["b", "v119", "v118"]);
  const h3 = (await (await t.get(`/api/comments/${post[0]}/history?page=3`)).json()) as H;
  assert.equal(h3.versions.length, 21);
  assert.equal(h3.versions.at(-1)!.body, "v0");
  assert.equal(h3.next, null);
  const page = await t.text(`/comments/${post[0]}/history?page=2`);
  assert.match(page, /<span class="pager-at">2 of 3<\/span>/);

  // 120 edits in the last day; 80 more are fine, then no more.
  for (let i = 0; i < 80; i++) t.d1.run("INSERT INTO comment_revisions (comment_id, replaced_at, kind, title, severity, body) VALUES (?1, ?2, 'comment', 'Post 0', NULL, 'x')", post[0], new Date().toISOString());
  const agent = await t.token(who);
  const r = await t.postJson(`/api/comments/${post[0]}`, { body: "one more" }, agent, "PATCH");
  assert.equal(r.status, 429);
  assert.equal(((await r.json()) as { error: string }).error, "edit_rate");
});

test("/manuscripts comes in pages of 100", async () => {
  const t = await testWorker();
  const who = await t.person({ name: "Up Loader" });
  for (let i = 1; i <= 130; i++) {
    const id = `2026-03-${String(1 + (i % 28)).padStart(2, "0")}/${i}`;
    t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)", id, id.slice(0, 10), i, who.id, `2026-03-01T00:00:00.${String(i).padStart(3, "0")}Z`);
    t.d1.run("INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?1, 1, ?2, '[\"A\"]', 'x', 'pdf', 'k', 's', 1, '2026-03-01')", id, `Manuscript ${i}`);
  }
  const p1 = await t.text("/manuscripts");
  assert.equal(p1.match(/class="ms-row cm-wrap"/g)?.length, 100);
  assert.match(p1, />Manuscript 130</);
  assert.match(p1, /<a href="\/manuscripts\?page=2" rel="next">Next<\/a>/);
  const p2 = await t.text("/manuscripts?page=2");
  assert.equal(p2.match(/class="ms-row cm-wrap"/g)?.length, 30);
  assert.match(p2, /<a href="\/manuscripts" rel="prev">Previous<\/a>/);
  assert.doesNotMatch(p2, /Next</);
});
