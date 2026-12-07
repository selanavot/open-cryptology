#!/usr/bin/env node
// Benchmark for citation resolution (worker/src/resolve.ts, served at /api/resolve).
//
// Runs the resolver exactly as the Worker does (the same FTS5 candidate query, the same scoring
// code) over labelled citations, against a SQLite file holding `papers` and `papers_fts` as in
// db/schema.sql (the local D1 file, or a copy made with pipeline/resolve_bench_data.py).
//
// Labelled sets come from pipeline/resolve_bench_data.py: references extracted from PDFs we
// already hold, labelled by the ePrint id they cite (id removed before resolving), variants of
// them (no year, typos, title only, authors only), and references dated before 1995 (expected:
// no match). Hand labels can be added as more sets of {ref, gold}.
//
// Usage (Node >= 23):
//   node pipeline/resolve_bench.mjs --db data/resolvecheck/papers.sqlite --sets data/resolvecheck/sets.json
//        [--only dev] [--show 10]
// For each set: correct matches, wrong matches, "uncertain", "no_match", and how often the right
// paper is among the first 3 candidates. Wrong matches are the number to keep near zero.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { decide, ftsQuery, parseRef, POOL } from "../worker/src/resolve.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const db = new DatabaseSync(arg("db", "data/resolvecheck/papers.sqlite"), { readOnly: true });
const sets = JSON.parse(readFileSync(arg("sets", "data/resolvecheck/sets.json"), "utf8"));
const only = arg("only", "");
const show = Number(arg("show", "0"));
const misses = Number(arg("misses", "0")); // also print this many positives that were not matched

// The Worker's query (pages.ts apiResolve), minus D1.
const candidatesStmt = db.prepare(
  `SELECT p.id, p.year, p.title, p.authors FROM papers_fts JOIN papers p ON p.rowid = papers_fts.rowid
    WHERE papers_fts MATCH ? ORDER BY bm25(papers_fts, 0.0, 10.0, 5.0, 0.0) LIMIT ${POOL}`,
);
const byId = db.prepare("SELECT id, year, title, authors FROM papers WHERE id = ?");
const parse = (row) => ({ id: row.id, year: row.year, title: row.title ?? "", authors: JSON.parse(row.authors || "[]") });

export function resolve(text, limit = 3) {
  const r = parseRef(text);
  const fts = ftsQuery(r);
  const rows = fts ? candidatesStmt.all(fts) : [];
  if (r.eprintId) {
    const row = byId.get(r.eprintId);
    if (row) rows.push(row);
  }
  return decide(r, rows.map(parse), limit);
}

const pct = (x, n) => (n ? `${((100 * x) / n).toFixed(1)}%` : "-");
const t0 = Date.now();
for (const [name, cases] of Object.entries(sets)) {
  if (only && !name.startsWith(only)) continue;
  let ok = 0, wrong = 0, unsure = 0, none = 0, top3 = 0;
  const bad = [];
  const missed = [];
  for (const c of cases) {
    const res = resolve(c.ref);
    const ids = res.candidates.map((x) => x.id);
    if (c.gold && ids.includes(c.gold)) top3++;
    if (res.status === "match") {
      if (res.match === c.gold) ok++;
      else {
        wrong++;
        bad.push({ ref: c.ref.slice(0, 160), gold: c.gold, got: res.match, score: res.candidates[0].score, title: res.candidates[0].title.slice(0, 70) });
      }
    } else {
      if (res.status === "uncertain") unsure++;
      else none++;
      if (c.gold) missed.push({ status: res.status, ref: c.ref.slice(0, 150), gold: c.gold, top: res.candidates.slice(0, 2).map((x) => `${x.id} ${x.score} t${x.title_score} a${x.author_score} y${x.year_score}`) });
    }
  }
  const n = cases.length;
  const positives = cases.filter((c) => c.gold).length;
  if (positives === 0) {
    console.log(`${name.padEnd(48)} n=${String(n).padStart(4)}  wrong match ${String(wrong).padStart(3)} (${pct(wrong, n)})  uncertain ${unsure}  no_match ${none}`);
  } else {
    console.log(
      `${name.padEnd(48)} n=${String(n).padStart(4)}  correct ${pct(ok, positives).padStart(6)}  wrong ${String(wrong).padStart(3)}  uncertain ${String(unsure).padStart(3)}  no_match ${String(none).padStart(3)}  in top 3 ${pct(top3, positives)}`,
    );
  }
  for (const b of bad.slice(0, show)) console.log("   wrong:", JSON.stringify(b));
  for (const m of missed.slice(0, misses)) console.log("   missed:", JSON.stringify(m));
}
console.log(`${((Date.now() - t0) / 1000).toFixed(1)} s`);
