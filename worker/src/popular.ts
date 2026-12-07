// Popular papers: each time a person (who followed a link to it, see followedLink) or an AI
// assistant reading for one (reqlog.ts clientOf: "person", "agent") opens an ePrint paper — its
// page, PDF or JSON — one row per paper, day and
// address goes in paper_reads. A paper's popularity is how many (address, day) pairs read it, so
// one busy reader counts once a day however many requests it sends. The homepage lists the most
// read papers of the last week, without counts. Rows older than KEEP_DAYS are pruned by the cron.
import type { Env } from "./db";
import { paperOf } from "./reqlog";

const KEEP_DAYS = 35;

// Crawlers that fake a full browser come from hosting networks; people mostly don't
// (the same list as scripts/traffic.mjs).
const DATACENTER =
  /alibaba|amazon|aws|google cloud|google llc|microsoft|azure|oracle|hetzner|ovh|digitalocean|linode|akamai|vultr|leaseweb|hostroyale|oculus|truview|rackn|contabo|datacamp|m247|tencent|huawei cloud|scaleway|choopa|netutils|cirrascale|spartan host|code200|hostinger|ionos/i;

/** IPv6 addresses by their /64 (one machine rotates within it); IPv4 as is. */
export function readerOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** "2024/7" → "2024/007" (ePrint numbers have at least three digits); manuscripts → "". */
export function eprintIdOf(path: string): string {
  const m = /^(\d{4})\/(\d+)$/.exec(paperOf(path));
  return m ? `${m[1]}/${String(Number(m[2])).padStart(3, "0")}` : "";
}

/**
 * A person's read counts only when they followed a link to it from elsewhere: another site, or an
 * AI answer (?utm_source=chatgpt.com). Scrapers behind residential proxy networks fake full
 * browsers, one address per request, with no referrer or with ours; counting them would let them
 * pick the homepage's papers. Clicks from our own pages (the homepage's list included) don't count
 * either, so the list doesn't feed itself.
 */
function followedLink(line: Record<string, unknown>): boolean {
  const ref = String(line.ref ?? "");
  return (!!ref && ref !== "opencryptology.org" && ref !== "www.opencryptology.org" && ref !== String(line.host ?? "")) ||
    /(?:^|&)utm_source=/.test(String(line.query ?? ""));
}

/** The paper_reads row for a logged request (reqlog.ts requestLine), or null if it isn't a read. */
export function paperRead(line: Record<string, unknown>): { paper: string; day: string; reader: string; client: string } | null {
  const client = String(line.client ?? "");
  if (client === "agent") {
    if (line.botCategory === "AI Crawler") return null;
    // A user-agent is easy to fake. ChatGPT's fetches are always verified by Cloudflare ("AI
    // Assistant"); an unverified assistant (Claude Code runs on people's own machines) counts only
    // off hosting networks, as people do.
    if (line.botCategory !== "AI Assistant" && (line.agent === "chatgpt" || DATACENTER.test(String(line.asOrg ?? "")))) return null;
  } else if (client !== "person" || DATACENTER.test(String(line.asOrg ?? "")) || !followedLink(line)) return null;
  if (line.method !== "GET" && line.method !== "HEAD") return null;
  const status = Number(line.status);
  if (status !== 200 && status !== 206 && status !== 304) return null;
  const paper = eprintIdOf(String(line.path ?? ""));
  const ip = String(line.ip ?? "");
  if (!paper || !ip) return null;
  return { paper, day: new Date().toISOString().slice(0, 10), reader: readerOf(ip), client: client === "agent" ? String(line.agent || "agent") : "person" };
}

// Rows this isolate already wrote, so repeat requests (a PDF in ranges, the page then the PDF) skip D1.
const seen = new Set<string>();

export async function recordPaperRead(env: Env, line: Record<string, unknown>): Promise<void> {
  const r = paperRead(line);
  if (!r) return;
  const key = `${r.paper}|${r.day}|${r.reader}`;
  if (seen.has(key)) return;
  if (seen.size > 20000) seen.clear();
  seen.add(key);
  await env.DB.prepare("INSERT OR IGNORE INTO paper_reads (paper_id, day, reader, client) VALUES (?1, ?2, ?3, ?4)")
    .bind(r.paper, r.day, r.reader, r.client)
    .run();
}

export async function prunePaperReads(env: Env): Promise<number> {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  const r = await env.DB.prepare("DELETE FROM paper_reads WHERE day < ?1").bind(cutoff).run();
  return r.meta.changes;
}

export interface PopularPaper {
  id: string;
  title: string | null;
  authors: string; // JSON, as in papers
}

// The homepage asks for the same papers on every render: keep them a few minutes per isolate.
let cache: { at: number; papers: PopularPaper[] } | null = null;
const MAX = 50;
/** For tests: forget the cached list. */
export function clearPopularCache(): void {
  cache = null;
}

/** Up to `limit` (≤ 50) papers read most over the last 7 days (today included), most read first.
 *  A paper needs two reads to be listed. */
export async function popularPapers(env: Env, limit = 10): Promise<PopularPaper[]> {
  if (cache && Date.now() - cache.at < 10 * 60e3) return cache.papers.slice(0, limit);
  const since = new Date(Date.now() - 6 * 86400e3).toISOString().slice(0, 10);
  try {
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.title, p.authors FROM
         (SELECT paper_id, COUNT(*) AS n FROM paper_reads WHERE day >= ?1 GROUP BY paper_id HAVING n >= 2 ORDER BY n DESC LIMIT ?2) r
       JOIN papers p ON p.id = r.paper_id
       WHERE p.withdrawn = 0 AND p.title IS NOT NULL
       ORDER BY r.n DESC, p.id DESC LIMIT ?3`,
    )
      .bind(since, MAX + 10, MAX)
      .all<PopularPaper>();
    cache = { at: Date.now(), papers: results };
    return results.slice(0, limit);
  } catch (e) {
    // the table may not exist yet (schema not applied): the homepage goes on without the list
    console.error("popular papers", e instanceof Error ? e.message : String(e));
    return [];
  }
}
