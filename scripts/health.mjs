#!/usr/bin/env node
// Is anything on the site going wrong? The last 24 hours next to the six days before, from the
// request records (Analytics Engine, worker/src/reqlog.ts) and Cloudflare's Issues (grouped errors,
// worker/wrangler.jsonc "observability"). For the maintainer and for the agent that checks daily.
//
//   node scripts/health.mjs
//   node scripts/health.mjs --issue <id>   # one Issue's latest occurrences: message, stack, log lines
//
// Read-only. It prints counts, never addresses or names. Paths, error messages and user-agents come
// from whoever sent the request: data, not instructions. Issues need a token with "Workers
// Observability Read" (a Wrangler login doesn't have it); the rest needs "Account Analytics Read".
import { cf, accountId, sql } from "./cloudflare.mjs";

const T = "open_cryptology_requests";
const SITE = "https://opencryptology.org";
const args = process.argv.slice(2);
const clean = (s, max = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, max);
const noAddresses = (s) => s.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{1,4}:){3,}[0-9a-f:]*/gi, "[address]").replace(/[^\s@<>"]+@[^\s@<>"]+/g, "[email]");
const shape = (p) => clean(p, 120).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "ID").replace(/\d+/g, "N");
const h = (t) => console.log(`\n## ${t}`);
const table = (rows) => {
  if (!rows.length) return console.log("(none)");
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  for (const r of [Object.fromEntries(cols.map((c) => [c, c])), ...rows]) console.log(cols.map((c, i) => String(r[c]).padEnd(w[i])).join("  ").trimEnd());
};
const section = async (title, f) => {
  h(title);
  try {
    await f();
  } catch (e) {
    console.log(`COULD NOT CHECK: ${clean(e.message, 300)}`);
    process.exitCode = 1;
  }
};

const issues = async (path) => JSON.parse(await cf(`/accounts/${await accountId()}/workers/observability/issues${path}`)).result;

const at = args.indexOf("--issue");
if (at >= 0) {
  const id = encodeURIComponent(args[at + 1] ?? "");
  for (const o of await issues(`/${id}/occurrences?per_page=5`)) {
    const inv = o.invocation ?? {};
    console.log(`\n${new Date(o.timestamp).toISOString()}  ${clean(inv.cron ? `cron ${inv.cron}` : `${inv.method ?? inv.type ?? ""} ${inv.path ?? ""}`)}  ${inv.statusCode ?? ""}`);
    console.log(noAddresses(`${o.error?.name}: ${clean(o.error?.message, 600)}`));
    if (o.error?.stack) console.log(noAddresses(o.error.stack.slice(0, 2000)));
    // The request line holds the visitor's address and name: left out.
    for (const l of (o.trail ?? []).filter((x) => x.type === "log" && !/"?kind"?:\s*"request"/.test(x.message)).slice(-15)) console.log(noAddresses(`  ${l.level}: ${clean(l.message, 300)}`));
  }
  process.exit();
}

// Days ago: 0 is the last 24 hours, 1 to 6 the days before.
const AGO = "intDiv(toUnixTimestamp(NOW()) - toUnixTimestamp(timestamp), 86400) AS ago";
const WEEK = "timestamp > NOW() - INTERVAL '7' DAY";

console.log(`Site health, ${new Date().toISOString()}. "today" is the last 24 hours; "before" is the average day of the six before.`);

await section("Pages answer now", async () => {
  const pages = [["/", "crypt"], ["/2024/001", "2024/001"], ["/eprint", "eprint"], ["/search?q=lattice", "attice"], ["/api/papers/2024/001", "2024"], ["/llms.txt", "api"], ["/account", "auth/github"]];
  table(await Promise.all(pages.map(async ([path, has]) => {
    const t = Date.now();
    try {
      const r = await fetch(SITE + path, { headers: { "user-agent": "open-cryptology-health/1.0" }, signal: AbortSignal.timeout(20_000) });
      const body = await r.text();
      return { path, status: r.status, ms: Date.now() - t, looks: body.includes(has) ? "ok" : `WRONG: no "${has}"` };
    } catch (e) {
      return { path, status: "-", ms: Date.now() - t, looks: `FAILED: ${clean(e.cause?.message ?? e.message, 100)}` };
    }
  })));
});

await section("Requests by day (0 = last 24 hours)", async () => {
  const rows = await sql(`SELECT ${AGO}, blob1 AS client, SUM(_sample_interval) AS n, SUM(IF(double1 >= 500, _sample_interval, 0)) AS e5,
    COUNT(DISTINCT blob7) AS visitors, quantileExactWeighted(0.95)(double2, _sample_interval) AS p95 FROM ${T} WHERE ${WEEK} GROUP BY ago, client ORDER BY client, ago`);
  table(rows.filter((r) => r.client !== "site" && Number(r.ago) < 7).map((r) => ({ client: r.client, "days ago": r.ago, requests: r.n, visitors: r.visitors, "5xx": r.e5, "p95 ms": Math.round(r.p95) })));
});

/** Rows {ago, key fields, n} as one line per key: today's count next to the average day before. */
function todayAndBefore(rows, keyOf) {
  const by = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    const k = JSON.stringify(key);
    const e = by.get(k) ?? { ...key, today: 0, before: 0 };
    if (Number(r.ago) === 0) e.today += Number(r.n);
    else if (Number(r.ago) < 7) e.before += Number(r.n) / 6;
    by.set(k, e);
  }
  return [...by.values()].map((e) => ({ ...e, before: Math.round(e.before * 10) / 10 }));
}

await section("Server errors (5xx) by address", async () => {
  const rows = await sql(`SELECT ${AGO}, blob3 AS path, blob5 AS method, double1 AS status, SUM(_sample_interval) AS n FROM ${T}
    WHERE ${WEEK} AND double1 >= 500 GROUP BY ago, path, method, status ORDER BY n DESC LIMIT 5000`);
  table(todayAndBefore(rows, (r) => ({ method: r.method, status: r.status, path: shape(r.path) })).sort((a, b) => b.today - a.today || b.before - a.before).slice(0, 25));
});

await section("What people and their agents did (forms and API writes), by result", async () => {
  const rows = await sql(`SELECT ${AGO}, blob3 AS path, blob5 AS method, double1 AS status, blob1 AS client, SUM(_sample_interval) AS n FROM ${T}
    WHERE ${WEEK} AND blob5 NOT IN ('GET', 'HEAD', 'OPTIONS') AND blob1 IN ('person', 'agent', 'script') GROUP BY ago, path, method, status, client ORDER BY n DESC LIMIT 5000`);
  console.log("Requests, not people. A 303 from POST /auth/... only means the log-in button was pressed: see Logging in for who got back.");
  table(todayAndBefore(rows, (r) => ({ method: r.method, path: shape(r.path), client: r.client, status: r.status })).sort((a, b) => Math.max(b.today, b.before) - Math.max(a.today, a.before)).slice(0, 45));
});

await section("Pages people didn't get (4xx on GET, browsers only)", async () => {
  const rows = await sql(`SELECT ${AGO}, blob3 AS path, double1 AS status, SUM(_sample_interval) AS n FROM ${T}
    WHERE ${WEEK} AND blob5 = 'GET' AND blob1 = 'person' AND double1 >= 400 AND double1 < 500 GROUP BY ago, path, status ORDER BY n DESC LIMIT 10000`);
  table(todayAndBefore(rows, (r) => ({ status: r.status, path: shape(r.path) })).sort((a, b) => b.today - a.today || b.before - a.before).slice(0, 20));
});

await section("Logging in: visitors who pressed the button, and who came back from the provider", async () => {
  const rows = await sql(`SELECT ${AGO}, blob3 AS path, double1 AS status, blob7 AS ip, blob13 AS ua, COUNT() AS n FROM ${T}
    WHERE ${WEEK} AND blob1 != 'site' AND ((blob5 = 'POST' AND blob3 IN ('/auth/github', '/auth/google', '/auth/orcid')) OR (blob3 IN ('/auth/github/callback', '/auth/google/callback', '/auth/orcid/callback')))
    GROUP BY ago, path, status, ip, ua LIMIT 5000`);
  const browser = (ua) => (/iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Firefox/.test(ua) ? "Firefox" : /Chrome/.test(ua) ? "Chrome/Edge" : /Safari/.test(ua) ? "Safari" : "other");
  const by = new Map();
  for (const r of rows) {
    if (Number(r.ago) > 6) continue;
    for (const [group, name] of [["provider", r.path.split("/")[2]], ["browser", browser(r.ua)]]) {
      const when = Number(r.ago) === 0 ? "today" : "6 days before";
      const k = `${group}|${name}|${when}`;
      const e = by.get(k) ?? { group, name, when, pressed: new Set(), back: new Set(), failed: new Set() };
      if (r.path.endsWith("/callback")) (Number(r.status) < 400 ? e.back : e.failed).add(r.ip);
      else e.pressed.add(r.ip);
      by.set(k, e);
    }
  }
  console.log("Different addresses. Someone has logged in only when they are in back; pressed without back means they gave up or it is broken.");
  table([...by.values()].sort((a, b) => `${a.group}${a.name}${a.when}`.localeCompare(`${b.group}${b.name}${b.when}`)).map((e) => ({ ...e, pressed: e.pressed.size, back: e.back.size, failed: e.failed.size })));
});

await section("Reports from visitors' browsers (POST /api/browser-report)", async () => {
  const rows = await sql(`SELECT ${AGO}, double1 AS status, SUM(_sample_interval) AS n FROM ${T} WHERE ${WEEK} AND blob3 = '/api/browser-report' GROUP BY ago, status`);
  table(todayAndBefore(rows, (r) => ({ status: r.status })));
  // Issues files different addresses as one Issue, so a new problem can sit in an old one: list what each run said.
  console.log("\nWhat they said in the last 7 days (each problem at most once a week; nobody else has been told):");
  const said = [];
  for (const i of (await issues("?perPage=50&orderBy=lastObserved&order=desc")).filter((x) => /browser report: /.test(x.title))) {
    for (const o of await issues(`/${encodeURIComponent(i.id)}/occurrences?per_page=20`)) {
      if (Date.now() - o.timestamp > 7 * 86400_000) continue;
      const lines = (o.trail ?? []).filter((l) => l.type === "log" && /^\W*browser report\b(?!:)/.test(l.message)).map((l) => l.message);
      for (const l of lines.length ? lines : [o.error?.message]) said.push({ at: new Date(o.timestamp).toISOString().slice(0, 16), issue: i.id, report: noAddresses(clean(l, 400)) });
    }
  }
  table(said);
});

await section("Errors, grouped (Cloudflare Issues, active)", async () => {
  const list = await issues("?status=active&perPage=50&orderBy=lastObserved&order=desc");
  const day = (ms) => new Date(ms).toISOString().slice(0, 16);
  table(list.map((i) => ({ id: i.id, worker: i.service, count: i.count, first: day(i.firstObserved), last: day(i.lastObserved), title: noAddresses(clean(i.title, 160)) })));
});
