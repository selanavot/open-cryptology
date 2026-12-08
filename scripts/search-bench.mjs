#!/usr/bin/env node
// How fast search is: a fixed set of queries against each search endpoint, timed from here (time
// to first byte) and inside the Worker (server-timing: "app" in all, and for relevance search its
// two round trips, "lists" and "details", and the latter's parts "rows" and "pages"), with p50/p95 per endpoint. Each run is appended to data/search-bench.jsonl (gitignored), so runs compare over time.
//
//   node scripts/search-bench.mjs                         # https://opencryptology.org, 3 rounds
//   node scripts/search-bench.mjs --base http://localhost:8787 --rounds 5
//   node scripts/search-bench.mjs --traffic 7             # real traffic instead: p50/p95 of the
//                                                         # Worker's time per endpoint and region
//
// Requests name themselves (user-agent "open-cryptology-bench"), so traffic counts leave them out.
// --traffic reads the Analytics Engine dataset through scripts/traffic.mjs (Wrangler login).
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  // a flag with no value ("--traffic" last, or followed by another flag) takes the default
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[i + 1] : dflt;
};

// Ordinary queries of each shape: a scheme name, topic words, a long natural-language query, an
// author, a phrase, a prefix, and words common enough to match most papers.
const QUERIES = [
  "PLONK",
  "lattice signature",
  "oblivious transfer extension",
  "threshold ECDSA with identifiable abort",
  "how to prove security of a protocol against adaptive corruptions",
  "author:boneh",
  '"zero knowledge"',
  "lattic*",
  "the security of",
  // pasted titles with authors: most real queries look like this
  "Graphiti Secure Graph Computation Made More Scalable Koti",
  "Multi-signatures in the plain public-key model and a general forking lemma",
];
const FULLTEXT = ['"selective failure"', "threshold", '"random oracle model"', "of the"];

const ENDPOINTS = [
  { name: "api relevance", url: (q) => `/api/search?q=${encodeURIComponent(q)}`, qs: QUERIES },
  { name: "api newest", url: (q) => `/api/search?sort=new&q=${encodeURIComponent(q)}`, qs: QUERIES },
  { name: "page relevance", url: (q) => `/search?q=${encodeURIComponent(q)}`, qs: QUERIES },
  { name: "api fulltext", url: (q) => `/api/fulltext?q=${encodeURIComponent(q)}`, qs: FULLTEXT },
];

const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

async function bench() {
  const base = opt("base", "https://opencryptology.org").replace(/\/$/, "");
  const rounds = Number(opt("rounds", "3"));
  const out = { at: new Date().toISOString(), base, rounds, endpoints: {} };
  for (const ep of ENDPOINTS) {
    const ttfb = [], app = [], lists = [], details = [], rows = [], pages = [];
    let errors = 0;
    const codes = {}; // status (or "fetch") of each failure
    for (let r = 0; r < rounds; r++) {
      for (const q of ep.qs) {
        const t0 = performance.now();
        try {
          // a unique parameter: the API's colo cache would answer repeats without touching D1
          const u = base + ep.url(q) + `&bench=${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
          const res = await fetch(u, { headers: { "user-agent": "open-cryptology-bench/1.0" } });
          const t1 = performance.now();
          await res.arrayBuffer();
          if (!res.ok) (errors++, (codes[res.status] = (codes[res.status] ?? 0) + 1));
          ttfb.push(Math.round(t1 - t0));
          const st = res.headers.get("server-timing") ?? "";
          const dur = (name) => /** @type {RegExpExecArray | null} */ (new RegExp(`${name};dur=(\\d+)`).exec(st));
          for (const [name, xs] of [["app", app], ["lists", lists], ["details", details], ["rows", rows], ["pages", pages]]) {
            const m = dur(name);
            if (m) xs.push(Number(m[1]));
          }
        } catch {
          errors++;
          codes.fetch = (codes.fetch ?? 0) + 1;
        }
      }
    }
    out.endpoints[ep.name] = {
      n: ttfb.length,
      errors: errors ? `${errors} ${JSON.stringify(codes)}` : 0,
      ttfb_p50: quantile(ttfb, 0.5),
      ttfb_p95: quantile(ttfb, 0.95),
      app_p50: quantile(app, 0.5),
      app_p95: quantile(app, 0.95),
      lists_p50: quantile(lists, 0.5),
      details_p50: quantile(details, 0.5),
      details_p95: quantile(details, 0.95),
      rows_p50: quantile(rows, 0.5),
      pages_p50: quantile(pages, 0.5),
    };
  }
  console.table(out.endpoints);
  mkdirSync(join(root, "data"), { recursive: true });
  appendFileSync(join(root, "data", "search-bench.jsonl"), JSON.stringify(out) + "\n");
}

function traffic() {
  const days = Number(opt("traffic", "7"));
  // blob3 = path, blob8 = country, blob18 = query string, double2 = ms (worker/src/reqlog.ts dataPoint)
  const sql = `SELECT blob3 AS path,
      if(position('sort=new' IN blob18) > 0, 'newest', 'relevance') AS mode,
      if(blob8 = 'US' OR blob8 = 'CA', 'N. America', 'elsewhere') AS region,
      SUM(_sample_interval) AS n,
      quantileWeighted(0.5)(double2, _sample_interval) AS p50,
      quantileWeighted(0.95)(double2, _sample_interval) AS p95
    FROM open_cryptology_requests
    WHERE timestamp > NOW() - INTERVAL '${days}' DAY AND blob1 != 'site'
      AND blob3 IN ('/search', '/api/search', '/api/fulltext')
    GROUP BY path, mode, region ORDER BY path, mode, region`;
  execFileSync("node", [join(root, "scripts", "traffic.mjs"), "--sql", sql.replace(/\s+/g, " ")], { stdio: "inherit" });
}

if (args.includes("--traffic")) traffic();
else await bench();
