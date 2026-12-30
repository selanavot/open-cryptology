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
// Behind the edge copy sit pre-built copies in KV (prebuilt.ts), and in front of D1 a global work
// budget (budget.ts).
import { BudgetDenied, isBudgetDenied } from "./budget";
import type { Env } from "./db";
import { html } from "./html";
import { messagePage } from "./layout";

// ---------------------------------------------------------------------------------------------
// overload

/** D1 turning work away (docs: d1/observability/debug-d1), not a bug in a query: for load, or for
 *  the seconds the nightly backup's export locks the database (docs/BACKUP.md). */
export function isOverloaded(e: unknown): boolean {
  if (e && typeof e === "object" && (e as { overloaded?: unknown }).overloaded === true) return true;
  const m = e instanceof Error ? e.message : String(e);
  return /overloaded|too many requests queued|requests queued for too long|exceeded its (?:CPU|memory)|storage operation exceeded timeout|long-running export/i.test(m);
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
export function busy(env: Env, path: string, retryS = 30): Response {
  const headers = { "retry-after": String(retryS), "cache-control": "no-store" };
  if (path.startsWith("/api/"))
    return new Response(JSON.stringify({ error: "busy", message: `The site is busy right now. Try again in ${retryS} seconds.` }), {
      status: 503,
      headers: { ...headers, "content-type": "application/json; charset=utf-8" },
    });
  return messagePage(env, 503, "Busy", html`<p>The site is busy right now. Please try again in a minute.</p>`, { headers });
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
/** With a pre-built copy behind it (prebuilt.ts), the Cache API copy is served this long: the
 *  pre-built copy is kept current by the writes themselves, so this only bounds the delay. */
export const L1_MS = 30_000;
/** A pre-built copy older than this is still served, and made again in the background. */
export const MAX_AGE_MS = 3600_000;
/** After an isolate set off the remake of a copy from before a deploy (StoredPage.outdated), it
 *  leaves that page alone this long: KV can answer with the old copy for half a minute more, and
 *  a remake the budget turned away is tried again after it. */
export const REMAKE_GAP_MS = 60_000;
/** How long the Cache API keeps a copy for overloads. */
const KEEP_S = 86400;
const AT = "x-oc-made-at";
const CC = "x-oc-cache-control";

/** Query parameters a page shows a result of an action for (uploads, comments, bot runs): never cached. */
const ACTION_PARAMS = ["upload", "comment", "scan", "bot"];
/** Parameters that change a paper page (the discussion's pages); any others don't, and are left
 *  out of the cache key, so ?utm_source=chatgpt.com shares the plain page's copy. */
export const PAGE_PARAMS = ["page", "show", "thread"];

const SESSION_RE = /(?:^|;\s*)__Host-oc_session=/;

export const signedIn = (req: Request): boolean => SESSION_RE.test(req.headers.get("cookie") ?? "");

/** The cache key for a page view that may share a copy, or null when it must be made fresh: a
 *  signed-in visitor (sees their own writes at once), anything but GET/HEAD, or an action's result.
 *  `params`: the query parameters that make a different page (the others are left out). */
export function pageKey(req: Request, url: URL, params: string[] = PAGE_PARAMS): string | null {
  if ((req.method !== "GET" && req.method !== "HEAD") || signedIn(req)) return null;
  if (ACTION_PARAMS.some((p) => url.searchParams.has(p))) return null;
  // Not new URL(pathname, origin): a path starting "//" would read as a host (or throw for "//").
  const k = new URL(url.origin + url.pathname);
  for (const p of params) {
    const v = url.searchParams.get(p);
    if (v !== null) k.searchParams.set(p, v);
  }
  return k.toString();
}

/** Responses served from a copy (Cache API or pre-built), not made for this request. */
const copies = new WeakSet<Response>();
export const fromCopy = (res: Response): boolean => copies.has(res);

/** Facts a page carries for other routes (a paper page: its PDF's R2 key, for /YYYY/NNN.pdf),
 *  kept with its pre-built copy (prebuilt.ts). Set by the page's maker. */
export const responseFacts = new WeakMap<Response, unknown>();

const timed = (res: Response, desc: string): Response => {
  const r = new Response(res.body, res);
  r.headers.set("server-timing", `cache;desc=${desc}`);
  r.headers.set("cache-control", res.headers.get(CC) ?? "no-cache");
  r.headers.delete(AT);
  r.headers.delete(CC);
  copies.add(r);
  return r;
};

/** One stored copy of a page (prebuilt.ts keeps them in KV). */
export interface StoredPage {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
  /** When it was made (ms). */
  at: number;
  /** Its body's digest, to skip writing a copy that didn't change. */
  hash: string;
  facts?: unknown;
  /** Made before a deploy changed the site's script or styles (layout.ts ASSET_VER), which the
   *  page links by that version: served this once more, and made again at once. */
  outdated?: boolean;
}

/** Where pre-built pages are kept (prebuilt.ts kvStore). */
export interface PageStore {
  get(key: string): Promise<StoredPage | null>;
  /** Keeps `res` (made at `now`) unless its body's digest is `unchangedFrom`. */
  put(key: string, res: Response, now: number, unchangedFrom?: string): Promise<void>;
  drop(key: string): Promise<void>;
}

export const storedResponse = (p: StoredPage): Response =>
  new Response(p.status === 204 || p.status === 304 ? null : p.body, { status: p.status, headers: p.headers });

export interface CacheOpts {
  /** Pre-built copies behind the Cache API (null: none). */
  store?: PageStore | null;
  /** How long a pre-built copy is served before it is made again in the background. */
  maxAgeMs?: number;
  /** True when the budget turned this request's queries away (budget.ts Gate): whatever `make`
   *  returned was made without D1, so it is neither served nor kept. */
  denied?: () => boolean;
}

/** Keepable: a 200 or 404 not marked no-store or private. */
const keepable = (res: Response): boolean =>
  (res.status === 200 || res.status === 404) && !/no-store|private/.test(res.headers.get("cache-control") ?? "");

const l1Copy = (res: Response, at: number): Response => {
  const ccIn = res.headers.get("cache-control") ?? "";
  const copy = new Response(res.body, res);
  copy.headers.set(AT, String(at));
  copy.headers.set(CC, ccIn || "no-cache");
  copy.headers.set("cache-control", `public, max-age=${KEEP_S}`);
  return copy;
};

/** Keys being made again in the background by this isolate, and when each last was. */
const rebuilding = new Set<string>();
const rebuiltAt = new Map<string, number>();

export function resetRebuilds(): void {
  rebuilding.clear();
  rebuiltAt.clear();
}

/**
 * A page that's the same for every signed-out visitor (it reads no cookie):
 *   1. this data center's Cache API copy, when one is under FRESH_MS old (L1_MS with a store);
 *   2. the pre-built copy (opts.store), whatever its age; one older than opts.maxAgeMs, or from
 *      before a deploy changed the script or styles (StoredPage.outdated), is made again in the
 *      background. The Cache API copy in 1 isn't checked for that: it is gone in L1_MS, and until
 *      then it keeps this data center's other isolates from making the same page again;
 *   3. `make`. A 200 or 404 it returns is kept in both (not one marked no-store, such as a page
 *      with a bot run in progress; that one's pre-built copy is dropped).
 * If `make` fails with D1 overloaded or over the budget (budget.ts), or this isolate is shedding
 * load, the older Cache API copy is served (up to a day old), else a 503. `key` null: no copy, just
 * `make` (still 503 on overload).
 */
export async function pageCached(
  env: Env,
  ctx: ExecutionContext,
  key: string | null,
  path: string,
  make: () => Promise<Response>,
  cache: Cache | null = typeof caches === "undefined" ? null : caches.default,
  now = Date.now,
  opts: CacheOpts = {},
): Promise<Response> {
  const store = key ? (opts.store ?? null) : null;
  const freshMs = store ? L1_MS : FRESH_MS;
  const req = key && cache ? new Request(key) : null;
  let old: Response | undefined;
  if (req) {
    try {
      old = await cache!.match(req);
    } catch {
      /* no copy */
    }
    if (old && now() - Number(old.headers.get(AT)) < freshMs) return timed(old, "hit");
  }
  if (store && key) {
    let p: StoredPage | null = null;
    try {
      p = await store.get(key);
    } catch (e) {
      console.error("pre-built copy", key, e instanceof Error ? e.message : String(e));
    }
    if (p) {
      const t = now();
      if (req) ctx.waitUntil(cache!.put(req, l1Copy(storedResponse(p), t)).catch(() => {}));
      const maxAge = opts.maxAgeMs ?? MAX_AGE_MS;
      const last = rebuiltAt.get(key) ?? 0;
      // A deploy outdates every copy at once, so the visitor still gets theirs and each page costs
      // one background build, within the budget like any other; none while D1 is overloaded.
      const due = p.outdated ? t - last > REMAKE_GAP_MS : t - p.at > maxAge && t - last > maxAge;
      if (due && !rebuilding.has(key) && !shedding(t)) {
        rebuilding.add(key);
        rebuiltAt.set(key, t);
        // An outdated copy is written again even if it comes out the same, to carry the new version.
        ctx.waitUntil(
          remake(key, make, store, cache, req, now, opts, p.outdated ? undefined : p.hash).finally(() => rebuilding.delete(key)),
        );
      }
      const r = storedResponse(p);
      r.headers.set("server-timing", "cache;desc=kv");
      copies.add(r);
      return r;
    }
  }
  // Under load, a signed-out view doesn't go to D1 at all for a while.
  if (req && shedding(now())) return old ? timed(old, "stale") : busy(env, path);
  let res: Response;
  try {
    res = await make();
    if (opts.denied?.()) throw new BudgetDenied();
  } catch (e) {
    if (!isOverloaded(e)) throw e;
    if (!isBudgetDenied(e)) {
      noteOverload(now());
      console.error("overloaded", path, e instanceof Error ? e.message : String(e));
    }
    return old ? timed(old, "stale") : busy(env, path, isBudgetDenied(e) ? 10 : 30);
  }
  keep(key, res, store, cache, req, now(), ctx);
  return res;
}

function keep(key: string | null, res: Response, store: PageStore | null, cache: Cache | null, req: Request | null, at: number, ctx: ExecutionContext, unchangedFrom?: string): void {
  if (!keepable(res)) {
    if (store && key && res.headers.get("cache-control")?.includes("no-store")) ctx.waitUntil(store.drop(key).catch(() => {}));
    return;
  }
  try {
    if (req) ctx.waitUntil(cache!.put(req, l1Copy(res.clone(), at)).catch(() => {}));
    if (store && key) {
      const copy = res.clone();
      const facts = responseFacts.get(res);
      if (facts !== undefined) responseFacts.set(copy, facts);
      ctx.waitUntil(
        store.put(key, copy, at, unchangedFrom).catch((e) => console.error("pre-built put", key, e instanceof Error ? e.message : String(e))),
      );
    }
  } catch {
    /* no copy */
  }
}

/** The background remake of an old pre-built copy; quietly gives up over the budget. */
async function remake(key: string, make: () => Promise<Response>, store: PageStore, cache: Cache | null, req: Request | null, now: () => number, opts: CacheOpts, hash?: string): Promise<void> {
  try {
    const res = await make();
    if (opts.denied?.()) return;
    // Nothing to wait for: the visitor already has their page.
    const bg: Promise<unknown>[] = [];
    keep(key, res, store, cache, req, now(), { waitUntil: (p: Promise<unknown>) => void bg.push(p) } as ExecutionContext, hash);
    await Promise.all(bg);
  } catch (e) {
    if (!isOverloaded(e)) console.error("pre-built remake", key, e instanceof Error ? e.message : String(e));
    else if (!isBudgetDenied(e)) noteOverload(now());
  }
}
