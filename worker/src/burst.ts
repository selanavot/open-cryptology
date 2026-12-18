// Staying up under bursts. On 2026-12-17 a scraper on ~5,800 home addresses opened ~3,000 paper
// pages in 15 seconds (~650 a second). Each page then took ~11 D1 round trips on the primary, D1
// answered "D1 DB is overloaded. Too many resources consumed within a 10 second window", and
// ~6,600 requests got a 500. Bots stay welcome; what changes is what a page view costs and what
// happens when D1 says no:
//   - coalesced(): the queries a page makes at the same time go to D1 as one batch (one round trip);
//   - pageCached(): a signed-out page view is kept at the edge for FRESH_MS, and an older copy is
//     kept for when D1 is overloaded;
//   - when D1 is overloaded: the stale copy if there is one, else a short 503 with retry-after, and
//     for BREAK_MS this isolate stops sending signed-out page renders and reads logging to D1.
import type { Env } from "./db";
import { html } from "./html";
import { messagePage } from "./layout";

// ---------------------------------------------------------------------------------------------
// overload

/** D1 turning work away for load (docs: d1/observability/debug-d1), not a bug in a query. */
export function isOverloaded(e: unknown): boolean {
  if (e && typeof e === "object" && (e as { overloaded?: unknown }).overloaded === true) return true;
  const m = e instanceof Error ? e.message : String(e);
  return /overloaded|too many requests queued|requests queued for too long|exceeded its (?:CPU|memory)|storage operation exceeded timeout/i.test(m);
}

/** How long an isolate holds off after it saw D1 overloaded: D1 counts in 10-second windows. */
export const BREAK_MS = 10_000;
let breakUntil = 0;

export function noteOverload(now = Date.now()): void {
  breakUntil = Math.max(breakUntil, now + BREAK_MS);
}

/** True for BREAK_MS after an overload: skip work D1 can do without (reads logging, cache-miss
 *  renders for signed-out visitors). */
export function shedding(now = Date.now()): boolean {
  return now < breakUntil;
}

export function resetShedding(): void {
  breakUntil = 0;
}

/** The answer when D1 is overloaded and there is no copy to serve: try again shortly. */
export function busy(env: Env, path: string): Response {
  const headers = { "retry-after": "30", "cache-control": "no-store" };
  if (path.startsWith("/api/"))
    return new Response(JSON.stringify({ error: "busy", message: "Too many requests right now. Try again in 30 seconds." }), {
      status: 503,
      headers: { ...headers, "content-type": "application/json; charset=utf-8" },
    });
  return messagePage(env, 503, "Busy", html`<p>Too many requests right now. Please try again in a minute.</p>`, { headers });
}

// ---------------------------------------------------------------------------------------------
// one round trip for a page's parallel queries

type Bound = D1PreparedStatement;
type Job = {
  stmts: Bound[];
  /** Takes the job's results, in order. */
  done: (rs: D1Result[]) => void;
  fail: (e: unknown) => void;
  /** The job on its own, if the combined batch fails for another reason than load. */
  alone: () => Promise<unknown>;
  settle: (p: Promise<unknown>) => void;
};

/**
 * The same D1 database, but first() and all() calls and batch()es made while one task runs (a
 * Promise.all of loaders) go to D1 together as a single batch, one round trip instead of one
 * each. D1's per-request overhead is a large part of a cheap query's cost, so a page that waited
 * on ~11 round trips now needs 3 or 4. Results are as if each had gone alone: if the combined
 * batch fails (one statement's error fails them all), each job is tried again on its own, except
 * when D1 is overloaded, when every one fails with that error. run() and raw() go straight through.
 * For read-only work; writes still work, but don't rely on them sharing a transaction.
 */
export function coalesced(db: D1Database): D1Database {
  let queue: Job[] = [];
  const flush = async () => {
    const jobs = queue;
    queue = [];
    if (jobs.length === 1) return jobs[0].settle(jobs[0].alone());
    let rs: D1Result[];
    try {
      rs = await db.batch(jobs.flatMap((j) => j.stmts));
    } catch (e) {
      if (isOverloaded(e)) return jobs.forEach((j) => j.fail(e));
      return jobs.forEach((j) => j.settle(j.alone()));
    }
    let i = 0;
    for (const j of jobs) {
      j.done(rs.slice(i, i + j.stmts.length));
      i += j.stmts.length;
    }
  };
  const enqueue = <T>(stmts: Bound[], pick: (rs: D1Result[]) => T, alone: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (!queue.length) setTimeout(flush, 0);
      queue.push({
        stmts,
        done: (rs) => {
          try {
            resolve(pick(rs));
          } catch (e) {
            reject(e);
          }
        },
        fail: reject,
        alone: alone as () => Promise<unknown>,
        settle: (p) => (p as Promise<T>).then(resolve, reject),
      });
    });

  const wrap = (s: Bound): D1PreparedStatement =>
    new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...a: unknown[]) => wrap(target.bind(...a));
        if (prop === "first")
          return (col?: string) =>
            enqueue(
              [target],
              ([r]) => {
                const row = (r.results[0] ?? null) as Record<string, unknown> | null;
                return col === undefined ? row : row ? (row[col] ?? null) : null;
              },
              () => (col === undefined ? target.first() : target.first(col)),
            );
        if (prop === "all") return () => enqueue([target], ([r]) => r, () => target.all());
        if (prop === RAW) return target;
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

  const unwrap = (s: D1PreparedStatement): Bound => ((s as unknown as Record<symbol, Bound>)[RAW] ?? s) as Bound;

  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch")
        return (ss: D1PreparedStatement[]) => {
          const raw = ss.map(unwrap);
          return raw.length ? enqueue(raw, (rs) => rs, () => target.batch(raw)) : target.batch(raw);
        };
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const RAW = Symbol("raw statement");

// ---------------------------------------------------------------------------------------------
// the edge copy of a public page

/** How long a copy is served as is; after that it is made again, and kept for overloads. */
export const FRESH_MS = 60_000;
/** How long the Cache API keeps a copy for overloads. */
const KEEP_S = 86400;
const AT = "x-oc-made-at";
const CC = "x-oc-cache-control";

/** Query parameters a page shows a result of an action for (uploads, comments, bot runs): never cached. */
const ACTION_PARAMS = ["upload", "comment", "scan", "bot"];
/** Parameters that change a paper page (the discussion's pages); any others don't, and are left
 *  out of the cache key, so ?utm_source=chatgpt.com shares the plain page's copy. */
const PAGE_PARAMS = ["page", "show", "thread"];

const SESSION_RE = /(?:^|;\s*)__Host-oc_session=/;

export const signedIn = (req: Request): boolean => SESSION_RE.test(req.headers.get("cookie") ?? "");

/** The cache key for a page view that may share a copy, or null when it must be made fresh: a
 *  signed-in visitor (sees their own writes at once), anything but GET/HEAD, or an action's result. */
export function pageKey(req: Request, url: URL): string | null {
  if ((req.method !== "GET" && req.method !== "HEAD") || signedIn(req)) return null;
  if (ACTION_PARAMS.some((p) => url.searchParams.has(p))) return null;
  const k = new URL(url.pathname, url.origin);
  for (const p of PAGE_PARAMS) {
    const v = url.searchParams.get(p);
    if (v !== null) k.searchParams.set(p, v);
  }
  return k.toString();
}

const timed = (res: Response, desc: string): Response => {
  const r = new Response(res.body, res);
  r.headers.set("server-timing", `cache;desc=${desc}`);
  r.headers.set("cache-control", res.headers.get(CC) ?? "no-cache");
  r.headers.delete(AT);
  r.headers.delete(CC);
  return r;
};

/**
 * A page that's the same for every signed-out visitor (it reads no cookie), served from this
 * data center's Cache API copy when one is under FRESH_MS old. Otherwise `make` runs; a 200 or
 * 404 it returns is kept (not one marked no-store, such as a page with a bot run in progress).
 * If `make` fails with D1 overloaded, or this isolate is shedding load, the older copy is served
 * (up to a day old), else a 503. `key` null: no copy, just `make` (still 503 on overload).
 */
export async function pageCached(
  env: Env,
  ctx: ExecutionContext,
  key: string | null,
  path: string,
  make: () => Promise<Response>,
  cache: Cache | null = typeof caches === "undefined" ? null : caches.default,
  now = Date.now,
): Promise<Response> {
  const req = key && cache ? new Request(key) : null;
  let old: Response | undefined;
  if (req) {
    try {
      old = await cache!.match(req);
    } catch {
      /* no copy */
    }
    if (old && now() - Number(old.headers.get(AT)) < FRESH_MS) return timed(old, "hit");
    // Under load, a signed-out view doesn't go to D1 at all for a while.
    if (shedding(now())) return old ? timed(old, "stale") : busy(env, path);
  }
  let res: Response;
  try {
    res = await make();
  } catch (e) {
    if (!isOverloaded(e)) throw e;
    noteOverload(now());
    console.error("overloaded", path, e instanceof Error ? e.message : String(e));
    return old ? timed(old, "stale") : busy(env, path);
  }
  const ccIn = res.headers.get("cache-control") ?? "";
  if (req && (res.status === 200 || res.status === 404) && !/no-store|private/.test(ccIn)) {
    try {
      const copy = new Response(res.clone().body, res);
      copy.headers.set(AT, String(now()));
      copy.headers.set(CC, ccIn || "no-cache");
      copy.headers.set("cache-control", `public, max-age=${KEEP_S}`);
      ctx.waitUntil(cache!.put(req, copy).catch(() => {}));
    } catch {
      /* no copy */
    }
  }
  return res;
}
