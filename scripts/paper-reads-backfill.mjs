#!/usr/bin/env node
// Fill paper_reads (worker/src/popular.ts) from the Analytics Engine request log, so the homepage's
// popular papers have the days before the Worker started counting. Same rules as paperRead():
// people who followed a link from elsewhere (another site's referrer or utm_source; not on hosting networks) and AI assistants (not AI crawlers), GET/HEAD answered
// 200/206/304, ePrint papers only; one row per paper, day and address (IPv6 by /64).
// INSERT OR IGNORE, so it is safe to run again.
//
//   node scripts/paper-reads-backfill.mjs --days 30            # local D1 (wrangler dev's)
//   node scripts/paper-reads-backfill.mjs --days 30 --persist-to <main checkout>/worker/.wrangler/state
//   node scripts/paper-reads-backfill.mjs --days 30 --remote   # production D1
//
// Signs in with your Wrangler login, like scripts/traffic.mjs.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// As in worker/src/popular.ts.
const DATACENTER =
  /alibaba|amazon|aws|google cloud|google llc|microsoft|azure|oracle|hetzner|ovh|digitalocean|linode|akamai|vultr|leaseweb|hostroyale|oculus|truview|rackn|contabo|datacamp|m247|tencent|huawei cloud|scaleway|choopa|netutils|cirrascale|spartan host|code200|hostinger|ionos/i;
function reader(ip) {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const i = args.indexOf("--days");
const days = Number(i >= 0 ? args[i + 1] : "30");
if (!Number.isInteger(days) || days < 1 || days > 35) throw new Error("--days must be 1..35 (the Worker keeps 35)");
const remote = args.includes("--remote");
const wrangler = (...a) =>
  execFileSync("npx", ["--prefix", join(root, "worker"), "wrangler", ...a], {
    cwd: join(root, "worker"),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 1 << 28,
  });

const token = wrangler("auth", "token").trim().split("\n").pop().trim();
async function cf(path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text;
}
let account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!account) {
  const list = JSON.parse(await cf("/accounts")).result;
  if (list.length !== 1) throw new Error("several Cloudflare accounts: set CLOUDFLARE_ACCOUNT_ID");
  account = list[0].id;
}

const data = JSON.parse(
  await cf(`/accounts/${account}/analytics_engine/sql`, {
    method: "POST",
    body: `SELECT blob4 AS paper, toDate(timestamp) AS day, blob7 AS ip,
        argMax(if(blob1 = 'agent', if(blob2 = '', 'agent', blob2), 'person'), timestamp) AS client, argMax(blob11, timestamp) AS org
      FROM open_cryptology_requests
      WHERE timestamp > NOW() - INTERVAL '${days}' DAY
        AND ((blob1 = 'agent' AND blob14 != 'AI Crawler') OR (blob1 = 'person' AND (blob12 NOT IN ('', 'opencryptology.org', 'www.opencryptology.org') OR blob18 LIKE '%utm_source=%')))
        AND blob5 IN ('GET', 'HEAD') AND double1 IN (200.0, 206.0, 304.0) AND blob4 != '' AND blob7 != ''
      GROUP BY paper, day, ip LIMIT 2000000 FORMAT JSON`,
  }),
).data;

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const rows = new Map();
for (const r of data) {
  if (r.client === "person" && DATACENTER.test(r.org)) continue;
  const m = /^(\d{4})\/(\d+)$/.exec(r.paper);
  if (!m) continue; // manuscripts
  const paper = `${m[1]}/${String(Number(m[2])).padStart(3, "0")}`;
  const key = `${paper}|${r.day}|${reader(r.ip)}`;
  if (!rows.has(key)) rows.set(key, `(${q(paper)}, ${q(r.day)}, ${q(reader(r.ip))}, ${q(r.client)})`);
}
console.log(`${data.length} (paper, day, address) groups → ${rows.size} rows`);

const dir = mkdtempSync(join(tmpdir(), "paper-reads-"));
const file = join(dir, "backfill.sql");
const values = [...rows.values()];
const chunks = [];
for (let k = 0; k < values.length; k += 200)
  chunks.push(`INSERT OR IGNORE INTO paper_reads (paper_id, day, reader, client) VALUES\n${values.slice(k, k + 200).join(",\n")};`);
writeFileSync(file, chunks.join("\n") + "\n");
try {
  const p = args.indexOf("--persist-to");
  wrangler("d1", "execute", "open-cryptology", ...(remote ? ["--remote"] : ["--local", ...(p >= 0 ? ["--persist-to", args[p + 1]] : [])]), "--file", file, "--yes");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`done (${remote ? "production" : "local"} D1)`);
