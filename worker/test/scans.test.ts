// Bot scans (scans.ts): an approved bot reports which copy of a paper it read, people ask a
// listening bot for a run (Run now), and the paper's page shows both.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteAccount } from "../src/auth";
import { testWorker, type TestWorker, type Who } from "./harness";

const ID = "2025/542";
const OLD = "20250301T120000Z";
const NEW = "20250901T080000Z";

/** A paper with two stored copies; the newer one is the PDF we serve. */
function paper(t: TestWorker, id = ID) {
  t.paper(id, ["Ada", "Bob"]);
  const v = (stamp: string, captured: string) =>
    t.d1.run(
      "INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, ?3, ?4, 1000, 'wayback', ?5, '2026-11-17T00:00:00Z')",
      id, stamp, `pdf/${id}/${stamp}.pdf`, `sha-${id}-${stamp}`, captured,
    );
  v(OLD, "2025-03-01T12:00:00Z");
  v(NEW, "2025-09-01T08:00:00Z");
  t.d1.run("UPDATE papers SET pdf_key = ?2, pdf_sha256 = ?3 WHERE id = ?1", id, `pdf/${id}/${NEW}.pdf`, `sha-${id}-${NEW}`);
}

/** A bot a maintainer approved. */
async function approvedBot(t: TestWorker, name = "Future Work"): Promise<Who> {
  const b = await t.bot(name);
  t.d1.run("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1", b.id, new Date().toISOString());
  return b;
}
const put = (t: TestWorker, bot: Who | undefined, body: unknown, id = ID) => t.postJson(`/api/papers/${id}/scans`, body, bot, "PUT");
const listen = (t: TestWorker, bot: Who) => t.get("/api/scans/requests", bot);
const runNow = (t: TestWorker, who: Who | undefined, bot: Who, id = ID) => t.form(`/${id}/scans`, { bot: bot.id }, who);
const box = async (t: TestWorker, id = ID) => /<section id="bot-scans"[\s\S]*?<\/section>/.exec(await t.text(`/${id}`))?.[0] ?? "";
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
type Requests = { requests: { paper: string; version: { stamp: string; url: string }; requested_at: string }[]; poll_seconds: number };
const asker = (t: TestWorker) => t.d1.rows<{ requested_by: string | null; state: string }>("SELECT requested_by, state FROM scans");

test("a bot reports a scan: progress while it runs, then the tick and its report", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  assert.equal(await box(t), "", "no box before any bot has anything to show");

  const r = await put(t, bot, { state: "running", progress: "  Searching later\n papers ", report_url: "https://bot.example/2025/542" });
  assert.equal(r.status, 200, await r.clone().text());
  const j = (await r.json()) as { state: string; progress: string; version: { stamp: string }; finished_at: string | null };
  assert.deepEqual([j.state, j.progress, j.version.stamp, j.finished_at], ["running", "Searching later papers", NEW, null]);
  let b = await box(t);
  assert.match(b, /data-state="running"/);
  assert.match(b, /Scanning this version/);
  assert.match(b, /Searching later papers · <a href="https:\/\/bot\.example\/2025\/542" rel="noopener">Live report/);
  assert.equal((await t.get(`/${ID}`)).headers.get("cache-control"), "no-store", "a page with a run in progress isn't cached");

  assert.equal((await put(t, bot, { state: "done" })).status, 200);
  b = await box(t);
  assert.match(b, /data-state="current"/);
  assert.match(b, /This version · no comments/);
  assert.match(b, /<a href="https:\/\/bot\.example\/2025\/542" rel="noopener">Full report/, "the report link is kept from the earlier report");
  assert.doesNotMatch(b, /Run now|scan-progress/);

  const pub = (await (await t.get(`/api/papers/${ID}/scans`)).json()) as { paper: string; scans: { bot: { handle: string }; read: string; version: { stamp: string }; comments: number; running: string | null }[] };
  assert.equal(pub.paper, ID);
  assert.deepEqual(pub.scans.map((s) => [s.bot.handle, s.read, s.version.stamp, s.comments, s.running]), [[bot.id, "current", NEW, 0, null]]);

  // the box alone, for the page's refresh
  const frag = await t.get(`/${ID}/scans`);
  assert.equal(frag.headers.get("cache-control"), "no-store");
  assert.match(await frag.text(), /^<section id="bot-scans" class="bot-scans" data-url="\/2025\/542\/scans">/);
});

test("only an approved bot reports scans, and only well-formed ones", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  assert.equal((await put(t, undefined, { state: "done" })).status, 401);
  assert.equal(await errorOf(await put(t, await t.bot("Unapproved"), { state: "done" })), "not_approved");
  assert.equal(await errorOf(await put(t, await t.token(await t.person()), { state: "done" })), "not_approved");
  assert.equal(await errorOf(await put(t, bot, { state: "finished" })), "bad_state");
  assert.equal(await errorOf(await put(t, bot, { state: "done", version: "20200101T000000Z" })), "bad_version");
  assert.equal(await errorOf(await put(t, bot, { state: "done", report_url: "javascript:alert(1)" })), "bad_report_url");
  assert.equal((await put(t, bot, { state: "done" }, "2025/999")).status, 404);
  t.paper("2025/600", ["Ada"]); // no PDF here
  assert.equal(await errorOf(await put(t, bot, { state: "done" }, "2025/600")), "no_version");
  assert.equal(await errorOf(await t.get("/api/scans/requests", await t.bot("Unapproved"))), "not_approved");
  assert.equal(asker(t).length, 0);
});

test("a run reported after the fact keeps its own date", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const r = await put(t, bot, { state: "done", finished_at: "2026-03-04T05:06:07+01:00", report_url: "https://bot.example/2025/542" });
  assert.equal(r.status, 200, await r.clone().text());
  const j = (await r.json()) as { started_at: string; finished_at: string; updated_at: string };
  assert.deepEqual([j.started_at, j.finished_at], ["2026-03-04T04:06:07.000Z", "2026-03-04T04:06:07.000Z"]);
  assert.ok(j.updated_at > "2026-12");
  assert.match(await box(t), /<time datetime="2026-03-04T04:06:07\.000Z">2026-03-04<\/time>/);
  // only for a run that has ended, and not in the future
  assert.equal(await errorOf(await put(t, bot, { state: "running", finished_at: "2026-03-04T05:06:07Z" })), "bad_finished_at");
  assert.equal(await errorOf(await put(t, bot, { state: "done", finished_at: new Date(Date.now() + 3600_000).toISOString() })), "bad_finished_at");
  assert.equal(await errorOf(await put(t, bot, { state: "failed", finished_at: "yesterday" })), "bad_finished_at");
  // a live run still ends now
  await put(t, bot, { state: "running" });
  const live = (await (await put(t, bot, { state: "done" })).json()) as { finished_at: string };
  assert.ok(Date.now() - Date.parse(live.finished_at) < 5000);
});

test("an older copy: a grey tick, with Run now once the bot listens", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  assert.equal((await put(t, bot, { state: "done", version: `https://opencryptology.test/${ID}/versions/${OLD}.pdf` })).status, 200);
  let b = await box(t);
  assert.match(b, /data-state="older"/);
  assert.match(b, new RegExp(`<a href="/${ID}/versions/${OLD}\\.pdf" rel="nofollow" title="Copy captured 2025-03-01">Older version</a> · no comments`));
  assert.doesNotMatch(b, /Run now/, "no button for a bot that isn't taking requests");
  assert.equal((await listen(t, bot)).status, 200);
  b = await box(t);
  assert.match(b, /<button class="btn btn-sm scan-run" type="submit" title="Up to 10 runs a day"/);
});

test("Run now: a listening bot gets the request, and who asked is never sent", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const me = await t.person();
  assert.equal(new URL((await runNow(t, me, bot)).headers.get("location")!, "https://x").searchParams.get("scan"), "bot_off", "the bot isn't listening yet");

  const first = (await (await listen(t, bot)).json()) as Requests;
  assert.deepEqual([first.requests, first.poll_seconds], [[], 10]);
  assert.match(await box(t), /Not scanned yet[\s\S]*Run now/);

  // signed out: to the log-in page, and nothing is asked
  const out = await runNow(t, undefined, bot);
  assert.deepEqual([out.status, out.headers.get("location")], [303, `/account?next=${encodeURIComponent(`/${ID}#bot-scans`)}`]);
  assert.equal(asker(t).length, 0);

  const asked = await runNow(t, me, bot);
  assert.deepEqual([asked.status, asked.headers.get("location")], [303, `/${ID}?scan=asked#bot-scans`]);
  let b = await box(t);
  assert.match(b, /data-state="running"/);
  assert.match(b, /Waiting for the bot/);
  assert.doesNotMatch(b, /Run now/);

  const got = await (await listen(t, bot)).text();
  const list = (JSON.parse(got) as Requests).requests;
  assert.deepEqual(list.map((x) => [x.paper, x.version.stamp, x.version.url]), [[ID, NEW, `https://opencryptology.test/${ID}/versions/${NEW}.pdf`]]);
  // who asked is in the database and nowhere else
  assert.deepEqual(asker(t), [{ requested_by: me.id, state: "requested" }]);
  for (const text of [got, b, await t.text(`/api/papers/${ID}/scans`), await t.text(`/${ID}/scans`)]) assert.ok(!text.includes(me.id));

  // a second person finds it already asked for
  const other = await t.person();
  assert.equal((await runNow(t, other, bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  assert.deepEqual(asker(t), [{ requested_by: me.id, state: "requested" }]);

  // the bot starts: the request leaves its list; when it ends, the tick shows and Run now is gone
  const run = await put(t, bot, { state: "running", progress: "Reading this version" });
  assert.ok(!(await run.text()).includes(me.id));
  assert.deepEqual(((await (await listen(t, bot)).json()) as Requests).requests, []);
  await put(t, bot, { state: "done", report_url: "https://bot.example/r/1" });
  b = await box(t);
  assert.match(b, /data-state="current"/);
  assert.doesNotMatch(b, /Run now/);
  assert.equal((await runNow(t, other, bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  assert.deepEqual(asker(t), [{ requested_by: me.id, state: "done" }], "a read copy can't be asked for again");
});

test("ten runs a day for an account", async () => {
  const t = await testWorker();
  const bot = await approvedBot(t);
  const ids = Array.from({ length: 11 }, (_, i) => `2025/${700 + i}`);
  for (const id of ids) paper(t, id);
  await listen(t, bot);
  const me = await t.person();
  for (const id of ids.slice(0, 10)) assert.equal((await runNow(t, me, bot, id)).headers.get("location"), `/${id}?scan=asked#bot-scans`);
  const last = ids[10];
  const refused = await runNow(t, me, bot, last);
  assert.equal(refused.headers.get("location"), `/${last}?scan=limit&bot=${bot.id}#bot-scans`);
  const page = await t.get(`/${last}?scan=limit&bot=${bot.id}`);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const b = /<section id="bot-scans"[\s\S]*?<\/section>/.exec(await page.text())![0];
  assert.match(b, /type="submit" disabled /);
  assert.match(b, /That’s 10 runs in 24 hours\. Try again tomorrow\./);
  assert.equal(asker(t).length, 10);
  // someone else still can
  assert.equal((await runNow(t, await t.person(), bot, last)).headers.get("location"), `/${last}?scan=asked#bot-scans`);
});

test("a bot's post counts as a read of the copy it is about", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const post = (who: Who) => t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "2026/100 extends Theorem 2." }, who);
  assert.equal((await post(await t.bot("Unapproved"))).status, 201);
  assert.equal(await box(t), "", "a bot nobody approved gets no row");
  const r = await post(bot);
  assert.equal(r.status, 201);
  const id = ((await r.json()) as { id: number }).id;
  const b = await box(t);
  assert.match(b, /data-state="current"/);
  assert.match(b, new RegExp(`This version · <a href="#comment-${id}">left 1 comment</a>`));
  assert.equal((b.match(/<li class="scan"/g) ?? []).length, 1);
});

test("once a bot reports scans, its posts no longer say what it read", async () => {
  const t = await testWorker();
  paper(t);
  paper(t, "2025/700");
  const bot = await approvedBot(t);
  // it read 2025/700 and, as Future Work does, posted about it on an earlier paper
  assert.equal((await put(t, bot, { state: "done" }, "2025/700")).status, 200);
  const r = await t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "2025/700 extends Theorem 2." }, bot);
  const id = ((await r.json()) as { id: number }).id;
  let b = await box(t);
  assert.match(b, /data-state="none"/);
  // the bot didn't leave it by reading this paper: it came from another paper's scan
  assert.match(b, new RegExp(`Not scanned yet · <a href="#comment-${id}">1 comment</a> from other papers`));
  assert.doesNotMatch(b, /This version|Run now|left 1 comment/);
  // once that scan says the comment is its own, the row names the paper it came from
  assert.equal((await put(t, bot, { state: "done", comments: [id] }, "2025/700")).status, 200);
  b = await box(t);
  assert.match(b, new RegExp(`Not scanned yet · <a href="#comment-${id}">1 comment</a> from <a href="/2025/700">2025/700</a>`));
  // with a second comment here that no scan lists, the row doesn't claim it for that paper
  const other = ((await (await t.postJson(`/api/papers/${ID}/comments`, { title: "More later work", body: "2025/701 too." }, bot)).json()) as { id: number }).id;
  assert.match(await box(t), new RegExp(`<a href="#comment-${id}">2 comments</a> from <a href="/2025/700">2025/700</a> and others`));
  await t.d1.exec(`UPDATE comments SET state = 'hidden' WHERE id = ${other}`);
  const pub = (await (await t.get(`/api/papers/${ID}/scans`)).json()) as { scans: { comments: number; comments_from_other_papers: { comments: number; from: string[] } | null }[] };
  assert.deepEqual([pub.scans[0].comments, pub.scans[0].comments_from_other_papers], [1, { comments: 1, from: ["2025/700"] }]);
  // so a reader can still ask for a run here
  await listen(t, bot);
  b = await box(t);
  assert.match(b, /Run now/);
  assert.equal((await runNow(t, await t.person(), bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  assert.match(await box(t, "2025/700"), new RegExp(`data-state="current"[\\s\\S]*This version · left 1 comment on <a href="/comments/${id}">${ID}</a>`));
  // a later report of that scan without the comment: the row here goes back to not naming it
  await put(t, bot, { state: "done", comments: [] }, "2025/700");
  assert.match(await box(t), /1 comment<\/a> from other papers/);
  assert.equal(t.d1.rows("SELECT * FROM scan_comments").length, 0);
});

test("a run says which comments it left, and the row says where they went", async () => {
  const t = await testWorker();
  paper(t); // the paper the bot reads
  for (const id of ["2023/100", "2023/200"]) t.paper(id, ["Eve"]); // earlier papers it posts on
  const bot = await approvedBot(t);
  const post = async (id: string, who: Who = bot) =>
    ((await (await t.postJson(`/api/papers/${id}/comments`, { title: "Later work", body: `${ID} extends this.` }, who)).json()) as { id: number }).id;
  const a = await post("2023/100");
  const b2 = await post("2023/100");
  const c = await post("2023/200");
  const notMine = await post("2023/200", await t.bot("Other"));

  const r = await put(t, bot, { state: "done", comments: [c, a, b2, notMine, 99999] });
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual(((await r.json()) as { comments: number[] }).comments, [a, b2, c], "only the bot's own comments are kept");
  let b = await box(t);
  assert.match(b, new RegExp(`This version · left 3 comments on <a href="/comments/${a}">2023/100</a>, <a href="/comments/${c}">2023/200</a>`));
  const pub = (await (await t.get(`/api/papers/${ID}/scans`)).json()) as { scans: { comments: number; comments_elsewhere: { on: string; comments: number; url: string }[] }[] };
  assert.deepEqual(pub.scans[0].comments_elsewhere, [
    { on: "2023/100", comments: 2, url: `https://opencryptology.test/comments/${a}` },
    { on: "2023/200", comments: 1, url: `https://opencryptology.test/comments/${c}` },
  ]);
  assert.equal(pub.scans[0].comments, 0);

  // one on this page too: it comes first, the rest are "more on"
  const here = await post(ID);
  await put(t, bot, { state: "done", comments: [a, here] });
  b = await box(t);
  assert.match(b, new RegExp(`<a href="#comment-${here}">left 1 comment</a> · 1 more on <a href="/comments/${a}">2023/100</a>`));

  // a later report of the same run keeps them; a new run starts with none
  await put(t, bot, { state: "running" });
  await put(t, bot, { state: "running", comments: [c] });
  await put(t, bot, { state: "done" });
  // the comment on this page is no longer this run's own: it reads as one that came in
  assert.match(await box(t), new RegExp(`This version · left 1 comment on <a href="/comments/${c}">2023/200</a> · <a href="#comment-${here}">1 comment</a> from other papers`));
  await put(t, bot, { state: "running" });
  await put(t, bot, { state: "done" });
  assert.doesNotMatch(await box(t), /more on/);

  assert.equal(await errorOf(await put(t, bot, { state: "done", comments: "12" })), "bad_comments");
  assert.equal(await errorOf(await put(t, bot, { state: "done", comments: [1.5] })), "bad_comments");
});

test("a request nobody picked up lapses, and a run that goes quiet has failed", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const me = await t.person();
  await listen(t, bot);
  await runNow(t, me, bot);
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  t.d1.run("UPDATE scans SET requested_at = ?1, updated_at = ?1", ago(11));
  assert.deepEqual(((await (await listen(t, bot)).json()) as Requests).requests, []);
  let b = await box(t);
  assert.match(b, /Not scanned yet[\s\S]*Run now/);
  assert.doesNotMatch(b, /Waiting for the bot/);

  // asked again, started, then silence
  assert.equal((await runNow(t, me, bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  await put(t, bot, { state: "running" });
  assert.match(await box(t), /data-state="running"[\s\S]*Running/);
  t.d1.run("UPDATE scans SET updated_at = ?1", ago(31));
  b = await box(t);
  assert.match(b, /Last run failed/);
  assert.match(b, /Run now/);
  assert.equal(asker(t).length, 1);
});

test("deleting an account forgets that it asked", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const me = await t.person();
  await listen(t, bot);
  await runNow(t, me, bot);
  assert.equal(asker(t)[0].requested_by, me.id);
  await deleteAccount(t.env, me.id);
  assert.deepEqual(asker(t), [{ requested_by: null, state: "requested" }]);
});
