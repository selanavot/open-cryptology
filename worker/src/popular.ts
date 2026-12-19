// Paper reads: each time a person (who came by a link, see cameBy) or an AI assistant reading for
// one (reqlog.ts clientOf: "person", "agent") opens the full text of an ePrint paper or an original
// manuscript — its PDF, a stored version or its Markdown, not the abstract page or JSON — a read_events row goes in, at most one per
// paper and address in 24 hours, so a busy reader counts once a day however many requests it sends.
// reads.ts counts them hourly for paper pages, /popular and the homepage. Rows older than KEEP_DAYS
// are pruned by the cron.
import type { Env } from "./db";
import { paperOf } from "./reqlog";

const KEEP_DAYS = 35;

// Crawlers that fake a full browser come from hosting networks; people mostly don't
// (the same list as scripts/traffic.mjs).
const DATACENTER =
  /alibaba|amazon|aws|google cloud|google llc|microsoft|azure|oracle|hetzner|ovh|digitalocean|linode|akamai|vultr|leaseweb|hostroyale|oculus|truview|rackn|contabo|datacamp|m247|tencent|aceville|collyer quay|byteplus|aliyun|huawei cloud|scaleway|choopa|netutils|cirrascale|spartan host|code200|hostinger|ionos/i;

/** IPv6 addresses by their /64 (one machine rotates within it); IPv4 as is. */
export function readerOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** The paper or manuscript a path is about, by its id: "/2024/7.pdf" → "2024/007" (ePrint numbers
 *  have at least three digits), "/2026-11-15/3.pdf" → "2026-11-15/3"; "" for any other page. */
export function readIdOf(path: string): string {
  const m = /^(\d{4}(-\d{2}-\d{2})?)\/(\d+)$/.exec(paperOf(path));
  return m ? `${m[1]}/${m[2] ? Number(m[3]) : String(Number(m[3])).padStart(3, "0")}` : "";
}

/**
 * How a person came: "outside" by a link from another site or an AI answer (?utm_source=chatgpt.com),
 * "ours" by a link on one of our pages, "" otherwise. A person's read counts only when they came by
 * a link. Scrapers behind residential proxy networks fake full browsers, one address per request,
 * with no referrer; counting them would let them pick the homepage's papers.
 */
export function cameBy(line: Record<string, unknown>): "outside" | "ours" | "" {
  if (/(?:^|&)utm_source=/.test(String(line.query ?? ""))) return "outside";
  const ref = String(line.ref ?? "");
  if (!ref) return "";
  if (ref !== "opencryptology.org" && ref !== "www.opencryptology.org" && ref !== String(line.host ?? "")) return "outside";
  // Our own referrer is easy to fake too, and scrapers do: a click counts only from an address that
  // came by an outside link earlier that day (link_arrivals). Nobody clicks a PDF in our JSON.
  let from = "";
  try {
    from = new URL(String(line.referer ?? "")).pathname;
  } catch {
    // not a URL
  }
  return from.startsWith("/api/") ? "" : "ours";
}

/** The paper's text: its PDF, a stored version's PDF, or its Markdown. */
const FULL_TEXT = /\.(?:pdf|md)$/;

const today = () => new Date().toISOString().slice(0, 10);

/** A person, not on a hosting network, whose request was answered: their address, or "". */
function personAt(line: Record<string, unknown>): string {
  if (line.client !== "person" || DATACENTER.test(String(line.asOrg ?? ""))) return "";
  if (line.method !== "GET" && line.method !== "HEAD") return "";
  const status = Number(line.status);
  if (status !== 200 && status !== 206 && status !== 304) return "";
  return String(line.ip ?? "");
}

/** The link_arrivals row for a person who came by an outside link (any page), or null. */
export function linkArrival(line: Record<string, unknown>): { day: string; reader: string } | null {
  const ip = personAt(line);
  return ip && cameBy(line) === "outside" ? { day: today(), reader: readerOf(ip) } : null;
}

/**
 * The read for a logged request (reqlog.ts requestLine), or null if it isn't one.
 * ifArrived: a person's click on our page, which counts only if they came by an outside link that day.
 */
export function paperRead(line: Record<string, unknown>): { paper: string; day: string; reader: string; client: string; ifArrived?: true } | null {
  const client = String(line.client ?? "");
  let ifArrived = false;
  if (client === "agent") {
    if (line.botCategory === "AI Crawler") return null;
    // A user-agent is easy to fake. ChatGPT's fetches are always verified by Cloudflare ("AI
    // Assistant"); an unverified assistant (Claude Code runs on people's own machines) counts only
    // off hosting networks, as people do.
    if (line.botCategory !== "AI Assistant" && (line.agent === "chatgpt" || DATACENTER.test(String(line.asOrg ?? "")))) return null;
    if (line.method !== "GET" && line.method !== "HEAD") return null;
    const status = Number(line.status);
    if (status !== 200 && status !== 206 && status !== 304) return null;
  } else {
    const how = personAt(line) ? cameBy(line) : "";
    if (!how) return null;
    ifArrived = how === "ours";
  }
  const path = String(line.path ?? "");
  const paper = FULL_TEXT.test(path) ? readIdOf(path) : "";
  const ip = String(line.ip ?? "");
  if (!paper || !ip) return null;
  const read = { paper, day: today(), reader: readerOf(ip), client: client === "agent" ? String(line.agent || "agent") : "person" };
  return ifArrived ? { ...read, ifArrived: true } : read;
}

const DAY_MS = 86400e3;

// Rows this isolate wrote, and when, so repeat requests (a PDF in ranges, the page then the PDF)
// skip D1 for the next 24 hours.
const seen = new Map<string, number>();

function once(key: string, now: number): boolean {
  const t = seen.get(key);
  if (t !== undefined && now - t < DAY_MS) return false;
  if (seen.size > 20000) seen.clear();
  seen.set(key, now);
  return true;
}

export async function recordPaperRead(env: Env, line: Record<string, unknown>): Promise<void> {
  const now = Date.now();
  const a = linkArrival(line);
  if (a && once(`arrived|${a.day}|${a.reader}`, now)) {
    await env.DB.prepare("INSERT OR IGNORE INTO link_arrivals (day, reader) VALUES (?1, ?2)").bind(a.day, a.reader).run();
  }
  const r = paperRead(line);
  if (!r) return;
  const key = `${r.paper}|${r.reader}`;
  const t = seen.get(key);
  if (t !== undefined && now - t < DAY_MS) return;
  if (r.ifArrived && !(await env.DB.prepare("SELECT 1 FROM link_arrivals WHERE day = ?1 AND reader = ?2").bind(r.day, r.reader).first())) return;
  once(key, now);
  // once per paper and address in 24 hours (the primary key's prefix finds the last)
  await env.DB.prepare(
    "INSERT OR IGNORE INTO read_events (paper_id, reader, at, client) SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM read_events WHERE paper_id = ?1 AND reader = ?2 AND at > ?5)",
  )
    .bind(r.paper, r.reader, new Date(now).toISOString(), r.client, new Date(now - DAY_MS).toISOString())
    .run();
}

export async function prunePaperReads(env: Env): Promise<number> {
  const cutoff = new Date(Date.now() - KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
  const [r, a] = await env.DB.batch([
    env.DB.prepare("DELETE FROM read_events WHERE at < ?1").bind(cutoff),
    env.DB.prepare("DELETE FROM link_arrivals WHERE day < ?1").bind(yesterday),
  ]);
  return r.meta.changes + a.meta.changes;
}
