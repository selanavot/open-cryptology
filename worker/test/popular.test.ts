// Paper reads (popular.ts): people's and agents' reads are recorded once per paper, day and
// address; the homepage lists the most read (reads.ts). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { eprintIdOf, prunePaperReads, readerOf } from "../src/popular";
import { clearRankCache, countReads, isoDay } from "../src/reads";

// Claude Code fetches from people's own machines, unverified (a ChatGPT-User line would need Cloudflare's verification).
const claude = (ip: string) => ({ "user-agent": "Claude-User (claude-code/2.0; +https://support.anthropic.com/)", "cf-connecting-ip": ip });
const browser = (ip: string) => ({ "user-agent": "Mozilla/5.0 (Macintosh)", "accept-language": "en", "sec-fetch-site": "none", "cf-connecting-ip": ip });

test("paper ids and readers", () => {
  assert.equal(eprintIdOf("/2024/7.pdf"), "2024/007");
  assert.equal(eprintIdOf("/2024/1234"), "2024/1234");
  assert.equal(eprintIdOf("/api/papers/2024/085"), "2024/085");
  // the abstract page, PDF, full text (Markdown), JSON and stored versions all count as reading the paper
  assert.equal(eprintIdOf("/2024/123.md"), "2024/123");
  assert.equal(eprintIdOf("/2024/123/versions/20261128T112835Z.pdf"), "2024/123");
  assert.equal(eprintIdOf("/2026-11-15/3"), "");
  assert.equal(eprintIdOf("/search"), "");
  assert.equal(readerOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(readerOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(readerOf("2001:0db8:0001::"), "2001:db8:1:0::/64");
  assert.equal(readerOf("203.0.113.7"), "203.0.113.7");
});

test("people's and agents' reads are counted per address and day; the homepage lists the most read, with their waves", async () => {
  const t = await testWorker();
  t.paper("2025/100", ["Ada Lovelace"]);
  t.paper("2025/200", ["Alan Turing"]);
  t.paper("2025/300", ["Grace Hopper"]);
  // 2025/200: three readers (one of them twice, and two IPv6 addresses in one /64)
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.2", "2001:db8::1", "2001:db8::2"]) await t.get("/2025/200", undefined, claude(ip));
  // 2025/100: two people, from a search engine and from an AI answer's link
  await t.get("/2025/100", undefined, { ...browser("192.0.2.1"), referer: "https://scholar.google.com/" });
  await t.get("/2025/100?utm_source=chatgpt.com", undefined, browser("192.0.2.5"));
  // 2025/300: not counted — a browser with no link to it (a proxied scraper's shape), a crawler, a script, a 404
  for (const ip of ["192.0.2.10", "192.0.2.11", "192.0.2.12"]) await t.get("/2025/300", undefined, browser(ip));
  await t.get("/2025/300", undefined, { ...browser("192.0.2.13"), referer: "https://opencryptology.test/" }); // a click here
  await t.get("/2025/300", undefined, { "user-agent": "Googlebot/2.1", "cf-connecting-ip": "192.0.2.2" });
  await t.get("/2025/300", undefined, { "user-agent": "curl/8", "cf-connecting-ip": "192.0.2.3" });
  await t.get("/2025/999", undefined, { ...browser("192.0.2.4"), referer: "https://t.co/" });
  await t.settle();
  const rows = await t.d1.prepare("SELECT paper_id, reader, client FROM paper_reads ORDER BY paper_id, reader").all<{ paper_id: string; reader: string; client: string }>();
  assert.deepEqual(rows.results.map((r) => `${r.paper_id} ${r.reader} ${r.client}`), [
    "2025/100 192.0.2.1 person",
    "2025/100 192.0.2.5 person",
    "2025/200 198.51.100.1 claude",
    "2025/200 198.51.100.2 claude",
    "2025/200 2001:db8:0:0::/64 claude",
  ]);

  // the homepage shows finished days: move today's reads to yesterday and count them
  t.d1.run("UPDATE paper_reads SET day = ?1", isoDay(-1));
  await countReads(t.env);
  clearRankCache();
  const home = await t.text("/");
  const popular = home.match(/<section class="eprintCard hm-popular" id="hm-popular">\s*<div class="eprintCardHeader"><h3>Popular papers<\/h3><\/div>([\s\S]*?)<\/section>/)![1];
  assert.deepEqual([...popular.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200", "2025/100"]);
  assert.match(popular, /<ol class="rows">[\s\S]*<div class="row-sub">Alan Turing<\/div>/);
  assert.match(popular, /<svg class="reads-chart spark"[\s\S]*?<\/svg><span class="reads-n" [^>]*>3<\/span>/);
});

test("the homepage shows ten popular papers, then ten more per Show more", async () => {
  const t = await testWorker();
  for (let i = 1; i <= 25; i++) {
    const id = `2025/${String(i).padStart(3, "0")}`;
    t.paper(id, ["Ada Lovelace"]);
    // paper i has 30 - i reads yesterday, so 2025/001 is the most read
    t.d1.run("INSERT INTO paper_daily_reads (paper_id, day, people, ai) VALUES (?1, ?2, 0, ?3)", id, isoDay(-1), 30 - i);
  }
  clearRankCache();
  const section = (p: string) => p.match(/<section class="eprintCard hm-popular"[\s\S]*?<\/section>/)![0];
  const rowsOf = (s: string) => [...s.matchAll(/<li( hidden)?><div class="row-main"><a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => ({ id: m[2], hidden: !!m[1] }));

  const first = section(await t.text("/"));
  const r1 = rowsOf(first);
  assert.equal(r1.length, 25, "all 25 papers are in the page");
  assert.deepEqual(r1.filter((r) => !r.hidden).map((r) => r.id), Array.from({ length: 10 }, (_, i) => `2025/${String(i + 1).padStart(3, "0")}`));
  assert.match(first, /<a class="hm-more" href="\/\?popular=20#hm-popular" rel="nofollow" data-step="10">Show more<\/a>/);

  // without JS, the link shows ten more; at the end there is no link
  assert.equal(rowsOf(section(await t.text("/?popular=20"))).filter((r) => !r.hidden).length, 20);
  const all = section(await t.text("/?popular=30"));
  assert.equal(rowsOf(all).filter((r) => !r.hidden).length, 25);
  assert.doesNotMatch(all, /Show more/);
});

test("old rows are pruned by the cron", async () => {
  const t = await testWorker();
  t.d1.run("INSERT INTO paper_reads (paper_id, day, reader, client) VALUES ('2025/100', '2020-01-01', 'x', 'person'), ('2025/100', ?1, 'y', 'person')", new Date().toISOString().slice(0, 10));
  assert.equal(await prunePaperReads(t.env), 1);
});
