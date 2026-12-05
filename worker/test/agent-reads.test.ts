// What agents are reading (agentreads.ts): agents' paper fetches are counted once per paper, day
// and address, and listed most read first. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { eprintIdOf, readerOf } from "../src/agentreads";

const chatgpt = (ip: string) => ({ "user-agent": "Mozilla/5.0 AppleWebKit/537.36; compatible; ChatGPT-User/1.0; +https://openai.com/bot", "cf-connecting-ip": ip });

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

test("agents' fetches are counted per address and day, and listed", async () => {
  const t = await testWorker();
  t.paper("2025/100", ["Ada Lovelace"]);
  t.paper("2025/200", ["Alan Turing"]);
  t.paper("2025/300", ["Grace Hopper"]);
  // 2025/200: three addresses (one of them twice, and from two IPv6 addresses in one /64)
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.2", "2001:db8::1", "2001:db8::2"]) await t.get("/2025/200", undefined, chatgpt(ip));
  await t.get("/2025/100", undefined, chatgpt("198.51.100.1"));
  // not counted: a person, a 404, a crawler
  await t.get("/2025/300", undefined, { "user-agent": "Mozilla/5.0", "accept-language": "en", "sec-fetch-site": "none", "cf-connecting-ip": "192.0.2.1" });
  await t.get("/2025/999", undefined, chatgpt("198.51.100.3"));
  await t.get("/2025/300", undefined, { "user-agent": "Googlebot/2.1", "cf-connecting-ip": "192.0.2.2" });
  await t.settle();
  const rows = t.d1.prepare("SELECT paper_id, reader, agent FROM agent_reads ORDER BY paper_id, reader");
  assert.deepEqual(
    (await rows.all<{ paper_id: string; reader: string; agent: string }>()).results.map((r) => `${r.paper_id} ${r.reader} ${r.agent}`),
    ["2025/100 198.51.100.1 chatgpt", "2025/200 198.51.100.1 chatgpt", "2025/200 198.51.100.2 chatgpt", "2025/200 2001:db8:0:0::/64 chatgpt"],
  );

  const p = await t.text("/eprint/agents");
  const listed = [...p.matchAll(/<a class="paperlink" href="\/(\d{4}\/\d+)">[^<]*<\/a> · (\d+ visits?)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(listed, ["2025/200 3 visits", "2025/100 1 visit"]);

  const home = await t.text("/");
  assert.match(home, /href="\/eprint\/agents"[\s\S]*<li class="tex">Paper 2025\/200<\/li><li class="tex">Paper 2025\/100<\/li>/);
});

test("old rows are pruned by the cron", async () => {
  const t = await testWorker();
  t.d1.run("INSERT INTO agent_reads (paper_id, day, reader, agent) VALUES ('2025/100', '2020-01-01', 'x', 'chatgpt'), ('2025/100', ?1, 'y', 'chatgpt')", new Date().toISOString().slice(0, 10));
  const { pruneAgentReads } = await import("../src/agentreads");
  assert.equal(await pruneAgentReads(t.env), 1);
});
