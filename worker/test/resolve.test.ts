// Citation resolution (resolve.ts, /api/resolve): a free-text reference to the ePrint papers it
// most likely means. Accuracy is measured on real reference lists by pipeline/resolve_bench.mjs;
// these tests pin the behaviours that matter. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker } from "./harness";
import { fold, parseRef } from "../src/resolve";

const PAPERS: [string, string, string[]][] = [
  ["2005/187", "How To Exchange Secrets with Oblivious Transfer", ["Michael O. Rabin"]],
  ["2009/571", "Fully Homomorphic Encryption with Relatively Small Key and Ciphertext Sizes", ["N. P. Smart", "F. Vercauteren"]],
  ["2010/560", "On CCA-Secure Fully Homomorphic Encryption", ["J. Loftus", "A. May", "N. P. Smart", "F. Vercauteren"]],
  ["2011/535", "Multiparty Computation from Somewhat Homomorphic Encryption", ["Ivan Damgård", "Valerio Pastro", "Nigel Smart", "Sarah Zakarias"]],
  ["2012/144", "Somewhat Practical Fully Homomorphic Encryption", ["Junfeng Fan", "Frederik Vercauteren"]],
  ["2016/1194", "Efficient Encryption from Random Quasi-Cyclic Codes", ["Carlos Aguilar", "Olivier Blazy", "Jean-Christophe Deneuville", "Philippe Gaborit", "Gilles Zémor"]],
  ["2017/1230", "Overdrive: Making SPDZ Great Again", ["Marcel Keller", "Valerio Pastro", "Dragos Rotaru"]],
  ["2019/114", "Fast Multiparty Threshold ECDSA with Fast Trustless Setup", ["Rosario Gennaro", "Steven Goldfeder"]],
  ["2020/540", "One Round Threshold ECDSA with Identifiable Abort", ["Rosario Gennaro", "Steven Goldfeder"]],
  ["2023/1614", "New proof systems and an OPRF from CSIDH", ["Cyprien Delpech de Saint Guilhem", "Robi Pedersen"]],
];

async function seeded(): Promise<TestWorker> {
  const t = await testWorker();
  for (const [id, title, authors] of PAPERS) {
    const [y, n] = id.split("/").map(Number);
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, abstract, license_url, license_code, submitted, updated) VALUES (?1, ?2, ?3, ?4, ?5, '', '', 'CC BY', '2026-01-01', '2026-01-01')",
      id, y, n, title, JSON.stringify(authors),
    );
  }
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  return t;
}

interface Out {
  query: string;
  status: "match" | "uncertain" | "no_match";
  match: string | null;
  note: string;
  candidates: { id: string; score: number; title: string; authors: string[]; year: number; scores: { title: number; authors: number; year: number }; url: string; api_url: string }[];
}
const resolve = async (t: TestWorker, ref: string, extra = ""): Promise<Out> => {
  const r = await t.get(`/api/resolve?ref=${encodeURIComponent(ref)}${extra}`);
  assert.equal(r.status, 200);
  return (await r.json()) as Out;
};

test("parseRef reads ePrint ids, years and words", () => {
  for (const s of [
    "J. Loftus et al. On CCA-secure ... Cryptology ePrint Archive, Report 2010/560, 2010.",
    "https://eprint.iacr.org/2010/560.pdf",
    "https://ia.cr/2010/560",
    "IACR Cryptol. ePrint Arch., 2010/0560",
    "2010/560",
  ]) assert.equal(parseRef(s).eprintId, "2010/560", s);
  assert.equal(parseRef("Theorem 2010/560 of something").eprintId, null);
  // arXiv ids and page numbers are not years; a leading label is dropped.
  const r = parseRef("[GGKPV19] B. Ghazi et al. On the power of multiple anonymous messages. arXiv:1908.11358, 2019. pages 1990-2001");
  assert.deepEqual(r.years, [2019]);
  assert.deepEqual(parseRef("M. Kasahara. Public key cryptosystems ... (2011-09)").years, [2011]);
  assert.ok(!r.tokens.includes("ggkpv19"));
  assert.ok(r.words.includes("anonymous") && !r.words.includes("the") && !r.words.includes("arxiv"));
  assert.equal(fold("Damgård Zémor Łukasz Søren Œuvre"), "damgard zemor lukasz soren oeuvre");
});

test("a citation under its published title resolves to the ePrint paper", async () => {
  const t = await seeded();
  const out = await resolve(
    t,
    "[LMSV11] Jake Loftus, Alexander May, Nigel P. Smart, and Frederik Vercauteren. On CCA-secure somewhat homomorphic encryption. In SAC 2011, LNCS 7118, pages 55–72. Springer, 2011.",
  );
  assert.equal(out.status, "match");
  assert.equal(out.match, "2010/560");
  const c = out.candidates[0];
  assert.equal(c.id, "2010/560");
  assert.equal(c.url, "https://opencryptology.test/2010/560");
  assert.equal(c.api_url, "https://opencryptology.test/api/papers/2010/560");
  assert.deepEqual(c.authors, ["J. Loftus", "A. May", "N. P. Smart", "F. Vercauteren"]);
  assert.equal(c.scores.authors, 1);
  assert.equal(out.candidates.length, 3);
  assert.ok(out.candidates[1].score < c.score - 0.2);
});

test("typos, accents and et al. still match", async () => {
  const t = await seeded();
  assert.equal((await resolve(t, "M. Keller, V. Pastro, D. Rotaru. Overdrive: Making SPDZ Grat Again. EUROCRYPT 2018")).match, "2017/1230");
  assert.equal((await resolve(t, "Keller et al. Overdrive: making SPDZ great again, 2018")).match, "2017/1230");
  assert.equal(
    (await resolve(t, "C. Aguilar Melchor, O. Blazy, J.-C. Deneuville, P. Gaborit, G. Zemor. Efficient encryption from random quasi-cyclic codes. IEEE Trans. Inf. Theory 64(5), 2018")).match,
    "2016/1194",
  );
});

test("a paper that is not on ePrint gets no match", async () => {
  const t = await seeded();
  const out = await resolve(t, "A. Author, B. Author. Query-reusable proof systems. In EUROCRYPT 2025.");
  assert.equal(out.status, "no_match");
  assert.equal(out.match, null);
  assert.match(out.note, /not on ePrint/);
  // Same authors, an older paper of theirs that ePrint does not have.
  const early = await resolve(t, "R. Gennaro, S. Goldfeder. Threshold signatures for smart cards. 2003.");
  assert.notEqual(early.status, "match");
});

test("authors and year alone are uncertain, the year deciding the order", async () => {
  const t = await seeded();
  const out = await resolve(t, "Gennaro, Goldfeder 2018");
  assert.equal(out.status, "uncertain");
  assert.equal(out.match, null);
  assert.deepEqual(out.candidates.slice(0, 2).map((c) => c.id), ["2019/114", "2020/540"]);
  assert.ok(out.candidates[0].score > out.candidates[1].score);
  // With the title it is a match.
  assert.equal((await resolve(t, "R. Gennaro, S. Goldfeder. One round threshold ECDSA with identifiable abort. 2020")).match, "2020/540");
});

test("an ePrint id in the citation decides", async () => {
  const t = await seeded();
  const out = await resolve(t, "Something else entirely. Cryptology ePrint Archive, Report 2017/1230");
  assert.equal(out.match, "2017/1230");
  assert.match(out.note, /gives this ePrint id/);
  assert.equal((await resolve(t, "2005/187")).match, "2005/187");
  // An id we do not have falls back to the words.
  assert.equal((await resolve(t, "Gennaro, Goldfeder. Fast multiparty threshold ECDSA with fast trustless setup. ePrint 2019/9999")).match, "2019/114");
});

test("limits, errors and caching", async () => {
  const t = await seeded();
  const missing = await t.get("/api/resolve");
  assert.equal(missing.status, 400);
  assert.ok(((await missing.json()) as { error: string }).error);
  assert.equal((await resolve(t, "homomorphic encryption", "&limit=1")).candidates.length, 1);
  assert.ok((await resolve(t, "homomorphic encryption", "&limit=50")).candidates.length <= 10);
  const none = await resolve(t, "the and of");
  assert.equal(none.status, "no_match");
  assert.deepEqual(none.candidates, []);
  const r = await t.get("/api/resolve?ref=x");
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.match(r.headers.get("cache-control") ?? "", /max-age/);
  assert.equal((await resolve(t, "x".repeat(5000))).query.length, 2000);
});
