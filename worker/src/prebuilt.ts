// Pre-built pages: what a signed-out visitor (a person, a crawler, an agent) gets, made ahead and
// kept in KV (binding PAGES), so serving it needs no D1. The Cache API in each data center sits in
// front (burst.ts pageCached); D1 is reached only for a page that has no copy yet.
//
// Kept here: paper pages, /api/papers/YYYY/NNNN, /YYYY/NNNN.md and /text, year pages and their
// grid, the home page, /missing and /api/missing, the sitemaps; only their plain URLs (no query),
// so a flood of made-up parameters can't fill KV. A paper page's copy also carries its PDF's R2
// key and size (pdfFacts), so a signed-out /YYYY/NNNN.pdf needs no D1 either.
//
// Fresh:
//   - after a write through the Worker (a comment, upload, claim, scan request, a bot's post),
//     refreshAfterWrite makes the papers it touched again at once: the one in the path, and those
//     the events table (events.ts) got in the last seconds;
//   - every minute the cron reads the events since the last run (also the harvest's new papers,
//     withdrawals and versions) and makes those papers, their year pages and the home page again;
//   - anything without an event (the reads chart, a title the harvest corrected, an author link)
//     is made again in the background when a copy older than MAX_AGE_MS is served;
//   - a deploy that changes app.js or style.css bumps ASSET_VER (layout.ts), which every HTML page
//     links them by. A page's copy from another version is served once more and made again in the
//     background at once (burst.ts), so a deploy costs one build per page as it is asked for,
//     within the budget, and never a 503 for a page that has a copy;
//   - the sweep (every five minutes) makes the copies no one has asked for, a year at a time, those
//     older than SWEEP_AGE_MS and those from another version, so a flood over papers nobody opened
//     is still served from KV, and within about a day of a deploy no paper page is from before it.
// KV keeps a value at the edge for up to 30 s, and the Cache API copy lives 30 s (L1_MS), so a new
// comment shows everywhere within about a minute.
import { coalesced, type PageStore, type StoredPage, responseFacts } from "./burst";
import { canonicalId, type CommentStats, type Env, getNeighbors } from "./db";
import { ASSET_VER, SECURITY_HEADERS } from "./layout";
import { paperPage } from "./paper";
import { yearPage } from "./years";
import { homePage } from "./pages";

/** Every minute: pre-built pages of what the events stream says changed (wrangler.jsonc crons). */
export const MINUTE_CRON = "* * * * *";

const PREFIX = "pg:";
const EVENTS_CURSOR = "meta:events";
const SWEEP_STATE = "meta:sweep";
/** The sweep makes a copy again once it is this old. */
export const SWEEP_AGE_MS = 3 * 86400_000;
/** At most this many pages per sweep run (every five minutes; its 25 s deadline usually stops it first). */
export const SWEEP_LIMIT = 600;
const KV_CACHE_S = 30;
const META_MAX = 1000;

/** The KV key for a page's cache key (a full URL): its path and query, not the host. */
export function kvKey(key: string): string {
  const u = new URL(key);
  return PREFIX + u.pathname + u.search;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(streamOf(bytes).pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(streamOf(bytes).pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/** Headers not kept with a copy: per-request ones and our own markers. */
const DROP_HEADERS = /^(set-cookie|server-timing|x-oc-|content-length|content-encoding|date$)/i;

interface Meta {
  /** made at (ms) */
  a: number;
  /** body digest */
  x: string;
  /** ASSET_VER it was made under: HTML pages only, as only they link the script and styles */
  v?: string;
  /** facts for other routes (pdfFacts) */
  f?: unknown;
}

const isHtml = (contentType: string | null | undefined): boolean => /^text\/html\b/i.test(contentType ?? "");

/** A copy's stored form: gzip of one JSON line {status, headers}, a newline, then the body. */
export async function encodePage(res: Response): Promise<{ value: Uint8Array; hash: string }> {
  const body = new Uint8Array(await res.arrayBuffer());
  const headers: [string, string][] = [];
  res.headers.forEach((v, k) => {
    if (!DROP_HEADERS.test(k)) headers.push([k, v]);
  });
  const head = new TextEncoder().encode(JSON.stringify({ s: res.status, h: headers }) + "\n");
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return { value: await gzip(all), hash: await digest(body) };
}

export async function decodePage(value: ArrayBuffer | Uint8Array, meta: Meta): Promise<StoredPage> {
  const all = await gunzip(value instanceof Uint8Array ? value : new Uint8Array(value));
  const nl = all.indexOf(10);
  const head = JSON.parse(new TextDecoder().decode(all.subarray(0, nl))) as { s: number; h: [string, string][] };
  // A copy with no version is from before copies carried one: any ASSET_VER, so out of date too.
  const page = isHtml(head.h.find(([k]) => k.toLowerCase() === "content-type")?.[1]);
  const outdated = meta.v !== ASSET_VER && page;
  // A page goes out with today's security headers, not those it was made with, so a change to them
  // reaches every copy with the deploy.
  const headers = page
    ? [...head.h.filter(([k]) => !(k.toLowerCase() in SECURITY_HEADERS)), ...Object.entries(SECURITY_HEADERS)]
    : head.h;
  return { status: head.s, headers, body: all.slice(nl + 1), at: meta.a, hash: meta.x, facts: meta.f, ...(outdated ? { outdated } : {}) };
}

/** The pre-built pages in KV, or null without the binding. */
export function kvStore(env: Env): PageStore | null {
  const kv = env.PAGES;
  if (!kv) return null;
  return {
    async get(key) {
      const r = await kv.getWithMetadata<Meta>(kvKey(key), { type: "arrayBuffer", cacheTtl: KV_CACHE_S });
      if (!r.value || !r.metadata || typeof r.metadata.a !== "number") return null;
      return decodePage(r.value, r.metadata);
    },
    async put(key, res, now, unchangedFrom) {
      const facts = responseFacts.get(res);
      const { value, hash } = await encodePage(res);
      if (unchangedFrom && unchangedFrom === hash) return;
      const plain: Meta = { a: now, x: hash, ...(isHtml(res.headers.get("content-type")) ? { v: ASSET_VER } : {}) };
      let metadata: Meta = facts !== undefined ? { ...plain, f: facts } : plain;
      if (JSON.stringify(metadata).length > META_MAX) metadata = plain;
      await kv.put(kvKey(key), value, { metadata });
    },
    async drop(key) {
      await kv.delete(kvKey(key));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// a paper's PDF without D1

/** What /YYYY/NNNN.pdf needs to know about the paper's default PDF (paper.ts servePdf). */
export interface PdfFacts {
  /** R2 key */
  k: string;
  /** sha256 */
  h: string | null;
  /** size */
  z: number | null;
  /** captured at */
  d: string | null;
  /** maybe stale */
  m: number;
  /** withdrawn */
  w: number;
  /** license code and deed */
  lc: string | null;
  lu: string | null;
  /** comment counts */
  c: CommentStats | null;
}

/** The PDF facts kept with a paper page's pre-built copy, or null (no copy, no PDF, no KV). */
export async function pdfFacts(env: Env, id: string): Promise<PdfFacts | null> {
  if (!env.PAGES) return null;
  try {
    const r = await env.PAGES.getWithMetadata<Meta>(`${PREFIX}/${id}`, { type: "stream", cacheTtl: KV_CACHE_S });
    void r.value?.cancel().catch(() => {});
    const f = r.metadata?.f as PdfFacts | undefined;
    return f && typeof f.k === "string" ? f : null;
  } catch (e) {
    console.error("pdf facts", id, e instanceof Error ? e.message : String(e));
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// making copies

/** At most `n` of `fn` at once over `items`; stops starting new ones after `deadline`. */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>, deadline = Infinity): Promise<number> {
  let i = 0;
  let done = 0;
  const worker = async () => {
    while (i < items.length && Date.now() < deadline) {
      const x = items[i++];
      try {
        await fn(x);
        done++;
      } catch (e) {
        console.error("pre-built", String(x), e instanceof Error ? e.message : String(e));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return done;
}

const keepable = (res: Response): boolean =>
  (res.status === 200 || res.status === 404) && !/no-store|private/.test(res.headers.get("cache-control") ?? "");

async function store(env: Env, key: string, res: Response): Promise<void> {
  const s = kvStore(env)!;
  if (keepable(res)) await s.put(key, res, Date.now());
  else await s.drop(key);
}

const PAPER_ID = /^(\d{4})\/(\d{3,6})$/;

/** Makes these papers' pages again (and drops the copies of their other views, made again on
 *  request). Returns how many were made. */
export async function refreshPapers(env: Env, ids: string[], origin: string, deadline = Infinity): Promise<number> {
  if (!env.PAGES) return 0;
  const kv = env.PAGES;
  return pool(
    [...new Set(ids)].filter((id) => PAPER_ID.test(id)),
    4,
    async (id) => {
      const [y, n] = id.split("/").map(Number);
      const url = new URL(`/${id}`, origin);
      await store(env, url.toString(), await paperPage({ ...env, DB: coalesced(env.DB) }, url, y, n));
      await Promise.all([`/api/papers/${id}`, `/${id}.md`, `/${id}/text`].map((p) => kv.delete(PREFIX + p)));
    },
    deadline,
  );
}

/** Makes the home page and these years' pages again. */
export async function refreshLists(env: Env, years: Iterable<number>, origin: string): Promise<void> {
  if (!env.PAGES) return;
  const kv = env.PAGES;
  const jobs: Array<() => Promise<void>> = [async () => void (await store(env, `${origin}/`, await homePage(env, new URL("/", origin))))];
  for (const y of new Set(years)) {
    jobs.push(async () => void (await store(env, `${origin}/${y}`, await yearPage(env, new URL(`/${y}`, origin), y))));
    jobs.push(async () => void (await kv.delete(`${PREFIX}/__grid/${y}`)));
  }
  await pool(jobs, 3, (j) => j());
}

interface EventRow {
  id: number;
  type: string;
  target: string | null;
}

/** Papers and years the events name; whether any changed what /missing lists. */
function touched(rows: EventRow[]): { papers: string[]; years: Set<number>; missing: boolean } {
  const papers = rows.map((r) => r.target ?? "").filter((t) => PAPER_ID.test(t));
  return {
    papers,
    years: new Set(papers.map((p) => Number(p.slice(0, 4)))),
    missing: rows.some((r) => r.type.startsWith("paper.")),
  };
}

async function dropMissing(env: Env): Promise<void> {
  await Promise.all([`${PREFIX}/missing`, `${PREFIX}/api/missing`, MISSING_COUNTS].map((k) => env.PAGES!.delete(k)));
}

/** Every minute (cron): the events since the last run make their papers, years and the home page
 *  again. The first run only notes where the stream is. */
export async function refreshFromEvents(env: Env, origin: string): Promise<{ events: number; papers: number }> {
  if (!env.PAGES) return { events: 0, papers: 0 };
  const kv = env.PAGES;
  const cursor = Number(await kv.get(EVENTS_CURSOR));
  if (!cursor) {
    const top = await env.DB.prepare("SELECT coalesce(max(id), 0) AS id FROM events").first<{ id: number }>();
    await kv.put(EVENTS_CURSOR, String(top?.id || 1));
    return { events: 0, papers: 0 };
  }
  const rows = (await env.DB.prepare("SELECT id, type, target FROM events WHERE id > ?1 ORDER BY id LIMIT 500").bind(cursor).all<EventRow>()).results ?? [];
  if (!rows.length) return { events: 0, papers: 0 };
  const t = touched(rows);
  // A new paper is also the "newer" arrow on the page of the paper before it.
  const before = await Promise.all(
    rows.filter((r) => r.type === "paper.new" && PAPER_ID.test(r.target ?? "")).map(async (r) => {
      const [y, n] = r.target!.split("/").map(Number);
      return (await getNeighbors(env, y, n)).older?.id;
    }),
  );
  const papers = await refreshPapers(env, [...t.papers, ...before.filter((id) => id !== undefined)], origin);
  if (t.missing) await dropMissing(env);
  await refreshLists(env, t.years, origin);
  await kv.put(EVENTS_CURSOR, String(rows[rows.length - 1].id));
  return { events: rows.length, papers };
}

/** After a successful write through the Worker: the paper in its path, and the papers of events
 *  written since `since` (ISO time), made again right away. The cron does the lists. */
export async function refreshAfterWrite(env: Env, origin: string, paper: string, since: string): Promise<number> {
  if (!env.PAGES) return 0;
  const rows =
    (
      await env.DB.prepare(
        "SELECT id, type, target FROM events WHERE id > (SELECT coalesce(max(id), 0) - 50 FROM events) AND at >= ?1 ORDER BY id",
      )
        .bind(since)
        .all<EventRow>()
    ).results ?? [];
  const t = touched(rows);
  if (t.missing) await dropMissing(env);
  return refreshPapers(env, [...(PAPER_ID.test(paper) ? [paper] : []), ...t.papers], origin);
}

/** Paper numbers of a year that have a copy made under this ASSET_VER, with when it was made. */
async function copiesOfYear(kv: KVNamespace, year: number): Promise<Map<number, number>> {
  const have = new Map<number, number>();
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const r = await kv.list<Meta>({ prefix: `${PREFIX}/${year}/`, cursor });
    for (const k of r.keys) {
      const m = /^pg:\/\d{4}\/(\d+)$/.exec(k.name);
      if (m && k.metadata && typeof k.metadata.a === "number" && k.metadata.v === ASSET_VER) have.set(Number(m[1]), k.metadata.a);
    }
    if (r.list_complete) break;
    cursor = r.cursor;
  }
  return have;
}

/** Every five minutes (cron): makes copies of papers that have none, or one older than SWEEP_AGE_MS
 *  or from another ASSET_VER, a year at a time from the newest, at most `limit` per run; carries on
 *  where it stopped next time. */
export async function sweep(env: Env, origin: string, limit = SWEEP_LIMIT, deadline = Date.now() + 25_000): Promise<{ made: number; year: number }> {
  if (!env.PAGES) return { made: 0, year: 0 };
  const kv = env.PAGES;
  const span = await env.DB.prepare("SELECT min(year) AS lo, max(year) AS hi FROM papers").first<{ lo: number | null; hi: number | null }>();
  if (!span?.lo || !span.hi) return { made: 0, year: 0 };
  const saved = Number(((await kv.get(SWEEP_STATE, "json")) as { year?: number } | null)?.year);
  let year = saved >= span.lo && saved <= span.hi ? saved : span.hi;
  const start = year;
  let made = 0;
  const now = Date.now();
  for (;;) {
    const have = await copiesOfYear(kv, year);
    const nums = (await env.DB.prepare("SELECT num FROM papers WHERE year = ?1 ORDER BY num DESC").bind(year).all<{ num: number }>()).results ?? [];
    const todo = nums.filter((r) => {
      const at = have.get(r.num);
      return at === undefined || now - at > SWEEP_AGE_MS;
    });
    const take = todo.slice(0, limit - made).map((r) => canonicalId(year, r.num));
    const done = await refreshPapers(env, take, origin, deadline);
    made += done;
    if (done < todo.length) break; // this year isn't done: next run carries on here
    year = year > span.lo ? year - 1 : span.hi;
    if (year === start || made >= limit || Date.now() >= deadline) break;
  }
  await kv.put(SWEEP_STATE, JSON.stringify({ year }));
  return { made, year };
}

// ---------------------------------------------------------------------------------------------
// /missing counts

export const MISSING_COUNTS = "meta:missing-counts";
/** How long the per-year counts of /missing are kept (dropped sooner when a PDF arrives). */
export const MISSING_COUNTS_MS = 10 * 60_000;

/** Per-year counts, kept in KV for MISSING_COUNTS_MS: `compute` (one scan of papers) runs ~150
 *  times a day instead of on every /missing view. */
export async function keptCounts<T>(env: Env, compute: () => Promise<T>, now = Date.now()): Promise<T> {
  const kv = env.PAGES;
  if (kv) {
    try {
      const c = (await kv.get(MISSING_COUNTS, { type: "json", cacheTtl: KV_CACHE_S })) as { at: number; v: T } | null;
      if (c && now - c.at < MISSING_COUNTS_MS) return c.v;
    } catch {
      /* compute */
    }
  }
  const v = await compute();
  if (kv) await kv.put(MISSING_COUNTS, JSON.stringify({ at: now, v })).catch(() => {});
  return v;
}
