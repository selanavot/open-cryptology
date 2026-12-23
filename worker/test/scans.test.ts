// Bot scans (scans.ts): an approved bot reports which copy of a paper it read, people ask a
// bot that takes requests for a run (Run now), and the paper's page shows both.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteAccount } from "../src/auth";
import { LINKERS, RUNS_PERSON, runsDailyFor } from "../src/scans";
import { MAINTAINER_ID, testWorker, type TestWorker, type Who } from "./harness";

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

/** A bot a maintainer approved; "Future Work" links papers (LINKERS). */
async function approvedBot(t: TestWorker, name = "Future Work"): Promise<Who> {
  const b = await t.bot(name);
  t.d1.run("UPDATE users SET bot_approved_at = ?2 WHERE id = ?1", b.id, new Date().toISOString());
  if (name === "Future Work") LINKERS.add(b.id);
  return b;
}
const put = (t: TestWorker, bot: Who | undefined, body: unknown, id = ID) => t.postJson(`/api/papers/${id}/scans`, body, bot, "PUT");
const listen = (t: TestWorker, bot: Who) => t.get("/api/scans/requests", bot);
const runNow = (t: TestWorker, who: Who | undefined, bot: Who, id = ID) => t.form(`/${id}/scans`, { bot: bot.id }, who);
const box = async (t: TestWorker, id = ID) => /<section id="bot-scans"[\s\S]*?<\/section>/.exec(await t.text(`/${id}`))?.[0] ?? "";
/** A row's summary as text: "Left 3 comments on 2023/100, 2023/200". */
const line = (b: string) => {
  const inner = /<span class="scan-line">([\s\S]*?)<\/span>\s*<span class="scan-meta"/.exec(b)?.[1] ?? "";
  // the text between the tags (test output only: nothing is rendered from it)
  return [...`>${inner}<`.matchAll(/>([^<>]*)</g)].map((m) => m[1]).join("").replace(/\s+/g, " ").trim();
};
/** Its second line, as text: "Received 2 comments from other papers" ("" when there is none). */
const got = (b: string) => {
  const inner = /<span class="scan-got">([\s\S]*?)<\/span>/.exec(b)?.[1] ?? "";
  return [...`>${inner}<`.matchAll(/>([^<>]*)</g)].map((m) => m[1]).join("").replace(/\s+/g, " ").trim();
};
/** What a row's count opens: its panel's URL, as app.js fetches it. */
const panelUrl = (b: string, kind = "left") => new RegExp(`data-kind="${kind}" data-url="([^"]+)"`).exec(b)?.[1].replaceAll("&amp;", "&") ?? "";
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
  assert.equal(line(b), "Searching later papers", "what it is doing now is the row's line");
  assert.match(b, /<span class="scan-meta"><a href="https:\/\/bot\.example\/2025\/542" rel="noopener">Live report/, "where the full report goes after");
  assert.equal((await t.get(`/${ID}`)).headers.get("cache-control"), "no-store", "a page with a run in progress isn't cached");

  assert.equal((await put(t, bot, { state: "done" })).status, 200);
  b = await box(t);
  assert.match(b, /data-state="current"/);
  assert.equal(line(b), "Left no comments");
  assert.equal(got(b), "Received no comments from other papers yet");
  assert.match(b, /role="img" aria-label="Scanned this version"><title>Scanned this version<\/title>/);
  assert.doesNotMatch(b, /This version/);
  assert.match(b, /<a href="https:\/\/bot\.example\/2025\/542" rel="noopener">Full report/, "the report link is kept from the earlier report");
  assert.doesNotMatch(b, /Run now|scan-step/);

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
  assert.match(b, new RegExp(`<a href="/${ID}/versions/${OLD}\\.pdf" rel="nofollow" title="Copy captured 2025-03-01">Older version</a> · left no comments`));
  assert.doesNotMatch(b, /Run now/, "no button for a bot that isn't taking requests");
  assert.equal((await listen(t, bot)).status, 200);
  b = await box(t);
  assert.match(b, /<button class="btn btn-sm scan-run" type="submit" title="Up to 20 runs a day"/);

  // a run on the copy we serve: its step is a line under what the older read left
  await put(t, bot, { state: "running", progress: "Reading 2024/123" });
  b = await box(t);
  assert.equal(line(b), "Older version · left no comments");
  assert.match(b, /<span class="scan-step" title="Reading 2024\/123">This version · Reading 2024\/123<\/span>/);
});

test("Run now: a listening bot gets the request, and who asked is never sent", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const me = await t.person();
  assert.equal(new URL((await runNow(t, me, bot)).headers.get("location")!, "https://x").searchParams.get("scan"), "bot_off", "the bot has never asked for its requests");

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

test("runs a day for an account, per bot", async () => {
  const t = await testWorker();
  const bot = await approvedBot(t);
  const other = await approvedBot(t, "Other Bot");
  RUNS_PERSON[bot.id] = 3;
  try {
    const ids = Array.from({ length: 4 }, (_, i) => `2025/${700 + i}`);
    for (const id of ids) paper(t, id);
    await listen(t, bot);
    await listen(t, other);
    const me = await t.person();
    for (const id of ids.slice(0, 3)) assert.equal((await runNow(t, me, bot, id)).headers.get("location"), `/${id}?scan=asked#bot-scans`);
    const last = ids[3];
    const refused = await runNow(t, me, bot, last);
    assert.equal(refused.headers.get("location"), `/${last}?scan=limit&bot=${bot.id}#bot-scans`);
    const page = await t.get(`/${last}?scan=limit&bot=${bot.id}`);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const b = /<section id="bot-scans"[\s\S]*?<\/section>/.exec(await page.text())![0];
    assert.match(b, /type="submit" disabled /);
    assert.match(b, /That’s 3 runs in 24 hours\. Try again tomorrow\./);
    assert.match(b, /title="Up to 20 runs a day"/, "the other bot keeps its own limit");
    assert.equal(asker(t).length, 3);
    // the same person can still ask another bot, and someone else can ask this one
    assert.equal((await runNow(t, me, other, last)).headers.get("location"), `/${last}?scan=asked#bot-scans`);
    assert.equal((await runNow(t, await t.person(), bot, last)).headers.get("location"), `/${last}?scan=asked#bot-scans`);
  } finally {
    delete RUNS_PERSON[bot.id];
  }
});
test("each bot has a daily cap for everyone together; a maintainer has no limit and doesn't count", async () => {
  const t = await testWorker();
  const bot = await approvedBot(t);
  const other = await approvedBot(t, "Another bot");
  const ids = Array.from({ length: 13 }, (_, i) => `2025/${800 + i}`);
  for (const id of ids) paper(t, id);
  await listen(t, bot);
  await listen(t, other);
  assert.equal(runsDailyFor(bot.id), 200);
  assert.equal(runsDailyFor("bot-ai-reviewer"), 100);
  // 199 runs of this bot asked for by others today, and one each of a maintainer's and of another bot's
  const now = new Date().toISOString();
  for (let i = 0; i < 199; i++)
    t.d1.run("INSERT INTO scans (bot_id, target, version, state, requested_by, requested_at, updated_at) VALUES (?1, ?2, 'x', 'done', ?3, ?4, ?4)", bot.id, `2024/${1000 + i}`, `someone-${i}`, now);
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, requested_by, requested_at, updated_at) VALUES (?1, '2024/9', 'x', 'done', ?2, ?3, ?3)", bot.id, MAINTAINER_ID, now);
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, requested_by, requested_at, updated_at) VALUES (?1, '2024/8', 'x', 'done', 'someone', ?2, ?2)", other.id, now);
  const me = await t.person();
  assert.equal((await runNow(t, me, bot, ids[0])).headers.get("location"), `/${ids[0]}?scan=asked#bot-scans`, "the 200th");
  const refused = await runNow(t, await t.person(), bot, ids[1]);
  assert.equal(refused.headers.get("location"), `/${ids[1]}?scan=busy&bot=${bot.id}#bot-scans`);
  assert.match(await t.text(`/${ids[1]}?scan=busy&bot=${bot.id}`), /This bot is at its limit for today\. Try again tomorrow\./);
  // the other bot has its own
  assert.equal((await runNow(t, me, other, ids[1])).headers.get("location"), `/${ids[1]}?scan=asked#bot-scans`);
  // a maintainer has no limit: over the cap, and past ten of their own
  const boss = await t.person({ maintainer: true });
  for (const id of ids.slice(1, 13)) assert.equal((await runNow(t, boss, bot, id)).headers.get("location"), `/${id}?scan=asked#bot-scans`);
});

test("a bot that only comments has a row saying so, not a read", async () => {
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
  assert.match(b, /data-state="none"/);
  assert.equal(line(b), "Left 1 comment");
  assert.equal(got(b), "", "a bot that reports no scans has no second line");
  assert.match(b, new RegExp(`<a class="scan-toggle" href="#comment-${id}" role="button" aria-expanded="false" data-opens="left">Left 1 comment</a>`));
  assert.equal((b.match(/<li class="scan"/g) ?? []).length, 1);
});

test("a bot that reports scans: what it left and what it received are two lines", async () => {
  const t = await testWorker();
  paper(t);
  paper(t, "2025/700");
  const bot = await approvedBot(t);
  // it read 2025/700 and, as Future Work does, posted about it on an earlier paper
  assert.equal((await put(t, bot, { state: "done" }, "2025/700")).status, 200);
  const r = await t.postJson(`/api/papers/${ID}/comments`, { title: "Later work", body: "2025/700 extends Theorem 2." }, bot);
  const id = ((await r.json()) as { id: number }).id;
  await put(t, bot, { state: "done", comments: [id] }, "2025/700");

  // the earlier paper: it wasn't read, and it received a comment
  let b = await box(t);
  assert.match(b, /data-state="none"/);
  assert.equal(line(b), "Not scanned yet");
  assert.equal(got(b), "Received 1 comment from other papers");
  assert.match(b, new RegExp(`<a class="scan-toggle" href="#comment-${id}" role="button" aria-expanded="false" data-opens="got">1 comment</a>`));
  assert.doesNotMatch(b, /Run now|left 1 comment|data-kind="left"/);
  const pub = (await (await t.get(`/api/papers/${ID}/scans`)).json()) as { scans: { read: string; comments: number; comments_received: number; comments_elsewhere: unknown[] }[] };
  assert.deepEqual([pub.scans[0].read, pub.scans[0].comments, pub.scans[0].comments_received, pub.scans[0].comments_elsewhere], ["none", 0, 1, []]);
  // opened, the card says whose scan it came from
  assert.equal(panelUrl(b, "got"), `/${ID}/scans/comments?bot=${bot.id}&kind=got&ids=${id}`);
  const card = await t.text(panelUrl(b, "got"));
  assert.match(card, /<span>From the scan of<\/span> <a class="scan-card-paper" href="\/2025\/700">2025\/700<\/a><span class="scan-card-title">Paper 2025\/700<\/span>/);
  assert.match(card, />Later work<\/a>/);
  assert.equal((await t.text(`/${ID}/scans/comments?bot=${bot.id}`)).trim(), "", "nothing was left by a scan of this paper");

  // once the bot takes requests, Run now is offered here
  await listen(t, bot);
  b = await box(t);
  assert.match(b, /Run now/);
  assert.equal((await runNow(t, await t.person(), bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);

  // the paper that was read: one line, saying where its comment went
  b = await box(t, "2025/700");
  assert.equal(line(b), `Left 1 comment on ${ID}`);
  assert.equal(got(b), "Received no comments from other papers yet");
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
  assert.equal(line(b), "Left 3 comments on 2023/100, 2023/200");
  assert.match(b, new RegExp(`<a class="scan-toggle" href="/comments/${a}" role="button" aria-expanded="false" data-opens="left">Left 3 comments</a> on <a href="/comments/${a}">2023/100</a>, <a href="/comments/${c}">2023/200</a>`));
  assert.match(b, new RegExp(`<div class="scan-comments" data-kind="left" data-url="/${ID}/scans/comments\\?bot=${bot.id}&amp;kind=left&amp;ids=${a},${b2},${c}" hidden></div>`));
  assert.equal(got(b), "Received no comments from other papers yet");
  assert.doesNotMatch(b, /data-kind="got"/);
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
  assert.equal(line(b), "Left 1 comment · 1 more on 2023/100");
  assert.match(b, new RegExp(`href="#comment-${here}" role="button" aria-expanded="false" data-opens="left">Left 1 comment</a>`));

  // a later report of the same run keeps them; a new run starts with none
  await put(t, bot, { state: "running" });
  await put(t, bot, { state: "running", comments: [c] });
  await put(t, bot, { state: "done" });
  // the comment on this page is no longer this run's own: the first line drops it, the second has it
  assert.equal(line(await box(t)), "Left 1 comment on 2023/200");
  assert.equal(got(await box(t)), "Received 1 comment from other papers");
  await put(t, bot, { state: "running" });
  await put(t, bot, { state: "done" });
  assert.equal(line(await box(t)), "Left no comments");

  assert.equal(await errorOf(await put(t, bot, { state: "done", comments: "12" })), "bad_comments");
  assert.equal(await errorOf(await put(t, bot, { state: "done", comments: [1.5] })), "bad_comments");
});

test("a row's comments open as cards: where each is, its text, its score and the reader's vote", async () => {
  const t = await testWorker();
  paper(t);
  t.paper("2023/100", ["Eve"]);
  const bot = await approvedBot(t);
  const post = async (id: string, f: Record<string, string>) => ((await (await t.postJson(`/api/papers/${id}/comments`, f, bot)).json()) as { id: number }).id;
  const away = await post("2023/100", { title: "A gap in Lemma 2", body: "The bound needs $q < 2^{64}$; see 2025/542.", kind: "issue", severity: "high" });
  const here = await post(ID, { title: "Erratum", body: "Fixed in this version." });
  await put(t, bot, { state: "done", comments: [away, here] });
  const me = await t.person();
  assert.equal((await t.form(`/comments/${away}/vote`, { vote: "1" }, me)).status, 303);
  await t.postJson(`/api/papers/2023/100/comments`, { body: "Agreed.", reply_to: away }, await t.token(me));

  // the row names its comments, this page's own first
  const url = panelUrl(await box(t));
  assert.equal(url, `/${ID}/scans/comments?bot=${bot.id}&kind=left&ids=${here},${away}`);
  const r = await t.get(url, me);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const cards = (await r.text()).split('<article class="scan-card"').slice(1);
  assert.equal(cards.length, 2);
  // this page's own first, with no "On" line
  assert.match(cards[0], new RegExp(`data-comment="${here}"`));
  assert.match(cards[0], /<div class="scan-card-where tex">On this paper<\/div>/);
  assert.match(cards[0], /<a class="cm-post-text tex" href="\/comments\/\d+">Erratum<\/a>/);
  // then the one on another paper: where, the issue line, the text with its links, the score, my vote, its reply
  assert.match(cards[1], /<span>On<\/span> <a class="scan-card-paper" href="\/2023\/100">2023\/100<\/a><span class="scan-card-title">Paper 2023\/100<\/span>/);
  assert.match(cards[1], /High issue<\/a><span class="cm-dot">·<\/span><span class="cm-st cm-st-open">Open<\/span>/);
  assert.match(cards[1], /The bound needs \$q &lt; 2\^\{64\}\$; see <a href="\/2025\/542">2025\/542<\/a>\./);
  assert.match(cards[1], /<form class="cm-vote is-up" method="post" action="\/comments\/\d+\/vote">/);
  assert.match(cards[1], /aria-label="Upvote" aria-pressed="true"/);
  assert.match(cards[1], /<span class="cm-score" aria-label="Score">1<\/span>/);
  assert.match(cards[1], /<span>1 reply<\/span>/);
  // signed out: the same cards, no vote marked
  const anon = await t.text(url);
  assert.match(anon, /<form class="cm-vote" method="post"/);
  assert.doesNotMatch(anon, /aria-pressed="true"/);
  // a page cached before its rows named them: the same cards
  assert.equal(await t.text(`/${ID}/scans/comments?bot=${bot.id}`), anon);
  assert.equal((await t.get(`/${ID}/scans/comments?bot=bot-nobody`)).status, 404);
  // only that bot's own comments show, whatever the URL names
  const other = await t.bot("Other");
  const theirs = ((await (await t.postJson(`/api/papers/${ID}/comments`, { title: "Not the bot's", body: "Mine." }, other)).json()) as { id: number }).id;
  const named = await t.text(`/${ID}/scans/comments?bot=${bot.id}&kind=left&ids=${theirs},${away}`);
  assert.equal(named.split('<article class="scan-card"').length - 1, 1);
  assert.doesNotMatch(named, /Not the bot/);
  // received: only what is on this page
  assert.doesNotMatch(await t.text(`/${ID}/scans/comments?bot=${bot.id}&kind=got&ids=${here},${away}`), new RegExp(`data-comment="${away}"`));
  // not a bot a maintainer approved, or not a paper
  assert.equal((await t.get(`/${ID}/scans/comments?bot=${other.id}&ids=${theirs}`)).status, 404);
  assert.equal((await t.get(`/${ID}/scans/comments?bot=bot-nobody&ids=${away}`)).status, 404);
  assert.equal((await t.get(`/2025/999/scans/comments?bot=${bot.id}&ids=${away}`)).status, 404);
});

test("a bot that is away keeps its row and Run now, and the request waits for it", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const me = await t.person();
  await listen(t, bot);
  const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
  const away = (hours: number) => t.d1.run("UPDATE scan_bots SET listening_at = ?1", ago(hours));
  away(6);
  assert.match(await box(t), /Not scanned yet[\s\S]*Run now/);
  assert.equal((await runNow(t, me, bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  // days later it is still waiting, asked for once, and the bot gets it when it is back
  t.d1.run("UPDATE scans SET requested_at = ?1, updated_at = ?1", ago(72));
  away(78);
  const b = await box(t);
  assert.match(b, /Waiting for the bot/);
  assert.doesNotMatch(b, /Run now|Scanning now/);
  await runNow(t, await t.person(), bot);
  assert.deepEqual(asker(t), [{ requested_by: me.id, state: "requested" }]);
  assert.deepEqual(((await (await listen(t, bot)).json()) as Requests).requests.map((x) => x.paper), [ID]);

  // gone for over a week: no row on a paper it never read, and no requests
  const other = "2025/543";
  paper(t, other);
  assert.match(await box(t, other), /Run now/);
  away(8 * 24);
  assert.equal(await box(t, other), "");
  assert.match((await runNow(t, me, bot, other)).headers.get("location")!, /scan=bot_off/);
});

test("a request nobody picked up in 30 days lapses, and a run that goes quiet has failed", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t);
  const me = await t.person();
  await listen(t, bot);
  await runNow(t, me, bot);
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  t.d1.run("UPDATE scans SET requested_at = ?1, updated_at = ?1", ago(31 * 1440));
  assert.deepEqual(((await (await listen(t, bot)).json()) as Requests).requests, []);
  let b = await box(t);
  assert.match(b, /Not scanned yet[\s\S]*Run now/);
  assert.doesNotMatch(b, /Waiting for the bot/);

  // asked again, started, then silence
  assert.equal((await runNow(t, me, bot)).headers.get("location"), `/${ID}?scan=asked#bot-scans`);
  await put(t, bot, { state: "running" });
  assert.match(await box(t), /data-state="running"[\s\S]*Scanning this version/);
  t.d1.run("UPDATE scans SET updated_at = ?1", ago(31));
  b = await box(t);
  assert.match(b, /Last run failed/);
  assert.match(b, /Run now/);
  assert.equal(asker(t).length, 1);
});

test("another bot's row doesn't say what it received from other papers, running or not", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t, "AI Reviewer");
  await listen(t, bot);
  await put(t, bot, { state: "running", progress: "Reading the paper" });
  let b = await box(t);
  assert.match(b, /Reading the paper/);
  assert.doesNotMatch(b, /Received/);
  await put(t, bot, { state: "done", summary: "Scan complete (Carbon): no issues found" });
  b = await box(t);
  assert.doesNotMatch(b, /Received/);
  // Future Work, which links papers, still says it at zero
  const fw = await approvedBot(t);
  await put(t, fw, { state: "done" });
  assert.match(await box(t), /Received no comments from other papers yet/);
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

test("a bot's profile shows the papers it scanned: a tile per year and a square per paper", async () => {
  const t = await testWorker();
  paper(t);
  paper(t, "2025/543");
  t.paper("2025/544", ["Cy"]);
  paper(t, "2024/007");
  const bot = await approvedBot(t);
  // its bio: each line a paragraph, **bold** and links kept; the page's description runs them together
  t.d1.run("UPDATE users SET bot_bio = ?2 WHERE id = ?1", bot.id, "Reads papers. **Why?** Full reviews at [our site](https://bot.example/).\r\n\r\n[Contact us](https://bot.example/contact) with feedback.");
  const profile = await t.text(`/u/${bot.id}`);
  assert.match(profile, /<p class="bot-bio">Reads papers\. <strong>Why\?<\/strong> Full reviews at <a href="https:\/\/bot\.example\/" rel="ugc noopener">our site<\/a>\.<\/p>\s*<p class="bot-bio"><a href="https:\/\/bot\.example\/contact" rel="ugc noopener">Contact us<\/a> with feedback\.<\/p>/);
  assert.match(profile, /<meta name="description" content="Reads papers\. Why\? Full reviews at our site\. Contact us with feedback\.">/);
  const card = async (q = "") => /<section class="eprintCard bot-scanned"[\s\S]*?<\/section>/.exec(await t.text(`/u/${bot.id}${q}`))?.[0] ?? "";
  assert.equal(await card(), "", "no card before it has finished a scan");
  assert.equal((await t.get(`/u/${bot.id}/scanned/2025`)).status, 404);

  await put(t, bot, { state: "done" }); // the copy we serve
  await put(t, bot, { state: "done", version: OLD }, "2025/543"); // an older copy
  await put(t, bot, { state: "running" }, "2024/007"); // not finished: not scanned
  let c = await card();
  assert.match(c, /<strong>2 of 4 papers<\/strong> scanned\./);
  assert.match(c, /title="2025: 2 of 3 papers scanned" aria-current="true"/);
  assert.match(c, /title="2024: 0 of 1 paper scanned"/);
  assert.match(c, new RegExp(`<div class="home-grid" data-year="2025" data-src="/u/${bot.id}/scanned/">`));
  assert.match(c, /2 of 3 scanned, 1 on an older version/);
  assert.match(c, /<a href="\/2025\/542" title="2025\/542 · scanned"/);
  assert.match(c, /<a class="o" href="\/2025\/543" title="2025\/543 · scanned an older version"/);
  assert.match(c, /<a class="m" href="\/2025\/544" title="2025\/544 · not scanned"/);
  assert.match(c, /older version<\/li>/);

  // another year: ?year= on the page (the arrows and tiles without JS), and the grid alone for app.js
  assert.match(c, new RegExp(`<a class="grid-nav next" href="/u/${bot.id}\\?year=2024#scanned" data-grid-year="2024"`));
  c = await card("?year=2024");
  assert.match(c, /data-year="2024"[\s\S]*0 of 1 scanned<[\s\S]*<a class="m" href="\/2024\/007"/);
  assert.doesNotMatch(c, /older version<\/li>/);
  const frag = await t.get(`/u/${bot.id}/scanned/2025`);
  assert.equal(frag.status, 200);
  assert.match(await frag.text(), /^<div class="home-grid" data-year="2025"[\s\S]*2 of 3 scanned, 1 on an older version/);
  assert.equal((await t.get(`/u/${bot.id}/scanned/1901`)).status, 404);

  // a bot that is no longer approved shows none
  t.d1.run("UPDATE users SET bot_approved_at = NULL WHERE id = ?1", bot.id);
  assert.equal(await card(), "");
});

test("a finished run says what it found: its counts make the row a review's, and the profile's squares", async () => {
  const t = await testWorker();
  paper(t);
  paper(t, "2025/543");
  const bot = await approvedBot(t, "AI Reviewer");
  const line = "Scan complete (Carbon): 1 high issue, already reported by Future Work; lesser issues in the full report";
  const found = { critical: 0, high: 1, medium: 1, low: 2 };

  // while running, the fields are ignored; a done report keeps them
  assert.equal((await put(t, bot, { state: "running", summary: line, found, model: "gemini-4-carbon" })).status, 200);
  let r = (await (await put(t, bot, { state: "done", summary: ` ${line}\n`, found, model: "gemini-4-carbon" })).json()) as { summary: string; found: Record<string, number>; model: string };
  assert.deepEqual([r.summary, r.found, r.model], [line, found, "gemini-4-carbon"]);
  let b = await box(t);
  // counts but nothing posted: it found the issue, it didn't post it (a review's row: reviewRow below)
  assert.match(b, /<span class="scan-line">Found 1 high issue<\/span>/);
  assert.doesNotMatch(b, /scan-summary/);
  const pub = (await (await t.get(`/api/papers/${ID}/scans`)).json()) as { scans: { summary: string; found: Record<string, number>; model: string }[] };
  assert.deepEqual([pub.scans[0].summary, pub.scans[0].found, pub.scans[0].model], [line, found, "gemini-4-carbon"]);

  // the profile's square takes the worst severity's colour and the line as its tooltip; the legend links the word
  await put(t, bot, { state: "done", summary: "Scan complete (Carbon): no issues found", found: { critical: 0, high: 0, medium: 0, low: 0 } }, "2025/543");
  // medium and low are one colour, "lesser issues", never told apart
  paper(t, "2025/544");
  await put(t, bot, { state: "done", summary: "Scan complete (Carbon): no high or critical issues; lesser issues in the full report", found: { critical: 0, high: 0, medium: 2, low: 1 } }, "2025/544");
  const card = /<section class="eprintCard bot-scanned"[\s\S]*?<\/section>/.exec(await t.text(`/u/${bot.id}`))?.[0] ?? "";
  assert.match(card, /<a class="sev-high" href="\/2025\/542" title="2025\/542 · scanned · Scan complete \(Carbon\): 1 high issue, already reported by Future Work; lesser issues in the full report"/);
  assert.match(card, /<a href="\/2025\/543" title="2025\/543 · scanned · Scan complete \(Carbon\): no issues found"/);
  assert.match(card, /<li><i class="sev-high"><\/i>found a <a href="\/severity#high"[^>]*>high<\/a> issue<\/li>/);
  assert.match(card, /<a class="sev-lesser" href="\/2025\/544" title="2025\/544 · scanned · Scan complete \(Carbon\): no high or critical issues; lesser issues in the full report"/);
  assert.match(card, /<li><i class="sev-lesser"><\/i>found <a href="\/severity">lesser issues<\/a><\/li>/);
  assert.doesNotMatch(card, /sev-medium|sev-low|medium|\blow\b/);

  // bad values are refused; a new run starts without them
  assert.equal(await errorOf(await put(t, bot, { state: "done", found: { high: "one" } })), "bad_found");
  assert.equal(await errorOf(await put(t, bot, { state: "done", found: [1] })), "bad_found");
  assert.equal(await errorOf(await put(t, bot, { state: "done", summary: 7 })), "bad_summary");
  assert.equal(await errorOf(await put(t, bot, { state: "done", model: "x".repeat(81) })), "bad_model");
  await put(t, bot, { state: "running", progress: "Reading the paper" });
  r = (await (await put(t, bot, { state: "done" })).json()) as typeof r;
  assert.deepEqual([r.summary, r.found, r.model], [null, null, null]);
  b = await box(t);
  assert.doesNotMatch(b, /scan-summary/);

  // a line with no counts is shown under the row as the bot wrote it, each severity word linked
  await put(t, bot, { state: "done", summary: line });
  b = await box(t);
  assert.match(b, /<span class="scan-summary">Scan complete \(Carbon\): 1 <a class="scan-sev" href="\/severity#high" title="High: [^"]+">high<\/a> issue, already reported by Future Work; lesser issues in the full report<\/span>/);
});

test("a review's row: what it posted, each Issue on a line, the rest counted in its full report", async () => {
  const t = await testWorker();
  paper(t);
  const fw = await approvedBot(t, "Future Work");
  const bot = await approvedBot(t, "AI Reviewer");
  const post = async (who: Who, f: Record<string, unknown>) => ((await (await t.postJson(`/api/papers/${on}/comments`, f, who)).json()) as { id: number }).id;
  let on = ID;
  const done = (found: Record<string, number>, comments: number[] = []) =>
    put(t, bot, { state: "done", found, comments, model: "gemini-4-carbon", report_url: "https://review.example/2025/542" }, on);
  // the reviewer's row, and its text
  const row = async () => /<li class="scan[^"]*"[^>]*>(?:(?!<\/li>)[\s\S])*?AI Reviewer[\s\S]*?<\/li>/.exec(await box(t, on))?.[0] ?? "";
  const text = (r: string) => [...`>${r}<`.matchAll(/>([^<>]*)</g)].map((m) => m[1]).join(" ").replace(/\s+/g, " ").trim();

  // nothing to post: one link to the scale, and the rest left to the report, uncounted; the date stands alone on the right
  await done({ critical: 0, high: 0, medium: 4, low: 3 });
  let r = await row();
  assert.equal(line(r), "No high or critical issues");
  assert.match(r, /^<li class="scan scan-review" data-state="current">/);
  assert.equal(r.match(/href="\/severity/g)?.length, 1);
  assert.match(text(r), /Gemini 4 Carbon · Lesser issues in the full report ↗$/);
  assert.match(r, /<a href="https:\/\/review.example\/2025\/542" rel="noopener">full report ↗<\/a>/);
  assert.doesNotMatch(r, /Full report|Received|scan-summary/);
  assert.doesNotMatch(text(r), /medium|low\b|\b7\b/, "no count of them");

  // an Issue it opened: the headline says it posted it, and the Issue's line goes to it
  const own = await post(bot, { kind: "issue", severity: "high", title: "Past session keys recoverable", body: "x" });
  await done({ critical: 0, high: 1, medium: 2, low: 3 }, [own]);
  r = await row();
  assert.equal(line(r), "Posted 1 high issue");
  assert.match(r, new RegExp(`<span class="scan-issue"><a class="cm-flair cm-flair-issue cm-sev cm-sev-high" href="/severity#high"[^>]*>High issue</a> <a href="#comment-${own}">Past session keys recoverable</a></span>`));
  assert.match(text(r), /Gemini 4 Carbon · Lesser issues in the full report ↗$/);

  // an issue someone else reported first (on another paper): it answered in their thread, and the line goes to their Issue
  paper(t, (on = "2025/543"));
  const theirs = await post(fw, { kind: "issue", severity: "high", title: "First-order leak in the refresh gadget", body: "x" });
  const reply = await post(bot, { body: "Found independently.", reply_to: theirs });
  await done({ critical: 0, high: 1, medium: 0, low: 0 }, [reply]);
  r = await row();
  assert.equal(line(r), "Posted 1 high issue");
  assert.match(r, new RegExp(`<a href="#comment-${theirs}">First-order leak in the refresh gadget</a><span class="scan-issue-by"> · first reported by Future Work[^<]*</span>`));
  assert.match(text(r), /Gemini 4 Carbon · Full report ↗$/);

  // a reply in someone's low Issue: a lesser issue, so it has no line, alone or beside a high one
  paper(t, (on = "2025/545"));
  const low = await post(fw, { kind: "issue", severity: "low", title: "Incomplete amplification proof", body: "x" });
  const agreed = await post(bot, { body: "Found independently.", reply_to: low });
  await done({ critical: 0, high: 0, medium: 1, low: 2 }, [agreed]);
  r = await row();
  assert.equal(line(r), "No high or critical issues");
  assert.doesNotMatch(r, /scan-issue|cm-sev-low/);
  assert.match(text(r), /Gemini 4 Carbon · Lesser issues in the full report ↗$/);
  const high = await post(bot, { kind: "issue", severity: "high", title: "The bound fails", body: "x" });
  await done({ critical: 0, high: 1, medium: 1, low: 2 }, [agreed, high]);
  r = await row();
  assert.equal(line(r), "Posted 1 high issue");
  assert.equal(r.match(/<span class="scan-issue">/g)?.length, 1);
  assert.doesNotMatch(r, /cm-sev-low/);

  // many: three lines, then the rest open in place
  paper(t, (on = "2025/544"));
  const ids = [];
  for (const n of [1, 2, 3, 4]) ids.push(await post(bot, { kind: "issue", severity: "critical", title: `Break ${n}`, body: "x" }));
  await done({ critical: 4, high: 0, medium: 0, low: 0 }, ids);
  r = await row();
  assert.equal(line(r), "Posted 4 critical issues");
  assert.equal(r.match(/<span class="scan-issue">/g)?.length, 4);
  assert.match(r, new RegExp(`<span class="scan-issue"><a class="scan-toggle" href="#comment-${ids[3]}"[^>]*>1 more</a></span>`));
  assert.doesNotMatch(r, /Break 4/);

  // a run on a new copy is not a review of the one we serve: back to the usual row
  t.d1.run("UPDATE scans SET version = ?1 WHERE target = ?2", OLD, on);
  r = await row();
  assert.doesNotMatch(r, /scan-issue|scan-tail|scan-review/);
});

/** An original manuscript with `n` versions. */
function manuscript(t: TestWorker, uploader: Who, id = "2026-11-15/3", n = 2) {
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, ?2, ?3, ?4, '2026-11-15T10:00:00Z')", id, id.slice(0, 10), Number(id.slice(11)), uploader.id);
  for (let v = 1; v <= n; v++)
    t.d1.run(
      "INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?1, ?2, ?3, '[\"Ada\"]', 'An abstract.', 'pdf', ?4, ?5, 9, ?6)",
      id, v, `A note, v${v}`, `manuscripts/${id}-${v}.pdf`, `sha-${v}`, `2026-11-${14 + v}T10:00:00Z`,
    );
}

test("an original manuscript has the box too: scans by version number, Run now, requests named as manuscripts", async () => {
  const t = await testWorker();
  const MS = "2026-11-15/3";
  const ada = await t.person();
  manuscript(t, ada, MS, 10);
  const bot = await approvedBot(t);
  const report = (body: unknown, id = MS) => t.postJson(`/api/manuscripts/${id}/scans`, body, bot, "PUT");
  assert.equal(await box(t, MS), "");
  const r = await report({ state: "done", version: "https://opencryptology.test/2026-11-15/3/v9.pdf" });
  assert.equal(r.status, 200, await r.clone().text());
  const j = (await r.json()) as { manuscript: string; paper?: string; version: { stamp: string; url: string } };
  assert.deepEqual([j.manuscript, j.paper, j.version], [MS, undefined, { stamp: "9", url: "https://opencryptology.test/2026-11-15/3/v9.pdf" }]);
  assert.match(await box(t, MS), /data-state="older"[\s\S]*<a href="\/2026-11-15\/3\/v9\.pdf"/);
  assert.equal(await errorOf(await report({ state: "done", version: "11" })), "bad_version");
  assert.equal((await report({ state: "done" }, "2026-11-15/4")).status, 404);
  assert.notEqual((await t.postJson(`/api/papers/${MS}/scans`, { state: "done" }, bot, "PUT")).status, 200, "a manuscript isn't a paper");

  // Run now, and what the bot gets
  await listen(t, bot);
  assert.match(await box(t, MS), /action="\/2026-11-15\/3\/scans"/);
  assert.equal((await runNow(t, ada, bot, MS)).headers.get("location"), `/${MS}?scan=asked#bot-scans`);
  const q = (await (await listen(t, bot)).json()) as { requests: Record<string, unknown>[] };
  assert.deepEqual(q.requests.map(({ requested_at: _, ...x }) => x), [
    { manuscript: MS, manuscript_url: `https://opencryptology.test/api/manuscripts/${MS}`, version: { stamp: "10", url: `https://opencryptology.test/${MS}/v10.pdf` } },
  ]);
  assert.equal((await t.get(`/${MS}`)).headers.get("cache-control"), "no-store", "a run is on its way");
  assert.equal((await report({ state: "done" })).status, 200);
  assert.match(await box(t, MS), /data-state="current"/, "v10 is newer than v9");
  assert.equal(((await (await t.get(`/api/manuscripts/${MS}/scans`)).json()) as { manuscript: string }).manuscript, MS);

  // the bot's profile: counted apart from the ePrint papers of 2026
  paper(t, "2026/100");
  await put(t, bot, { state: "done" }, "2026/100");
  const card = /<section class="eprintCard bot-scanned"[\s\S]*?<\/section>/.exec(await t.text(`/u/${bot.id}`))![0];
  assert.match(card, /<strong>1 of 1 paper<\/strong> scanned\./);
  assert.match(card, /1 of 1 <a href="\/manuscripts">original manuscripts<\/a> scanned\./);

  t.d1.run("UPDATE manuscripts SET removed_at = '2026-12-01T00:00:00Z' WHERE id = ?1", MS);
  assert.equal((await report({ state: "done" })).status, 404, "removed");
});

test("comments left across papers and manuscripts: each side's panel names the other", async () => {
  const t = await testWorker();
  paper(t);
  manuscript(t, await t.person());
  const MS = "2026-11-15/3";
  const bot = await approvedBot(t);
  const post = async (path: string, title: string) => ((await (await t.postJson(`${path}/comments`, { kind: "issue", severity: "high", title, body: "x" }, bot)).json()) as { id: number }).id;
  const onMs = await post(`/api/manuscripts/${MS}`, "The bound fails");
  const onPaper = await post(`/api/papers/${ID}`, "Broken by a note");
  await put(t, bot, { state: "done", comments: [onMs] });
  await t.postJson(`/api/manuscripts/${MS}/scans`, { state: "done", comments: [onPaper] }, bot, "PUT");
  let b = await box(t);
  assert.equal(line(b), `Left 1 comment on ${MS}`);
  assert.match(await t.text(panelUrl(b)), /On<\/span> <a class="scan-card-paper" href="\/2026-11-15\/3">2026-11-15\/3<\/a><span class="scan-card-title">A note, v2</);
  assert.match(await t.text(panelUrl(b, "got")), /From the scan of<\/span> <a class="scan-card-paper" href="\/2026-11-15\/3">/);
  b = await box(t, MS);
  assert.equal(line(b), `Left 1 comment on ${ID}`);
  assert.equal(got(b), "Received 1 comment from other papers");
  assert.match(await t.text(panelUrl(b, "got")), /From the scan of<\/span> <a class="scan-card-paper" href="\/2025\/542">/);
});

test("a list's bot count agrees with the paper's box", async () => {
  const t = await testWorker();
  paper(t);
  /** How many bots the paper's row in its year's list says read it ("" when it shows none), as the box has it. */
  const both = async () => {
    const html = await t.text("/2025");
    const listed = /href="\/2025\/542#bot-scans"[^>]*>[\s\S]*?<\/svg>(\d+)<\/a>/.exec(html)?.[1] ?? "";
    const { scans } = (await (await t.get(`/api/papers/${ID}/scans`)).json()) as { scans: { read: string }[] };
    assert.equal(listed, String(scans.filter((s) => s.read === "current").length || ""));
    return listed;
  };
  const a = await approvedBot(t);
  assert.equal(await both(), "");
  await listen(t, a);
  assert.equal(await both(), "", "a bot that takes requests");
  await put(t, a, { state: "done", version: OLD });
  assert.equal(await both(), "", "an older copy doesn't count");
  await put(t, a, { state: "done" });
  assert.equal(await both(), "1");
  const b = await approvedBot(t, "Poster");
  assert.equal((await t.postJson(`/api/papers/${ID}/comments`, { title: "A note", body: "x" }, b)).status, 201);
  assert.equal(await both(), "1", "a post is not a read");
  const c = await approvedBot(t, "Third");
  await put(t, c, { state: "failed" });
  assert.equal(await both(), "1", "a failed run doesn't count");
});

test("a comment doesn't mark the paper as read: the bot's report does", async () => {
  const t = await testWorker();
  paper(t);
  const bot = await approvedBot(t, "A0 Review");
  const listed = async () => /href="\/2025\/542#bot-scans" title="([^"]*)"/.exec(await t.text("/2025"))?.[1] ?? "";
  const inGrid = async () => /href="\/2025\/542" title="2025\/542 · scanned/.test(await t.text(`/u/${bot.id}`));
  assert.equal((await t.postJson(`/api/papers/${ID}/comments`, { title: "A note", body: "x" }, bot)).status, 201);
  let b = await box(t);
  assert.match(b, /data-state="none"/);
  assert.equal(line(b), "Left 1 comment");
  assert.deepEqual([await listed(), await inGrid()], ["", false]);

  assert.equal((await put(t, bot, { state: "done", summary: "Fixable", model: "gemini-4-carbon" })).status, 200);
  b = await box(t);
  assert.match(b, /data-state="current"/);
  assert.equal(line(b), "Left 1 comment");
  assert.equal(got(b), "");
  assert.match(b, /<\/time> · Gemini 4 Carbon<\/span>[\s\S]*<span class="scan-summary">Fixable<\/span>/, "its own line and its model");
  assert.deepEqual([await listed(), await inGrid()], ["1 bot scanned this version", true]);
});
