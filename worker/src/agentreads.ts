// What AI agents read: each time an AI assistant fetches an ePrint paper for someone (ChatGPT-User,
// Claude-User, a script in OpenAI's sandbox... — reqlog.ts clientOf), one row per paper, day and
// address goes in agent_reads. A paper's count is how many (address, day) pairs fetched it, so
// one busy agent counts once a day however many requests it sends. Rows older than KEEP_DAYS are
// pruned by the cron. Shown on the homepage and at /eprint/agents.
import { parseAuthors, type Env } from "./db";
import { html } from "./html";
import { hasTex, page } from "./layout";
import { paperOf } from "./reqlog";
import { siteOrigin } from "./seo";
import { pageTitle, pager, paperRow, pills, rows as rowsList } from "./ui";

const KEEP_DAYS = 35;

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

// Rows this isolate already wrote, so repeat fetches (a PDF in ranges, the page then the PDF) skip D1.
const seen = new Set<string>();

/** The agent_reads row for a logged request (reqlog.ts requestLine), or null if it isn't one. */
export function agentRead(line: Record<string, unknown>): { paper: string; day: string; reader: string; agent: string } | null {
  if (line.client !== "agent" || line.botCategory === "AI Crawler") return null;
  if (line.method !== "GET" && line.method !== "HEAD") return null;
  const status = Number(line.status);
  if (status !== 200 && status !== 206 && status !== 304) return null;
  const paper = eprintIdOf(String(line.path ?? ""));
  const ip = String(line.ip ?? "");
  if (!paper || !ip) return null;
  return { paper, day: new Date().toISOString().slice(0, 10), reader: readerOf(ip), agent: String(line.agent ?? "") };
}

export async function recordAgentRead(env: Env, line: Record<string, unknown>): Promise<void> {
  const r = agentRead(line);
  if (!r) return;
  const key = `${r.paper}|${r.day}|${r.reader}`;
  if (seen.has(key)) return;
  if (seen.size > 20000) seen.clear();
  seen.add(key);
  await env.DB.prepare("INSERT OR IGNORE INTO agent_reads (paper_id, day, reader, agent) VALUES (?1, ?2, ?3, ?4)")
    .bind(r.paper, r.day, r.reader, r.agent)
    .run();
}

export async function pruneAgentReads(env: Env): Promise<number> {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  const r = await env.DB.prepare("DELETE FROM agent_reads WHERE day < ?1").bind(cutoff).run();
  return r.meta.changes;
}

export interface AgentPaper {
  id: string;
  title: string | null;
  authors: string;
  withdrawn: number;
  reads: number;
}

/** Papers agents read most over the last `days` days (today included), with their counts. */
export async function mostRead(env: Env, days: number, limit: number, offset = 0): Promise<{ papers: AgentPaper[]; total: number }> {
  const since = new Date(Date.now() - (days - 1) * 86400e3).toISOString().slice(0, 10);
  const [list, count] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.id, p.title, p.authors, p.withdrawn, r.reads FROM
         (SELECT paper_id, COUNT(*) AS reads FROM agent_reads WHERE day >= ?1 GROUP BY paper_id) r
       JOIN papers p ON p.id = r.paper_id
       ORDER BY r.reads DESC, p.id DESC LIMIT ?2 OFFSET ?3`,
    ).bind(since, limit, offset),
    env.DB.prepare("SELECT COUNT(DISTINCT paper_id) AS n FROM agent_reads WHERE day >= ?1").bind(since),
  ]);
  return { papers: list.results as unknown as AgentPaper[], total: Number((count.results[0] as { n: number } | undefined)?.n ?? 0) };
}

// The homepage asks for the same few papers on every render: keep them a few minutes per isolate.
let homeCache: { at: number; papers: AgentPaper[] } | null = null;

export async function mostReadThisWeek(env: Env, limit = 5): Promise<AgentPaper[]> {
  if (homeCache && Date.now() - homeCache.at < 10 * 60e3) return homeCache.papers.slice(0, limit);
  try {
    const { papers } = await mostRead(env, 7, 10);
    homeCache = { at: Date.now(), papers };
    return papers.slice(0, limit);
  } catch (e) {
    // the table may not exist yet (schema not applied): the homepage goes on without the card
    console.error("agent reads", e instanceof Error ? e.message : String(e));
    return [];
  }
}

const PER_PAGE = 25;
const MAX_PAGE = 20;
const WINDOWS = { week: 7, month: 30 } as const;
type Window = keyof typeof WINDOWS;

/** GET /eprint/agents: the papers agents read most this week (or month), most read first. */
export async function agentsPage(env: Env, url: URL): Promise<Response> {
  const win: Window = url.searchParams.get("since") === "month" ? "month" : "week";
  const pageNo = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
  const { papers, total } = await mostRead(env, WINDOWS[win], PER_PAGE, (pageNo - 1) * PER_PAGE);
  const pages = Math.min(MAX_PAGE, Math.max(1, Math.ceil(total / PER_PAGE)));
  const href = (w: Window, p = 1) => {
    const q = new URLSearchParams();
    if (w === "month") q.set("since", "month");
    if (p > 1) q.set("page", String(p));
    return `/eprint/agents${q.size ? `?${q}` : ""}`;
  };
  const fmt = (n: number) => n.toLocaleString("en-US");
  const body = html`<section class="year-page">
  ${pageTitle("What agents are reading")}
  ${pills("Period", [
    { href: href("week"), label: "This week", current: win === "week" },
    { href: href("month"), label: "This month", current: win === "month" },
  ])}
  ${!papers.length && html`<p class="mt-3">Nothing yet.</p>`}
  ${papers.length > 0 &&
  html`<div class="mt-3">${rowsList(
    papers.map((p) =>
      paperRow({ id: p.id, title: p.title, authors: parseAuthors(p.authors), withdrawn: !!p.withdrawn }, `${fmt(p.reads)} ${p.reads === 1 ? "visit" : "visits"}`),
    ),
  )}</div>`}
  ${pager({
    prev: pageNo > 1 ? href(win, pageNo - 1) : null,
    next: pageNo < pages ? href(win, pageNo + 1) : null,
    at: { page: pageNo, pages },
    label: "Results pages",
  })}
</section>`;
  return page(env, {
    title: "What agents are reading",
    description: "The Cryptology ePrint papers AI assistants fetched most on Open Cryptology this week.",
    body,
    canonical: `${siteOrigin(env, url)}/eprint/agents`,
    katex: hasTex(...papers.map((p) => p.title ?? "")),
    cache: "public, max-age=300",
    width: "list",
  });
}
