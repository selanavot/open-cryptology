import { test } from "node:test";
import assert from "node:assert/strict";
import { citationRanks, refreshCitationRanks } from "../src/citationRanks";
import { clearRankCache, hourOf, windowsEnd } from "../src/reads";
import { testWorker } from "./harness";

const now = Date.parse("2026-12-22T12:00:00Z");
const start = "2026-09-28", end = "2026-12-21";

async function fixture() {
  const t = await testWorker();
  function snapshot(id: string, week: string, total: number, s2 = "same") {
    t.d1.run(
      "INSERT INTO citation_snapshots VALUES (?1, ?2, ?3, ?4, 'doi', ?5)",
      id, week, s2, total, (week === start ? "2026-09-29" : week) + "T00:00:00Z",
    );
  }
  return { ...t, snapshot };
}

function ids(s: string, visible = false) {
  const active = s.split("<template data-rank-href=")[0];
  return [...active.matchAll(/<li class="read-row"( hidden)?><div class="row-main"><a class="result-title tex" href="\/([\d/]+)"/g)]
    .filter((m) => !visible || !m[1]).map((m) => m[2]);
}

test("the homepage defaults to gains between matching snapshots 12 weeks apart", async () => {
  const t = await fixture();
  assert.equal(await refreshCitationRanks(t.env, now), false);
  for (const id of ["2024/001", "2025/002", "2026/003", "2026/004", "2026/005", "2026/006", "2026/007"]) t.paper(id, ["A", "B"]);
  t.snapshot("2024/001", start, 1000);
  t.snapshot("2024/001", end, 1001);
  t.snapshot("2025/002", start, 0);
  t.snapshot("2025/002", "2026-10-05", 2);
  t.snapshot("2025/002", end, 6); // real baseline of zero, missing intermediate weeks
  t.snapshot("2026/003", start, 4);
  t.snapshot("2026/003", end, 10); // tied gain
  t.snapshot("2026/004", start, 0, "old");
  t.snapshot("2026/004", end, 22, "new"); // different match, valid for totals only
  t.snapshot("2026/005", "2026-10-05", 0);
  t.snapshot("2026/005", end, 18); // one week too late for the baseline
  t.snapshot("2026/006", start, 20);
  t.snapshot("2026/006", end, 19); // loss
  t.snapshot("2026/007", start, 0);
  t.snapshot("2026/007", end, 2000);
  t.d1.run("UPDATE papers SET withdrawn = 1 WHERE id = '2026/007'");
  assert.equal(await refreshCitationRanks(t.env, now), true);
  assert.equal(await refreshCitationRanks(t.env, now + 3600e3), false);

  const home = await t.text("/");
  assert.match(home, /aria-current="page">Trending<\/a>.*>Most cited<\/a>.*>Most read<\/a>/);
  assert.match(home, /13 weeks[\s\S]*Sep 29 – Dec 21, 2026[\s\S]*Net citations/);
  assert.deepEqual(ids(home), ["2025/002", "2026/003", "2024/001"]);
  assert.equal(home.match(/>\+6<\/span>/g)?.length, 2);
  assert.match(home, /class="rc-line" d="M[^"]+H[^"]+V[^"]+L/); // step, then bridge to the last observation
  assert.match(home, /href="\/\?days=7#hm-popular">Most read/);

  const all = await t.text("/?rank=cited");
  assert.match(all, /aria-current="page">Most cited/);
  assert.match(all, /Semantic Scholar · Dec 21, 2026/);
  assert.match(all, />1,001<\/span>/);
  assert.deepEqual(ids(all), ["2024/001", "2026/004", "2026/006", "2026/005", "2026/003", "2025/002"]);
  assert.match(all, /Semantic Scholar · 22 citations on [^<]+<\/title><circle cx="48.0"/);
  assert.equal((await citationRanks(t.env, "cited"))!.papers[1].points.length, 1);

  t.d1.run("UPDATE papers SET withdrawn = 1 WHERE id = '2026/006'");
  const year = await t.text("/?rank=year&part=rankings");
  assert.match(year, /aria-current="page">Posted in 2026/);
  assert.doesNotMatch(year, /<html|home-letter/);
  assert.deepEqual(ids(year), ["2026/004", "2026/005", "2026/003"]);

  clearRankCache();
  t.d1.run("INSERT INTO paper_hourly_reads VALUES (?1, ?2, 1, 0)", "2024/001", hourOf(windowsEnd() - 3600e3));
  for (const days of [1, 7]) {
    const reads = await t.text(`/?days=${days}`);
    assert.match(reads, /aria-current="page">Most read/);
    assert.deepEqual(ids(reads), ["2024/001"]);
  }
});

test("the weekly marker refreshes the lists, including same-day retries, and a new year resets the year filter", async () => {
  const t = await fixture();
  t.paper("2026/008", ["A"]);
  t.snapshot("2026/008", end, 5);
  await refreshCitationRanks(t.env, now);
  assert.match(await t.text("/"), /No citation gains/);
  assert.deepEqual(ids(await t.text("/?rank=year")), ["2026/008"]);
  t.snapshot("2026/008", start, 1);
  t.d1.run("INSERT INTO meta VALUES ('citations_last_run', 'new')");
  assert.equal(await refreshCitationRanks(t.env, now), true);
  assert.match(await t.text("/"), />\+4<\/span>/);
  await refreshCitationRanks(t.env, Date.parse("2027-01-01"));
  const year = await t.text("/?rank=year");
  assert.match(year, /Posted in 2027/);
  assert.deepEqual(ids(year), []);
});

test("a failed publish leaves all three lists and the refresh marker intact", async () => {
  const t = await fixture();
  t.paper("2026/009", ["A"]);
  t.snapshot("2026/009", start, 2);
  t.snapshot("2026/009", end, 5);
  await refreshCitationRanks(t.env, now);
  t.d1.run("UPDATE citation_snapshots SET citation_count = 12 WHERE week = ?1", end);
  t.d1.run(`CREATE TRIGGER reject_last BEFORE INSERT ON meta WHEN NEW.key = 'citation_ranks:year'
    BEGIN SELECT RAISE(ABORT, 'publish failed'); END`);
  const tomorrow = now + 86400e3;
  await assert.rejects(refreshCitationRanks(t.env, tomorrow), /publish failed/);
  assert.match(await t.text("/"), />\+3<\/span>/);
  for (const path of ["/?rank=cited", "/?rank=year"]) assert.match(await t.text(path), />5<\/span>/);
  t.d1.run("DROP TRIGGER reject_last");
  assert.equal(await refreshCitationRanks(t.env, tomorrow), true);
  assert.match(await t.text("/"), />\+10<\/span>/);
});

test("citation rankings are bounded, and Show more links preserve the selected ranking without JS", async () => {
  const t = await fixture();
  for (let n = 1; n <= 55; n++) {
    const id = "2026/" + String(n).padStart(3, "0");
    t.paper(id, ["A"]);
    t.snapshot(id, start, 1);
    t.snapshot(id, end, 1 + n);
  }
  await refreshCitationRanks(t.env, now);
  // Every tab and filter can open from the initial HTML. Only include the
  // first ten rows of inactive views, with a regular link for the rest.
  const home = await t.text("/");
  const templates = new Map([...home.matchAll(/<template data-rank-href="([^"]+)">([\s\S]*?)<\/template>/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual([...templates.keys()], ["/?rank=cited#hm-popular", "/?rank=year#hm-popular", "/?days=1#hm-popular", "/?days=7#hm-popular"]);
  for (const rank of ["cited", "year"]) {
    const card = templates.get(`/?rank=${rank}#hm-popular`)!;
    assert.deepEqual(ids(card), ids(home, true));
    assert.ok(card.includes(`href="/?rank=${rank}&amp;popular=20#hm-popular"`));
  }
  assert.match(templates.get("/?days=1#hm-popular")!, /aria-current="page">Day/);
  assert.match(templates.get("/?days=7#hm-popular")!, /aria-current="page">Week/);
  const direct = await t.text("/?days=7");
  assert.match(direct, /<template data-rank-href="\/#hm-popular">/);
  assert.doesNotMatch(direct, /<template data-rank-href="\/\?days=7#hm-popular">/);
  for (const prefix of ["", "rank=cited&", "rank=year&"]) {
    const list = await t.text("/?" + prefix + "part=rankings");
    assert.doesNotMatch(list, /data-rank-href/);
    assert.equal(ids(list).length, 50);
    assert.equal(ids(list, true).length, 10);
    assert.ok(list.includes(`href="/?${prefix.replaceAll("&", "&amp;")}popular=20#hm-popular"`));
    assert.equal(ids(await t.text("/?" + prefix + "popular=20"), true).length, 20);
    const full = await t.text("/?" + prefix + "popular=50");
    assert.doesNotMatch(full.split("<template data-rank-href=")[0], /class="hm-more"/);
  }
});
