// Popular papers (popular.ts): people's and agents' reads are counted once per paper, day and
// address, and the homepage lists the most read, without counts. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { eprintIdOf, prunePaperReads, readerOf } from "../src/popular";

const chatgpt = (ip: string) => ({ "user-agent": "Mozilla/5.0 AppleWebKit/537.36; compatible; ChatGPT-User/1.0; +https://openai.com/bot", "cf-connecting-ip": ip });
const browser = (ip: string) => ({ "user-agent": "Mozilla/5.0 (Macintosh)", "accept-language": "en", "sec-fetch-site": "none", "cf-connecting-ip": ip });

test("paper ids and readers", () => {
  assert.equal(eprintIdOf("/2024/7.pdf"), "2024/007");
  assert.equal(eprintIdOf("/2024/1234"), "2024/1234");
  assert.equal(eprintIdOf("/api/papers/2024/085"), "2024/085");
  assert.equal(eprintIdOf("/2026-11-15/3"), "");
  assert.equal(eprintIdOf("/search"), "");
  assert.equal(readerOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(readerOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(readerOf("2001:0db8:0001::"), "2001:db8:1:0::/64");
  assert.equal(readerOf("203.0.113.7"), "203.0.113.7");
});

test("people's and agents' reads are counted per address and day; the homepage lists the most read", async () => {
  const t = await testWorker();
  t.paper("2025/100", ["Ada Lovelace"]);
  t.paper("2025/200", ["Alan Turing"]);
  t.paper("2025/300", ["Grace Hopper"]);
  // 2025/200: three readers (one of them twice, and two IPv6 addresses in one /64)
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.2", "2001:db8::1", "2001:db8::2"]) await t.get("/2025/200", undefined, chatgpt(ip));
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
    "2025/200 198.51.100.1 chatgpt",
    "2025/200 198.51.100.2 chatgpt",
    "2025/200 2001:db8:0:0::/64 chatgpt",
  ]);

  const home = await t.text("/");
  const popular = home.match(/<h2 id="hm-popular">Popular papers<\/h2>([\s\S]*?)<\/section>/)![1];
  assert.deepEqual([...popular.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200", "2025/100"]);
  assert.match(popular, /<ol class="rows">[\s\S]*<div class="row-sub">Alan Turing<\/div>/);
  assert.doesNotMatch(popular, /\d+ (reads|visits)/);
});

test("old rows are pruned by the cron", async () => {
  const t = await testWorker();
  t.d1.run("INSERT INTO paper_reads (paper_id, day, reader, client) VALUES ('2025/100', '2020-01-01', 'x', 'person'), ('2025/100', ?1, 'y', 'person')", new Date().toISOString().slice(0, 10));
  assert.equal(await prunePaperReads(t.env), 1);
});
