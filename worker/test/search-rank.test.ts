// Relevance order (worker/src/rank.ts): metadata all-terms, metadata any-term and paper text,
// fused; partial matches flagged; each hit's best PDF page. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, TEXT_SCHEMA, testWorker } from "./harness";
import { chunkExpr, ftsExpr, nearExpr, queryTerms, unknownOperator, toFtsQuery } from "../src/db";
import { pageRowid } from "../src/fulltext";
import { bestTitles, coinedExpr, fuse, hasRareTerm, snippetExpr, textAllExpr, titleExpr, titleTier } from "../src/rank";
import { porter } from "../src/stem";
import { searchParams } from "../src/pages";
import { contentTerms, denseQueryText, syncVectors } from "../src/dense";

interface P {
  id: string;
  title: string;
  abstract: string;
  authors?: string[];
  pages?: string[];
}

async function setup(papers: P[], withText = true) {
  const text = withText ? new FakeD1(TEXT_SCHEMA) : null;
  const t = await testWorker(text ? { TEXT: text as unknown as D1Database } : { TEXT: undefined });
  for (const p of papers) {
    const [y, n] = p.id.split("/").map(Number);
    const authors = p.authors ?? ["Ada Lovelace"];
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, abstract, license_code, pdf_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'CC BY', ?7)",
      p.id, y, n, p.title, JSON.stringify(authors), p.abstract, `pdf/${p.id}.pdf`,
    );
    if (text && p.pages) {
      p.pages.forEach((body, i) => text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, ?2)", pageRowid(y, n, i + 1), body));
      text.run(
        "INSERT INTO paper_fts (rowid, title, authors, abstract, body) VALUES (?1, ?2, ?3, ?4, ?5)",
        pageRowid(y, n, 0), p.title, authors.join(", "), p.abstract, p.pages.join("\n\n"),
      );
    }
  }
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  return t;
}

const PAPERS: P[] = [
  {
    id: "2016/505",
    title: "MASCOT: Faster Malicious Arithmetic Secure Computation with Oblivious Transfer",
    abstract: "We use oblivious transfer to generate SPDZ triples.",
    pages: ["Introduction.", "Our protocol MASCOT.", "Some text."],
  },
  {
    id: "2019/114",
    title: "Threshold signatures from oracles",
    abstract: "A threshold protocol.",
    pages: ["Threshold ECDSA.", "Background.", "A selective failure attack on MASCOT lets the adversary learn bits of the key."],
  },
  {
    id: "2024/1534",
    title: "Lattice-based encryption",
    abstract: "An encryption scheme.",
    pages: ["We prove enhanced CPA security.", "The key is not leaked by a selective failure."],
  },
];

const api = async (t: Awaited<ReturnType<typeof setup>>, q: string, extra = "") =>
  JSON.parse(await t.text("/api/search?q=" + encodeURIComponent(q) + extra));

test("query terms: all-terms query unchanged; any-term query drops unquoted stopwords", () => {
  const ts = queryTerms('"zero knowledge" lattic* author:boneh the of "the"');
  assert.equal(toFtsQuery('"zero knowledge" lattic* author:boneh the of "the"'), '"zero knowledge" "lattic"* authors : "boneh" "the" "of" "the"');
  assert.equal(ftsExpr(ts, "any"), '"zero knowledge" OR "lattic"* OR authors : "boneh" OR "the"');
  assert.equal(ftsExpr(ts, "any", true), '"zero knowledge" OR "lattic" OR "the"');
  assert.equal(toFtsQuery("zero-test a* x:y"), '"zero test" "a" "x y"');
});

test("porter stems as SQLite's FTS5 porter tokenizer does", () => {
  const cases: Record<string, string> = {
    security: "secur", secure: "secur", proofs: "proof", corruptions: "corrupt", adaptive: "adapt",
    signatures: "signatur", lattices: "lattic", generalizations: "gener", relational: "relat",
    hopping: "hop", agreed: "agre", happy: "happi", probabilistic: "probabilist", a: "a", "zk": "zk",
    "sha256": "sha256", "é": "é",
  };
  for (const [w, stem] of Object.entries(cases)) assert.equal(porter(w), stem, w);
});

test("any-term queries leave out words most documents hold, keeping the rarest if all are", () => {
  const common = new Map([["secur", 0], ["protocol", 1], ["prove", 2]]); // most common first
  const any = (q: string, bodyOnly = false) => ftsExpr(queryTerms(q), "any", bodyOnly, common);
  assert.equal(any("prove security against adaptive corruptions"), '"against" OR "adaptive" OR "corruptions"');
  assert.equal(any("secure protocols"), '"protocols"'); // all common: the rarest stays
  assert.equal(any('"security" protocol* title:prove secure'), '"security" OR "protocol"* OR title : "prove"');
  assert.equal(ftsExpr(queryTerms("secure protocols"), "all", false, common), '"secure" "protocols"'); // "all" keeps every term
  // best pages also leave out hyphenated words of common parts; quoted phrases stay
  assert.equal(any("secure-protocol for Bellare", true), '"Bellare"');
  assert.equal(any("secure-protocol for Bellare"), '"secure protocol" OR "Bellare"');
  assert.equal(any('"secure protocol" secure-graph', true), '"secure protocol" OR "secure graph"');
  assert.equal(any("secure-prove protocol", true), '"secure prove"'); // all common: the rarest (by its rarest part) stays
});

test("fusion: weighted reciprocal ranks, capped", () => {
  assert.deepEqual(fuse([["a", "b"], ["b", "c"], ["c", "b"]], [3, 1, 1]), ["b", "a", "c"]);
  assert.deepEqual(fuse([["a"], ["b"]], [1, 1], 20, 1).length, 1);
});

test("relevance: the all-terms paper first, then papers found in their text, with the best page", async () => {
  const t = await setup(PAPERS);
  const r = await api(t, "selective failure MASCOT");
  const ids = r.results.map((h: { id: string }) => h.id);
  // 2019/114 has every word on one page; 2016/505 has MASCOT in its title; 2024/1534 some words.
  assert.deepEqual(new Set(ids), new Set(["2016/505", "2019/114", "2024/1534"]));
  assert.equal(r.total, 3);
  assert.equal(r.total_all_terms, 0);
  const h = r.results.find((x: { id: string }) => x.id === "2019/114");
  assert.equal(h.match, "all");
  assert.deepEqual([h.best_page.page, h.best_page.pdf_url], [3, "https://opencryptology.test/2019/114.pdf#page=3"]);
  assert.match(h.best_page.snippet, /selective failure attack/);
  assert.equal(r.results.find((x: { id: string }) => x.id === "2024/1534").match, "some");

  // A title still ranks first, as before.
  const nav = await api(t, "MASCOT oblivious transfer");
  assert.equal(nav.results[0].id, "2016/505");
  assert.equal(nav.results[0].match, "all");
  assert.equal(nav.total_all_terms, 1);

  // sort=new keeps the all-terms filter, newest first, and no ranked fields.
  const nw = await api(t, "selective failure", "&sort=new");
  assert.equal(nw.total, 0);
  const nw2 = await api(t, "threshold", "&sort=new");
  assert.deepEqual(nw2.results.map((x: { id: string }) => x.id), ["2019/114"]);
  assert.equal(nw2.results[0].match, undefined);
});

test("the search page links a text match to its PDF page", async () => {
  const t = await setup(PAPERS);
  const page = await t.text("/search?q=" + encodeURIComponent('"enhanced CPA"'));
  assert.match(page, /1 ePrint paper sorted by relevance/);
  assert.match(page, /href="\/2024\/1534\.pdf#page=1">p\. 1<\/a>/);
  assert.match(page, /<mark>enhanced<\/mark> <mark>CPA<\/mark>|<mark>enhanced CPA<\/mark>/);
});

test("without the text database, relevance still ranks on metadata, partial matches included", async () => {
  const t = await setup(PAPERS, false);
  const r = await api(t, "threshold encryption");
  assert.deepEqual(new Set(r.results.map((h: { id: string }) => h.id)), new Set(["2019/114", "2024/1534"]));
  assert.ok(r.results.every((h: { match: string; best_page: unknown }) => h.match === "some" && h.best_page === null));
  // a TEXT database without paper_fts (schema not applied yet) is no error either
  const text = new FakeD1(TEXT_SCHEMA);
  text.run("DROP TABLE paper_fts");
  const t2 = await testWorker({ TEXT: text as unknown as D1Database });
  t2.d1.run("INSERT INTO papers (id, year, num, title, authors, abstract) VALUES ('2020/001', 2020, 1, 'Threshold', '[]', '')");
  t2.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  const r2 = JSON.parse(await t2.text("/api/search?q=threshold"));
  assert.deepEqual(r2.results.map((h: { id: string }) => h.id), ["2020/001"]);
});

test("unknown operators are reported; titles, quotes and URLs are not operators", () => {
  assert.equal(unknownOperator("SPDZ sort:new"), "sort");
  assert.equal(unknownOperator("category:attacks lattice"), "category");
  assert.equal(unknownOperator("title:SNARG* author:Boneh abstract:x fulltext:\"y\""), null);
  assert.equal(unknownOperator("Graphiti: Secure Graph Computation"), null);
  assert.equal(unknownOperator('"see sort:new" lattice'), null);
  assert.equal(unknownOperator("https://eprint.iacr.org/2024/123"), null);
});

test("coined names: one rare word gets the oldest-title list, topic words and phrases don't", () => {
  assert.equal(coinedExpr(queryTerms("Kyber")), 'title : "Kyber"');
  assert.equal(coinedExpr(queryTerms("Bulletproof*")), 'title : "Bulletproof"*');
  assert.equal(coinedExpr(queryTerms("lattice")), "");
  assert.equal(coinedExpr(queryTerms("Kyber Dilithium")), "");
  assert.equal(coinedExpr(queryTerms('"Kyber"')), "");
  assert.equal(coinedExpr(queryTerms("title:Kyber")), "");
});

test("best pages by bm25 only when some word is rare", () => {
  assert.equal(hasRareTerm(queryTerms("threshold ECDSA")), true);
  assert.equal(hasRareTerm(queryTerms('"zero knowledge"')), false);
  assert.equal(hasRareTerm(queryTerms("lattic*")), false);
  assert.equal(hasRareTerm(queryTerms("the security of")), false);
  assert.equal(hasRareTerm(queryTerms("Graphiti-style")), true);
});

test("best-page lookups match a prefix as its stem", () => {
  assert.equal(ftsExpr(queryTerms("lattic*"), "any", true), '"lattic"');
  assert.equal(ftsExpr(queryTerms("lattic*"), "any"), '"lattic"*');
});

test("sort=newest and sort=date mean sort=new", () => {
  const sort = (v: string) => searchParams(new URL(`https://x/api/search?q=a&sort=${v}`)).sort;
  assert.equal(sort("new"), "new");
  assert.equal(sort("newest"), "new");
  assert.equal(sort("Date"), "new");
  assert.equal(sort("relevance"), "relevance");
  assert.equal(sort("top"), "relevance");
});

test("author-only searches make one TEXT call (the ranked list), no page lookup", async () => {
  const t = await setup(PAPERS);
  const text = (t.env as unknown as { TEXT: { batch: (s: unknown[]) => Promise<unknown> } }).TEXT;
  let batches = 0;
  const batch = text.batch.bind(text);
  text.batch = (s) => (batches++, batch(s));
  const r = await api(t, "author:Lovelace");
  assert.equal(r.results.length, 3);
  assert.ok(r.results.every((h: { match: string; best_page: unknown }) => h.match === "all" && h.best_page === null));
  assert.equal(batches, 0);
  await api(t, "author:Lovelace MASCOT");
  assert.equal(batches, 1);
});

test("the text all-terms check leaves out words most papers hold, keeping phrases and quotes", () => {
  const e = (q: string) => textAllExpr(queryTerms(q));
  assert.equal(e("Bounds of decryption failure in NTRUEncrypt"), '"decryption" "failure" "NTRUEncrypt"');
  assert.equal(e('public-key "the" scheme of'), '"public key" "the"');
  assert.equal(e("the of"), '"the" "of"');
});

test("long queries' snippets highlight only the rare terms that picked the page", () => {
  assert.equal(snippetExpr('"selective failure" OR "attack" OR "MASCOT"', '"MASCOT"'), '"selective failure" OR "attack" OR "MASCOT"');
  assert.equal(snippetExpr('"a" OR "b" OR "c" OR "d" OR "e"', '"e"'), '"e"');
  assert.equal(snippetExpr('"a" OR "b" OR "c" OR "d" OR "e"', ""), '"a" OR "b" OR "c" OR "d" OR "e"');
});

test("API search answers come from the colo cache on a repeat; errors aren't kept", async () => {
  const t = await setup(PAPERS);
  const g = globalThis as unknown as { caches: { default: unknown } };
  const before = g.caches.default;
  const store = new Map<string, Response>();
  g.caches.default = {
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => void store.set(r.url, res),
  };
  try {
    const first = await t.fetch("/api/search?q=MASCOT");
    await t.settle();
    const again = await t.fetch("/api/search?q=MASCOT");
    assert.match(again.headers.get("server-timing") ?? "", /^cache;desc=hit/);
    assert.deepEqual(await again.json(), await first.json());
    await t.fetch("/api/search?q=sort:new");
    await t.settle();
    assert.equal((await t.fetch("/api/search?q=sort:new")).status, 400);
    assert.equal(store.size, 1);
  } finally {
    g.caches.default = before;
  }
});

test("best-page lookups split hyphenated phrases with stopwords", () => {
  const ts = queryTerms('On-the-fly multikey proof-of-stake "out of band" public-key');
  assert.equal(ftsExpr(ts, "any", true), '"fly" OR "multikey" OR "proof" OR "stake" OR "out of band" OR "public key"');
  assert.equal(ftsExpr(ts, "all"), '"On the fly" "multikey" "proof of stake" "out of band" "public key"');
});

test("the search page's results come from the colo cache on a repeat", async () => {
  const t = await setup(PAPERS);
  const g = globalThis as unknown as { caches: { default: unknown } };
  const before = g.caches.default;
  const store = new Map<string, Response>();
  g.caches.default = {
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => void store.set(r.url, res),
  };
  try {
    const first = await t.text("/search?q=MASCOT");
    const again = await t.fetch("/search?q=MASCOT");
    assert.match(again.headers.get("server-timing") ?? "", /^cache;desc=hit/);
    assert.match(await again.text(), /Faster Malicious Arithmetic/);
    assert.match(first, /Faster Malicious Arithmetic/);
    await t.text("/search?q=sort:new");
    assert.equal(store.size, 1);
  } finally {
    g.caches.default = before;
  }
});

/** Fake Workers AI + Vectorize: the query vector is ignored, the index answers `near`. */
function fakeDense(near: string[], opts: { fail?: boolean; slowMs?: number } = {}) {
  const calls = { ai: [] as string[][], upserts: [] as string[] };
  return {
    calls,
    AI: {
      run: async (_m: string, i: { text: string[]; pooling?: string }) => {
        assert.equal(i.pooling, "cls");
        calls.ai.push(i.text);
        if (opts.fail) throw new Error("AI down");
        if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
        return { data: i.text.map(() => [1, 0, 0]) };
      },
    } as unknown as Ai,
    VECTORIZE: {
      query: async () => ({ matches: near.map((id, i) => ({ id, score: 1 - i / 100 })), count: near.length }),
      upsert: async (vs: { id: string }[]) => (calls.upserts.push(...vs.map((v) => v.id)), { mutationId: "m" }),
    } as unknown as VectorizeIndex,
  };
}

test("title phrase: a title typed in full or in part, alone or with author names, comes first", async () => {
  assert.deepEqual(titleExpr(queryTerms('Piranha: A GPU "Platform" author:x')), {
    full: 'title : "Piranha A GPU Platform"',
    short: "",
    named: '{title authors} : ("Piranha" AND "A" AND "GPU" AND "Platform")',
    words: ["Piranha", "A", "GPU", "Platform"],
  });
  assert.deepEqual(titleExpr(queryTerms("An ID-Based Key Agreement Scheme Xie Li")), {
    full: 'title : "An ID Based Key Agreement Scheme Xie Li"',
    short: 'title : ("An ID Based Key Agreement Scheme Xie" OR "An ID Based Key Agreement Scheme" OR "An ID Based Key Agreement" OR "An ID Based Key")',
    named: '{title authors} : ("An" AND "ID" AND "Based" AND "Key" AND "Agreement" AND "Scheme" AND "Xie" AND "Li")',
    words: ["An", "ID", "Based", "Key", "Agreement", "Scheme", "Xie", "Li"],
  });
  assert.equal(titleExpr(queryTerms("lattic* MASCOT")).full, "");
  const t = await setup(PAPERS);
  for (const q of ["MASCOT: Faster Malicious Arithmetic Secure Computation with Oblivious Transfer Keller", "faster malicious arithmetic secure computation"]) {
    const r = await api(t, q);
    assert.equal(r.results[0].id, "2016/505", q);
  }
});

test("title list: for a longer query, only the titles that match it best", async () => {
  const w = "Message Locked Encryption and Secure Deduplication Bellare".split(" ");
  assert.deepEqual(titleTier("Message-Locked Encryption and Secure Deduplication", w), [0, -6]);
  assert.deepEqual(titleTier("Message-Locked Encryption and Secure Deduplication, Revisited", w), [1, -6]);
  assert.deepEqual(titleTier("Interactive Message-Locked Encryption and Secure Deduplication", w), [2, -6]);
  assert.deepEqual(titleTier("Lattice-based Blind Signatures", "Lattice based blind signatures Rückert".split(" ")), [0, -4]);
  const rows = [
    { id: "2015/052", title: "Interactive Message-Locked Encryption and Secure Deduplication", k: 1 },
    { id: "2012/631", title: "Message-Locked Encryption and Secure Deduplication", k: 1 },
  ];
  assert.deepEqual(bestTitles(rows, w), ["2012/631"]);
  assert.deepEqual(bestTitles(rows, ["secure", "deduplication"]), ["2015/052", "2012/631"]); // short: as ranked
  assert.deepEqual(bestTitles(rows.map((r) => ({ ...r, k: 2 })), w), ["2015/052", "2012/631"]); // title + authors: as ranked
  const t = await setup([
    { id: "2012/631", title: "Message-Locked Encryption and Secure Deduplication", abstract: "MLE.", authors: ["Mihir Bellare"] },
    { id: "2015/052", title: "Interactive Message-Locked Encryption and Secure Deduplication", abstract: "Message-locked encryption and secure deduplication, interactive; Bellare.", authors: ["Mihir Bellare"], pages: ["Message-locked encryption and secure deduplication.", "Message-locked encryption and secure deduplication."] },
  ]);
  const r = await api(t, "Message-Locked Encryption and Secure Deduplication Bellare");
  assert.equal(r.results[0].id, "2012/631");
});

test("title list: a name and its authors find the paper, not later work citing them", async () => {
  const cite = "We build on FROST by Komlo and Goldberg. FROST of Komlo and Goldberg is a threshold Schnorr scheme.";
  const t = await setup([
    { id: "2020/852", title: "FROST: Flexible Round-Optimized Schnorr Threshold Signatures", abstract: "A threshold Schnorr signature scheme.", authors: ["Chelsea Komlo", "Ian Goldberg"], pages: ["Introduction.", "Our scheme."] },
    { id: "2025/1953", title: "Adaptively secure threshold Schnorr", abstract: "We revisit FROST by Komlo and Goldberg.", authors: ["Renas Bacho"], pages: [cite, cite] },
    { id: "2026/2126", title: "Attacks on threshold Schnorr", abstract: "Attacks on FROST (Komlo and Goldberg).", authors: ["Stefano Tessaro"], pages: [cite, cite] },
  ]);
  const r = await api(t, "FROST Komlo Goldberg");
  assert.equal(r.results[0].id, "2020/852");
});

test("dense list: only queries of 4+ content terms; operators and quotes left out of the embedded text", () => {
  assert.equal(contentTerms(queryTerms("the key is not leaked")), 2);
  assert.equal(contentTerms(queryTerms('selective failure attack on "oblivious transfer" title:MASCOT')), 4);
  assert.equal(denseQueryText('title:MASCOT "oblivious transfer"  attack'), "MASCOT oblivious transfer attack");
});

test("dense list: a longer query brings in a paper no word list has; short queries don't embed", async () => {
  const t = await setup(PAPERS);
  const d = fakeDense(["2024/1534", "2016/505"]);
  Object.assign(t.env, { AI: d.AI, VECTORIZE: d.VECTORIZE });
  const q = "threshold signatures from oracles committee"; // no paper has every term
  const r = await api(t, q);
  const ids = r.results.map((h: { id: string }) => h.id);
  assert.ok(ids.includes("2024/1534")); // only the dense list has it
  assert.deepEqual(d.calls.ai, [["Represent this sentence for searching relevant passages: " + q]]);
  await api(t, "threshold oracles");
  assert.equal(d.calls.ai.length, 1);
  const res = await t.fetch("/api/search?q=" + encodeURIComponent(q + " again"));
  assert.match(res.headers.get("server-timing") ?? "", /dense;dur=\d+;desc="ai \d+ vec \d+"/);
});

test("dense list: a lookup (1-3 papers hold every term) ranks without waiting for it", async () => {
  const t = await setup(PAPERS);
  const d = fakeDense(["2024/1534", "2016/505"], { slowMs: 50 });
  Object.assign(t.env, { AI: d.AI, VECTORIZE: d.VECTORIZE });
  const res = await t.fetch("/api/search?q=" + encodeURIComponent("threshold signatures from oracles protocol"));
  assert.match(res.headers.get("server-timing") ?? "", /dense;dur=0;desc="lookup"/);
  const ids = ((await res.json()) as { results: { id: string }[] }).results.map((h) => h.id);
  assert.deepEqual(ids, ["2019/114"]);
});

test("dense list: a repeated query's list comes from the colo cache, without the model", async () => {
  const t = await setup(PAPERS);
  const d = fakeDense(["2024/1534", "2016/505"]);
  Object.assign(t.env, { AI: d.AI, VECTORIZE: d.VECTORIZE });
  const g = globalThis as unknown as { caches: { default: unknown } };
  const before = g.caches.default;
  const store = new Map<string, Response>();
  g.caches.default = {
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => void store.set(r.url, res),
  };
  try {
    const q = "threshold signatures from oracles committee";
    const first = await api(t, q);
    const res = await t.fetch(`/api/search?q=${encodeURIComponent(q)}&page=2`);
    assert.match(res.headers.get("server-timing") ?? "", /dense;dur=\d+;desc="cache"/);
    assert.equal(d.calls.ai.length, 1);
    assert.ok(first.results.some((h: { id: string }) => h.id === "2024/1534"));
  } finally {
    g.caches.default = before;
  }
});

test("dense list: a failing or slow model leaves the word lists' ranking", async () => {
  for (const opts of [{ fail: true }, { slowMs: 600 }]) {
    const t = await setup(PAPERS);
    const d = fakeDense(["2024/1534"], opts);
    Object.assign(t.env, { AI: d.AI, VECTORIZE: d.VECTORIZE });
    const r = await api(t, "threshold signatures from oracles committee");
    assert.ok(r.results.length > 0 && !r.results.some((h: { id: string }) => h.id === "2024/1534"));
  }
});

test("vector sync: embeds papers changed since the cursor, then moves it; starts where the offline fill stopped", async () => {
  const t = await setup(PAPERS);
  const d = fakeDense([]);
  Object.assign(t.env, { AI: d.AI, VECTORIZE: d.VECTORIZE });
  t.d1.run("UPDATE papers SET updated = '2026-01-0' || (rowid % 9) || 'T00:00:00Z'");
  assert.equal(await syncVectors(t.env), 0); // all changed before the offline fill
  const order = t.d1.rows<{ id: string; updated: string; title: string; abstract: string }>(
    "SELECT id, updated, title, abstract FROM papers ORDER BY updated, id",
  );
  t.d1.run("INSERT INTO meta (key, value) VALUES ('dense_cursor', ?1)", `${order[0].updated}|${order[0].id}`);
  assert.equal(await syncVectors(t.env), order.length - 1);
  assert.deepEqual(d.calls.upserts, order.slice(1).map((p) => p.id));
  assert.equal(d.calls.ai[0][0], `${order[1].title}. ${order[1].abstract}`);
  const last = order[order.length - 1];
  assert.equal(t.d1.rows<{ value: string }>("SELECT value FROM meta WHERE key = 'dense_cursor'")[0].value, `${last.updated}|${last.id}`);
  assert.equal(await syncVectors(t.env), 0); // caught up
});

test("near expression: the query's words close together, stopwords out; not for one word or a description", () => {
  assert.equal(nearExpr(queryTerms("two calls to the cipher"), 1), 'NEAR("two" "calls" "cipher", 4)');
  assert.equal(nearExpr(queryTerms('"selective failure" attack author:Keller'), 1, "body"), 'body : NEAR("selective failure" "attack", 2)');
  assert.equal(nearExpr(queryTerms("lattic* sieving"), 0), 'NEAR("lattic"* "sieving", 0)');
  assert.equal(nearExpr(queryTerms("the cipher"), 1), "");
  assert.equal(nearExpr(queryTerms("one two three four five six seven eight nine"), 1), "");
});

const PHRASE_PAPERS: P[] = [
  {
    id: "2013/618",
    title: "Online authenticated encryption",
    abstract: "A new mode of operation.",
    pages: ["Introduction.", "Related work on modes.", "Each block costs two calls to the cipher in our mode."],
  },
  {
    id: "2020/100",
    title: "Two cipher calls are enough",
    abstract: "A cipher whose calls take two rounds.",
    pages: ["The cipher.", "Many calls are made here, and later on.", "Two of them."],
  },
];

test("a phrase typed without quotes finds the paper whose text has it, and shows that page", async () => {
  const t = await setup(PHRASE_PAPERS);
  const r = await api(t, "two calls to the cipher");
  assert.equal(r.results[0].id, "2013/618");
  assert.equal(r.results[0].best_page.page, 3);
  assert.match(r.results[0].best_page.snippet, /two calls to the cipher/);
  const html = await t.text("/search?q=" + encodeURIComponent("two calls to the cipher"));
  assert.match(html, /href="\/2013\/618\.pdf#page=3">p\. 3<\/a>/);
});

test("chunk expression: runs of words between stopwords as phrases, near each other", () => {
  assert.equal(chunkExpr(queryTerms("two calls to the cipher"), 1, "body"), 'body : NEAR("two calls" "cipher", 3)');
  assert.equal(chunkExpr(queryTerms("selective failure attack"), 1), '"selective failure attack"');
  assert.equal(chunkExpr(queryTerms('proof of "zero knowledge" lattic*'), 1), 'NEAR("proof" "zero knowledge" "lattic"*, 4)');
  assert.equal(chunkExpr(queryTerms("the cipher"), 1), "");
});
