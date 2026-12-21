// Paper reads (popular.ts): people's and agents' reads are recorded once per paper, day and
// address; the homepage lists the most read (reads.ts). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { readIdOf, paperRead, prunePaperReads, readerOf } from "../src/popular";
import { clearRankCache, countReads, hourOf, windowsEnd } from "../src/reads";

// Claude Code fetches from people's own machines, unverified (a ChatGPT-User line would need Cloudflare's verification).
const claude = (ip: string) => ({ "user-agent": "Claude-User (claude-code/2.0; +https://support.anthropic.com/)", "cf-connecting-ip": ip });
const browser = (ip: string) => ({ "user-agent": "Mozilla/5.0 (Macintosh)", "accept-language": "en", "sec-fetch-site": "none", "cf-connecting-ip": ip });

test("paper ids and readers", () => {
  assert.equal(readIdOf("/2024/7.pdf"), "2024/007");
  assert.equal(readIdOf("/2024/1234"), "2024/1234");
  assert.equal(readIdOf("/api/papers/2024/085"), "2024/085");
  assert.equal(readIdOf("/2026-11-15/3"), "2026-11-15/3");
  assert.equal(readIdOf("/2026-11-15/3/v2.pdf"), "2026-11-15/3");
  assert.equal(readIdOf("/search"), "");
  assert.equal(readerOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(readerOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(readerOf("2001:0db8:0001::"), "2001:db8:1:0::/64");
  assert.equal(readerOf("203.0.113.7"), "203.0.113.7");
});

test("a read is the paper's PDF, a stored version or its text; not the abstract page or JSON", () => {
  const read = (path: string) => paperRead({ method: "GET", status: 200, path, ip: "203.0.113.9", client: "agent", agent: "claude" })?.paper ?? null;
  assert.equal(read("/2024/123.pdf"), "2024/123");
  assert.equal(read("/2024/123/versions/20261128T112835Z.pdf"), "2024/123");
  assert.equal(read("/2024/123.md"), "2024/123");
  assert.equal(read("/2024/123"), null);
  assert.equal(read("/2024/123/text"), null); // the text as a web page: not counted as a read
  assert.equal(read("/api/papers/2024/123"), null);
});

test("people's and agents' reads are counted per address and day; the homepage lists the most read, with their waves", async () => {
  const t = await testWorker();
  for (const [id, name] of [["2025/100", "Ada Lovelace"], ["2025/200", "Alan Turing"], ["2025/300", "Grace Hopper"]]) {
    t.paper(id, [name]);
    t.d1.run("UPDATE papers SET pdf_key = ?1 WHERE id = ?2", `pdf/${id}.pdf`, id);
    await t.r2.put(`pdf/${id}.pdf`, "%PDF-1.7");
  }
  // 2025/200: three readers of the PDF (one of them twice, and two IPv6 addresses in one /64); the
  // abstract page alone isn't a read
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.2", "2001:db8::1", "2001:db8::2"]) await t.get("/2025/200.pdf", undefined, claude(ip));
  await t.get("/2025/200", undefined, claude("198.51.100.3"));
  // 2025/100: two people, from a search engine's link to the PDF, and from an AI answer's link to
  // the page, then its PDF link
  await t.get("/2025/100.pdf", undefined, { ...browser("192.0.2.1"), referer: "https://scholar.google.com/" });
  await t.get("/2025/100?utm_source=chatgpt.com", undefined, browser("192.0.2.5"));
  await t.settle();
  await t.get("/2025/100.pdf", undefined, { ...browser("192.0.2.5"), referer: "https://opencryptology.test/2025/100" });
  // 2025/300: not counted — browsers with no link to the PDF (a proxied scraper's shape), a person
  // who only read the abstract, our referrer from an address that didn't come by a link (faked), our
  // JSON as the referrer even after coming by one, a crawler, a script, a 404
  for (const ip of ["192.0.2.10", "192.0.2.11", "192.0.2.12"]) await t.get("/2025/300.pdf", undefined, browser(ip));
  await t.get("/2025/300", undefined, { ...browser("192.0.2.13"), referer: "https://t.co/" });
  await t.get("/2025/300.pdf", undefined, { ...browser("192.0.2.14"), referer: "https://opencryptology.test/2025/300" });
  await t.get("/", undefined, { ...browser("192.0.2.15"), referer: "https://t.co/" });
  await t.settle();
  await t.get("/2025/300.pdf", undefined, { ...browser("192.0.2.15"), referer: "https://opencryptology.test/api/papers/2025/300" });
  await t.get("/2025/300.pdf", undefined, { "user-agent": "Googlebot/2.1", "cf-connecting-ip": "192.0.2.2" });
  await t.get("/2025/300.pdf", undefined, { "user-agent": "curl/8", "cf-connecting-ip": "192.0.2.3" });
  await t.get("/2025/999.pdf", undefined, { ...browser("192.0.2.4"), referer: "https://t.co/" });
  await t.settle();
  const rows = await t.d1.prepare("SELECT paper_id, reader, client FROM read_events ORDER BY paper_id, reader").all<{ paper_id: string; reader: string; client: string }>();
  assert.deepEqual(rows.results.map((r) => `${r.paper_id} ${r.reader} ${r.client}`), [
    "2025/100 192.0.2.1 person",
    "2025/100 192.0.2.5 person",
    "2025/200 198.51.100.1 claude",
    "2025/200 198.51.100.2 claude",
    "2025/200 2001:db8:0:0::/64 claude",
  ]);

  // the homepage counts up to the top of the hour: move the reads an hour back and count them
  t.d1.run("UPDATE read_events SET at = ?1", new Date(Date.now() - 3600e3).toISOString());
  await countReads(t.env);
  clearRankCache();
  const home = await t.text("/");
  const popular = home.match(/<section class="eprintCard hm-popular" id="hm-popular">\s*<div class="eprintCardHeader with-beside"><h3>Most read<\/h3>(<nav class="pills"[\s\S]*?<\/nav>)<\/div>([\s\S]*?)<\/section>/)!.slice(1).join("");
  // Day / Week on the title's line, the day by default (/popular opens on the week)
  assert.match(popular, /^<nav class="pills" aria-label="Period"><a href="\/#hm-popular" aria-current="page">Day<\/a><a href="\/\?days=7#hm-popular">Week<\/a><\/nav>/);
  assert.deepEqual([...popular.matchAll(/<a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => m[1]), ["2025/200", "2025/100"]);
  assert.match(popular, /<ol class="rows">[\s\S]*<div class="row-sub">Alan Turing<\/div>/);
  assert.match(popular, /<svg class="reads-chart spark"[\s\S]*?<\/svg><span class="reads-n" [^>]*>3<\/span>/);
});

test("the homepage shows ten popular papers, then ten more per Show more", async () => {
  const t = await testWorker();
  for (let i = 1; i <= 25; i++) {
    const id = `2025/${String(i).padStart(3, "0")}`;
    t.paper(id, ["Ada Lovelace"]);
    // paper i has 30 - i reads in the last hour counted, so 2025/001 is the most read
    t.d1.run("INSERT INTO paper_hourly_reads (paper_id, hour, people, ai) VALUES (?1, ?2, 0, ?3)", id, hourOf(windowsEnd() - 3600e3), 30 - i);
  }
  clearRankCache();
  const section = (p: string) => p.match(/<section class="eprintCard hm-popular"[\s\S]*?<\/section>/)![0];
  const rowsOf = (s: string) => [...s.matchAll(/<li class="read-row"( hidden)?><div class="row-main"><a class="result-title tex" href="\/(\d{4}\/\d+)"/g)].map((m) => ({ id: m[2], hidden: !!m[1] }));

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
  // the week, its Show more keeping the period
  const week = section(await t.text("/?days=7"));
  assert.match(week, /aria-current="page">Week<\/a>/);
  assert.match(week, /<a class="hm-more" href="\/\?days=7&amp;popular=20#hm-popular"/);
});

test("old rows are pruned by the cron", async () => {
  const t = await testWorker();
  t.d1.run("INSERT INTO read_events (paper_id, reader, at, client) VALUES ('2025/100', 'x', '2020-01-01T10:00:00.000Z', 'person'), ('2025/100', 'y', ?1, 'person')", new Date().toISOString());
  assert.equal(await prunePaperReads(t.env), 1);
});

test("an original manuscript's reads count like a paper's: its page, its JSON, /popular and the homepage", async () => {
  const t = await testWorker();
  const MS = "2026-11-15/3";
  const ada = await t.person();
  t.paper("2025/100", ["Alan Turing"]);
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, '2026-11-15', 3, ?2, '2026-11-15T10:00:00Z')", MS, ada.id);
  for (const v of [1, 2]) {
    t.d1.run(
      "INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?1, ?2, ?3, '[\"Ada Lovelace\"]', 'a', 'pdf', ?4, ?5, 8, '2026-11-15T10:00:00Z')",
      MS, v, `A note, v${v}`, `manuscripts/${v}.pdf`, `sha-${v}`,
    );
    await t.r2.put(`manuscripts/${v}.pdf`, `%PDF-1.${v}`);
  }
  assert.equal(await t.text(`/${MS}.pdf`), "%PDF-1.2", "the latest version");
  assert.equal(await (await t.get(`/${MS}/v1.pdf`, undefined, claude("198.51.100.1"))).text(), "%PDF-1.1");
  assert.equal((await t.get(`/${MS}/v3.pdf`)).status, 404);
  await t.get(`/${MS}.pdf`, undefined, claude("198.51.100.1")); // the same address: once
  await t.get(`/${MS}.pdf`, undefined, claude("198.51.100.2"));
  await t.get(`/${MS}`, undefined, claude("198.51.100.3")); // the abstract page: not a read
  await t.settle();
  t.d1.run("UPDATE read_events SET at = ?1", new Date(Date.now() - 3600e3).toISOString());
  await countReads(t.env);
  t.d1.run("INSERT INTO paper_hourly_reads (paper_id, hour, people, ai) VALUES ('2025/100', ?1, 0, 1)", hourOf(windowsEnd() - 3600e3));
  clearRankCache();
  for (const path of ["/", "/popular"]) {
    const list = await t.text(path);
    assert.deepEqual([...list.matchAll(/<a class="result-title tex" href="\/([\d-]+\/\d+)"/g)].map((m) => m[1]).slice(0, 2), [MS, "2025/100"], path);
    assert.match(list, /A note, v2<\/a>[\s\S]*?Ada Lovelace/);
  }
  assert.match(await t.text(`/${MS}`), /<div class="paper-reads">[\s\S]*?<strong>2<\/strong>/);
  const j = (await (await t.get(`/api/manuscripts/${MS}`)).json()) as { reads: { total: number }; versions: { v: number; pdf_url: string }[] };
  assert.equal(j.reads.total, 2);
  assert.deepEqual(j.versions.map((v) => v.pdf_url), [2, 1].map((v) => `https://opencryptology.test/${MS}/v${v}.pdf`));
  t.d1.run("UPDATE manuscripts SET removed_at = '2026-12-01T00:00:00Z'");
  assert.doesNotMatch(await t.text("/popular"), /A note/);
});
