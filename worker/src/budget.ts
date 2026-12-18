// A global work budget for D1. A flood from thousands of home addresses (2026-12-17: ~6,600
// requests in 15 s, ~3,000 distinct paper pages) misses every data center's cache, and each miss
// used to be a page build in D1. Bots and agents stay welcome; what is capped is how many
// signed-out requests per second, summed over every data center, may reach D1:
//
//   - Budget (a Durable Object, 2 per region) holds token buckets. A request asks the one in its
//     region, so a flood in one region can't use up another's share.
//   - The ask is lazy: gateEnv() wraps env.DB and env.TEXT, and a request asks only when its first
//     query runs. Pages served from the Cache API or the pre-built copies (prebuilt.ts) never ask.
//   - An isolate takes a lease of a few tokens for a second, and after a "no" it doesn't ask again
//     for at least a second, so the Durable Object sees about one call per isolate per second even
//     in a flood.
//   - Past the budget a request fails like an overloaded D1 (BudgetDenied): the caller serves an
//     older copy if it has one, else a 503 with retry-after (burst.ts).
//
// People who are logged in and agents with a token are not counted here: their credential, once
// D1 has confirmed it, is remembered in KV (c:<sha256>), and they skip the budget (each one is
// rate-limited instead). A cookie or token we haven't seen is checked against D1 within its own
// small budget; a made-up one is served as a signed-out visitor.
import type { Env } from "./db";

export async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type BudgetClass = "anon" | "log" | "verify";

/** Requests per second each region may send to D1, by class. 4 regions: 80/s of signed-out
 *  page builds in all (normal peak need: ~10/s), 20/s of reads logging, 20/s of credential checks. */
export const RATES: Record<BudgetClass, number> = { anon: 20, log: 5, verify: 5 };
/** A bucket holds this many seconds of its rate (a burst). */
export const BURST_S = 2;
export const SHARDS_PER_REGION = 2;
export const REGIONS = ["wnam", "enam", "weur", "apac"] as const;
export type Region = (typeof REGIONS)[number];
/** A lease is spent within this long, or lost. */
export const LEASE_MS = 1000;
/** After a "no", an isolate waits at least this long before asking again. */
export const QUIET_MS = 1000;
/** When the Durable Object can't be reached: this many per second per isolate. */
export const FALLBACK_PER_S = 2;
const ASK_TIMEOUT_MS = 2000;
/** How long a request waits for another one's ask before asking itself. */
export const WAIT_MS = 500;
const POLL_MS = 10;
const MAX_WANT = 10;

/** The region whose budget a request uses, from where Cloudflare received it. */
export function regionOf(req: Request | null | undefined): Region {
  const cf = (req as { cf?: { continent?: string; longitude?: string | number } } | null | undefined)?.cf;
  switch (cf?.continent) {
    case "NA":
      return Number(cf.longitude) < -100 ? "wnam" : "enam";
    case "SA":
      return "enam";
    case "EU":
    case "AF":
      return "weur";
    case "AS":
    case "OC":
      return "apac";
    default:
      return "enam";
  }
}

// ---------------------------------------------------------------------------------------------
// the Durable Object

type Bucket = { tokens: number; at: number };

/** Takes up to `want` tokens from a bucket that refills at `rate` per second up to `burst`. */
export function takeTokens(buckets: Map<string, Bucket>, cls: string, rate: number, burst: number, want: number, now: number): { granted: number; retryMs: number } {
  const b = buckets.get(cls) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + (Math.max(0, now - b.at) / 1000) * rate);
  b.at = now;
  const granted = Math.max(0, Math.min(want, Math.floor(b.tokens)));
  b.tokens -= granted;
  buckets.set(cls, b);
  return { granted, retryMs: granted ? 0 : Math.ceil(((1 - b.tokens) / rate) * 1000) };
}

/** One shard of the budget: buckets in memory only (no storage). When it is evicted, it comes
 *  back full, which errs on the side of serving. */
export class Budget {
  private buckets = new Map<string, Bucket>();
  constructor(_state: unknown, _env: unknown) {}
  async fetch(req: Request): Promise<Response> {
    const q = new URL(req.url).searchParams;
    const rate = Number(q.get("r"));
    const burst = Number(q.get("b"));
    const want = Math.min(MAX_WANT, Math.max(1, Number(q.get("n")) || 1));
    if (!(rate > 0 && burst >= 1)) return Response.json({ error: "bad request" }, { status: 400 });
    return Response.json(takeTokens(this.buckets, q.get("c") ?? "", rate, burst, want, Date.now()));
  }
}

// ---------------------------------------------------------------------------------------------
// asking it, from a Worker isolate

type Lease = {
  tokens: number;
  until: number;
  quietUntil: number;
  /** The ask under way, if any. Not its promise: the request that asks can end first (its visitor
   *  left), and then that promise never settles, in any request (Workers). */
  asking: object | null;
  /** Admissions asked for in the current second and the one before (sets the lease size). */
  demand: number;
  lastDemand: number;
  second: number;
};
const leases = new Map<string, Lease>();

export function resetLeases(): void {
  leases.clear();
}

/** May this request send work of class `cls` to D1? True without a BUDGET binding. */
export async function admit(env: Env, req: Request | null, cls: BudgetClass, now: () => number = Date.now): Promise<boolean> {
  if (!env.BUDGET) return true;
  const region = regionOf(req);
  const k = `${cls}|${region}`;
  let l = leases.get(k);
  if (!l) leases.set(k, (l = { tokens: 0, until: 0, quietUntil: 0, asking: null, demand: 0, lastDemand: 0, second: 0 }));
  const s = Math.floor(now() / 1000);
  if (s !== l.second) {
    l.lastDemand = s === l.second + 1 ? l.demand : 0;
    l.demand = 0;
    l.second = s;
  }
  l.demand++;
  for (let tries = 0; tries < 4; tries++) {
    const t = now();
    if (l.tokens > 0 && t < l.until) {
      l.tokens--;
      return true;
    }
    if (t < l.quietUntil) return false;
    const other = l.asking;
    if (other) {
      for (let ms = 0; l.asking === other && ms < WAIT_MS; ms += POLL_MS) await new Promise((r) => setTimeout(r, POLL_MS));
      if (l.asking === other) l.asking = null; // no answer: that request has probably ended
      continue;
    }
    const mine = (l.asking = {});
    try {
      await ask(env, l, cls, region, now);
    } finally {
      if (l.asking === mine) l.asking = null;
    }
  }
  return false;
}

async function ask(env: Env, l: Lease, cls: BudgetClass, region: Region, now: () => number): Promise<void> {
  const want = Math.min(MAX_WANT, Math.max(1, l.demand, l.lastDemand));
  const rate = RATES[cls] / SHARDS_PER_REGION;
  const burst = Math.max(1, rate * BURST_S);
  const shard = Math.floor(Math.random() * SHARDS_PER_REGION);
  try {
    const ns = env.BUDGET!;
    const stub = ns.get(ns.idFromName(`${region}-${shard}`), { locationHint: region });
    const res = await Promise.race([
      stub.fetch(`https://budget/take?c=${cls}&n=${want}&r=${rate}&b=${burst}`),
      new Promise<never>((_, no) => setTimeout(() => no(new Error("budget: no answer")), ASK_TIMEOUT_MS)),
    ]);
    const r = (await res.json()) as { granted?: number; retryMs?: number };
    const t = now();
    if (r.granted && r.granted > 0) {
      l.tokens = r.granted;
      l.until = t + LEASE_MS;
    } else {
      l.tokens = 0;
      l.quietUntil = t + Math.max(QUIET_MS, Math.min(5000, Number(r.retryMs) || 0)) + Math.floor(Math.random() * 500);
    }
  } catch (e) {
    // The Durable Object is unreachable or overloaded: a small allowance per isolate.
    console.error("budget", cls, region, e instanceof Error ? e.message : String(e));
    l.tokens = FALLBACK_PER_S;
    l.until = l.quietUntil = now() + 1000;
  }
}

// ---------------------------------------------------------------------------------------------
// the gate on env.DB / env.TEXT

/** A request over the budget: handled like D1 being overloaded (burst.ts isOverloaded), but this
 *  isolate doesn't back off from D1 for it (noteOverload) as nothing is wrong with D1. */
export class BudgetDenied extends Error {
  readonly overloaded = true;
  readonly budget = true;
  constructor() {
    super("over the work budget");
  }
}

export const isBudgetDenied = (e: unknown): boolean => !!e && typeof e === "object" && (e as { budget?: unknown }).budget === true;

export interface Gate {
  /** The first query asked; the budget said no, so every query of this request failed. */
  denied: boolean;
  /** Some query asked (granted or not). */
  asked: boolean;
}

const GATED = Symbol("gated statement");

/** A D1 handle whose queries first wait for `open()`, which runs once (for the first query). */
function gateDb(db: D1Database, open: () => Promise<void>): D1Database {
  const stmt = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(t, p) {
        if (p === GATED) return t;
        if (p === "bind") return (...a: unknown[]) => stmt(t.bind(...a));
        if (p === "first" || p === "all" || p === "run" || p === "raw")
          return async (...a: unknown[]) => {
            await open();
            return (t as unknown as Record<string, (...x: unknown[]) => unknown>)[p](...a);
          };
        const v = Reflect.get(t, p, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  const raw = (s: D1PreparedStatement): D1PreparedStatement => ((s as unknown as Record<symbol, D1PreparedStatement>)[GATED] ?? s);
  return new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => stmt(t.prepare(sql));
      if (p === "batch")
        return async (ss: D1PreparedStatement[]) => {
          await open();
          return t.batch(ss.map(raw));
        };
      if (p === "exec")
        return async (sql: string) => {
          await open();
          return t.exec(sql);
        };
      if (p === "withSession" && typeof t.withSession === "function")
        return (...a: unknown[]) => gateDb((t.withSession as (...x: unknown[]) => unknown)(...a) as D1Database, open);
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

/** `env` with DB and TEXT behind the budget for class `cls`: the first query asks (admit); if the
 *  answer is no, it and every later query of this request throw BudgetDenied. */
export function gateEnv(env: Env, req: Request | null, cls: BudgetClass, ask: () => Promise<boolean> = () => admit(env, req, cls)): { env: Env; gate: Gate } {
  const gate: Gate = { denied: false, asked: false };
  if (!env.BUDGET) return { env, gate };
  let p: Promise<void> | null = null;
  const open = () =>
    (p ??= (async () => {
      gate.asked = true;
      if (!(await ask())) {
        gate.denied = true;
        throw new BudgetDenied();
      }
    })());
  return {
    env: { ...env, DB: gateDb(env.DB, open), TEXT: env.TEXT && gateDb(env.TEXT, open) },
    gate,
  };
}

// ---------------------------------------------------------------------------------------------
// who is logged in, without D1

const SESSION_RE = /(?:^|;\s*)__Host-oc_session=([^;]*)/;
const BEARER_RE = /^Bearer\s+(\S+)\s*$/i;

/** The session cookie's or bearer token's raw value, or null. */
export function credentialOf(req: Request): string | null {
  const b = BEARER_RE.exec(req.headers.get("authorization") ?? "");
  if (b) return b[1];
  const c = SESSION_RE.exec(req.headers.get("cookie") ?? "");
  return c && c[1] ? c[1] : null;
}

/** How long KV remembers a confirmed credential; it is confirmed again after that. */
export const CRED_TTL_S = 86400;
/** Isolate memory of credentials known to be real (hash -> until). */
const knownCreds = new Map<string, number>();
const KNOWN_MS = 10 * 60_000;

export function forgetKnownCredentials(): void {
  knownCreds.clear();
}

const credKey = (hash: string) => `c:${hash}`;

/** True if this credential (sha256 hex) is one D1 confirmed lately (isolate memory, then KV). */
export async function credentialKnown(env: Env, hash: string, now = Date.now()): Promise<boolean> {
  const until = knownCreds.get(hash);
  if (until && until > now) return true;
  if (!env.PAGES) return false;
  try {
    if ((await env.PAGES.get(credKey(hash), { cacheTtl: 60 })) !== null) {
      knownCreds.set(hash, now + KNOWN_MS);
      return true;
    }
  } catch (e) {
    console.error("credential lookup", e instanceof Error ? e.message : String(e));
  }
  return false;
}

/** D1 just confirmed this credential (sha256 hex of the session token or API token): remember it,
 *  so later requests with it skip the signed-out budget. Cheap when already known. */
export async function rememberCredential(env: Env, hash: string, now = Date.now()): Promise<void> {
  const until = knownCreds.get(hash);
  if (until && until > now) return;
  knownCreds.set(hash, now + KNOWN_MS);
  if (!env.PAGES) return;
  try {
    await env.PAGES.put(credKey(hash), "1", { expirationTtl: CRED_TTL_S });
  } catch (e) {
    console.error("credential remember", e instanceof Error ? e.message : String(e));
  }
}

/** Logged out or revoked: no longer counted as known. */
export async function forgetCredential(env: Env, hash: string): Promise<void> {
  knownCreds.delete(hash);
  try {
    await env.PAGES?.delete(credKey(hash));
  } catch {
    /* expires anyway */
  }
}

/** Is this unknown credential real? One query, within the "verify" budget. null: over budget. */
export async function verifyCredential(env: Env, req: Request, raw: string): Promise<boolean | null> {
  if (!(await admit(env, req, "verify"))) return null;
  const hash = await sha256hex(raw);
  const now = new Date().toISOString();
  const bearer = BEARER_RE.test(req.headers.get("authorization") ?? "");
  const row = bearer
    ? await env.DB.prepare("SELECT 1 AS ok FROM api_tokens WHERE hash = ?1 AND revoked_at IS NULL AND expires_at > ?2").bind(hash, now).first()
    : await env.DB.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?1 AND expires_at > ?2").bind(hash, now).first();
  if (!row) return false;
  await rememberCredential(env, hash);
  return true;
}

/** The request without its session cookie (served as a signed-out visitor). A bearer token stays:
 *  the API answers a bad one itself. */
export function withoutSession(req: Request): Request {
  const h = new Headers(req.headers);
  const c = (h.get("cookie") ?? "")
    .split(/;\s*/)
    .filter((p) => p && !p.startsWith("__Host-oc_session="))
    .join("; ");
  if (c) h.set("cookie", c);
  else h.delete("cookie");
  return new Request(req, { headers: h });
}
