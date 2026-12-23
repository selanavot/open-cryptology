// Holding up under a flood (budget.ts, prebuilt.ts): a global work budget in front of D1, pages
// pre-built in KV for signed-out visitors, and log-in buttons crawlers don't follow.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker, ORIGIN, type TestWorker } from "./harness";
import { admit, Budget, BudgetDenied, credentialOf, forgetKnownCredentials, gateEnv, isBudgetDenied, QUIET_MS, regionOf, resetLeases, takeTokens, WAIT_MS } from "../src/budget";
import { decodePage, encodePage, kvStore, MISSING_COUNTS, refreshFromEvents, sweep } from "../src/prebuilt";
import { L1_MS, resetRebuilds, resetShedding } from "../src/burst";
import { ASSET_VER, SECURITY_HEADERS } from "../src/layout";
import worker from "../src/index";

// ---------------------------------------------------------------------------------------------
// fakes

/** Enough of Workers KV: values with metadata, prefix lists. */
class FakeKV {
  m = new Map<string, { value: Uint8Array; metadata: unknown }>();
  puts = 0;
  reads = 0;
  private bytes(v: unknown): Uint8Array {
    if (typeof v === "string") return new TextEncoder().encode(v);
    if (v instanceof Uint8Array) return new Uint8Array(v);
    return new Uint8Array(v as ArrayBuffer);
  }
  private as(e: { value: Uint8Array }, type: unknown) {
    const t = typeof type === "string" ? type : ((type as { type?: string } | undefined)?.type ?? "text");
    if (t === "arrayBuffer") return e.value.slice().buffer;
    if (t === "stream") return new Blob([e.value]).stream();
    const s = new TextDecoder().decode(e.value);
    return t === "json" ? JSON.parse(s) : s;
  }
  async get(k: string, type?: unknown) {
    this.reads++;
    const e = this.m.get(k);
    return e ? this.as(e, type) : null;
  }
  async getWithMetadata(k: string, type?: unknown) {
    this.reads++;
    const e = this.m.get(k);
    return e ? { value: this.as(e, type), metadata: e.metadata } : { value: null, metadata: null };
  }
  async put(k: string, v: unknown, o?: { metadata?: unknown }) {
    this.puts++;
    this.m.set(k, { value: this.bytes(v), metadata: o?.metadata ?? null });
  }
  async delete(k: string) {
    this.m.delete(k);
  }
  async list(o: { prefix?: string; cursor?: string } = {}) {
    const keys = [...this.m.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort();
    return { keys: keys.map((name) => ({ name, metadata: this.m.get(name)!.metadata })), list_complete: true, cursor: "" };
  }
}

/** The Budget Durable Object namespace, running the real class in memory; `deny` empties every
 *  bucket at each ask. Counts the asks. */
function fakeBudget() {
  const shards = new Map<string, Budget>();
  const f = { asks: 0, deny: false, ns: null as unknown as DurableObjectNamespace };
  f.ns = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: async (u: string) => {
        f.asks++;
        if (f.deny) return Response.json({ granted: 0, retryMs: 100 });
        let b = shards.get(id);
        if (!b) shards.set(id, (b = new Budget(null, null)));
        return b.fetch(new Request(u));
      },
    }),
  } as unknown as DurableObjectNamespace;
  return f;
}

/** A D1 that counts what reaches it (any query, statement or batch). */
function countD1(t: TestWorker) {
  const real = t.env.DB;
  const c = { n: 0, sql: [] as string[] };
  const stmt = (s: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(s, {
      get(target, p) {
        if (p === "bind") return (...a: unknown[]) => stmt(target.bind(...a), sql);
        if (p === "first" || p === "all" || p === "run" || p === "raw")
          return (...a: unknown[]) => {
            c.n++;
            c.sql.push(sql);
            return (target as unknown as Record<string, (...x: unknown[]) => unknown>)[p](...a);
          };
        if (p === "__real") return target;
        const v = Reflect.get(target, p, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  t.env.DB = new Proxy(real, {
    get(target, p) {
      if (p === "prepare") return (sql: string) => stmt(target.prepare(sql), sql);
      if (p === "batch")
        return (ss: D1PreparedStatement[]) => {
          c.n++;
          c.sql.push(`batch${ss.length}`);
          return target.batch(ss.map((s) => (s as unknown as { __real?: D1PreparedStatement }).__real ?? s));
        };
      const v = Reflect.get(target, p, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return c;
}

/** The statements that reached D1, however they were batched. */
const statements = (c: { sql: string[] }) => c.sql.reduce((n, s) => n + Number(/^batch(\d+)$/.exec(s)?.[1] ?? 1), 0);

/** The Cache API as a Map (the harness's is always a miss). */
function fakeCaches() {
  const m = new Map<string, Response>();
  const prev = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = {
    default: {
      match: async (r: Request | string) => m.get(typeof r === "string" ? r : r.url)?.clone(),
      put: async (r: Request | string, res: Response) => void m.set(typeof r === "string" ? r : r.url, res),
      delete: async (r: Request | string) => m.delete(typeof r === "string" ? r : r.url),
    },
  };
  return { m, restore: () => ((globalThis as { caches?: unknown }).caches = prev) };
}

async function setup(over: Record<string, unknown> = {}) {
  resetLeases();
  resetShedding();
  resetRebuilds();
  forgetKnownCredentials();
  const kv = new FakeKV();
  const budget = fakeBudget();
  const t = await testWorker({ PAGES: kv as unknown as KVNamespace, BUDGET: budget.ns, ...over });
  return { t, kv, budget };
}

const withPdf = async (t: TestWorker, id: string) => {
  t.paper(id, ["Ada Lovelace"]);
  t.d1.run("UPDATE papers SET pdf_key = ?1, pdf_size = 8, pdf_sha256 = 'abc' WHERE id = ?2", `pdf/${id}.pdf`, id);
  await t.r2.put(`pdf/${id}.pdf`, "%PDF-1.7");
};

/** Turns a page's copy into the one a deploy before left: made when ASSET_VER was `ver` (with
 *  `ver` null, before copies carried a version), its HTML linking the script and styles by it. */
async function madeBefore(kv: FakeKV, key: string, ver: string | null) {
  const e = kv.m.get(key)!;
  const { v: _now, ...meta } = e.metadata as { a: number; x: string; v?: string };
  const p = await decodePage(e.value, meta);
  const html = new TextDecoder().decode(p.body).replaceAll(`?v=${ASSET_VER}`, `?v=${ver ?? "0"}`);
  const { value } = await encodePage(new Response(html, { status: p.status, headers: p.headers }));
  kv.m.set(key, { value, metadata: ver === null ? meta : { ...meta, v: ver } });
}

/** The version a page links the site's script by. */
const scriptVer = (html: string) => /\/static\/app\.js\?v=(\w+)/.exec(html)?.[1];

const ctx = () => {
  const bg: Promise<unknown>[] = [];
  return { c: { waitUntil: (p: Promise<unknown>) => void bg.push(p), passThroughOnException() {} } as unknown as ExecutionContext, settle: () => Promise.all(bg) };
};

// ---------------------------------------------------------------------------------------------
// the budget

test("a bucket refills at its rate up to its burst, and says when to ask again", () => {
  const b = new Map();
  assert.deepEqual(takeTokens(b, "anon", 10, 20, 15, 0), { granted: 15, retryMs: 0 });
  assert.deepEqual(takeTokens(b, "anon", 10, 20, 10, 0), { granted: 5, retryMs: 0 });
  const no = takeTokens(b, "anon", 10, 20, 1, 0);
  assert.equal(no.granted, 0);
  assert.equal(no.retryMs, 100);
  assert.equal(takeTokens(b, "anon", 10, 20, 10, 500).granted, 5); // half a second: 5 more
  assert.equal(takeTokens(b, "anon", 10, 20, 50, 60_000).granted, 20); // never more than the burst
  assert.equal(takeTokens(b, "log", 10, 20, 1, 0).granted, 1); // classes are apart
});

test("requests go to their region's budget", () => {
  const r = (cf: unknown) => regionOf({ cf } as unknown as Request);
  assert.equal(r({ continent: "NA", longitude: "-122.4" }), "wnam");
  assert.equal(r({ continent: "NA", longitude: "-74.0" }), "enam");
  assert.equal(r({ continent: "EU" }), "weur");
  assert.equal(r({ continent: "AS" }), "apac");
  assert.equal(r(undefined), "enam");
});

test("an isolate asks once for a lease, and after a no stays quiet for a while", async () => {
  resetLeases();
  const f = fakeBudget();
  const env = { BUDGET: f.ns } as never;
  let clock = 1_000_000;
  const now = () => clock;
  // Ten requests at once: one ask, then the lease.
  const all = await Promise.all(Array.from({ length: 10 }, () => admit(env, null, "anon", now)));
  assert.ok(all.every(Boolean));
  assert.ok(f.asks <= 3, `asks ${f.asks}`);
  // Over budget: one ask, then no asks for QUIET_MS however many requests come.
  f.deny = true;
  clock += 2000;
  const asks = f.asks;
  const r = await Promise.all(Array.from({ length: 50 }, () => admit(env, null, "anon", now)));
  assert.ok(r.every((x) => !x));
  assert.equal(f.asks, asks + 1);
  clock += QUIET_MS - 1;
  assert.equal(await admit(env, null, "anon", now), false);
  assert.equal(f.asks, asks + 1);
  // Later, with room again: allowed.
  f.deny = false;
  clock += 2000;
  assert.equal(await admit(env, null, "anon", now), true);
});

test("a request that ends while asking doesn't leave the next ones stuck", async () => {
  resetLeases();
  const f = fakeBudget();
  const get = f.ns.get.bind(f.ns);
  let first = true;
  // The first ask is never answered, as when its visitor has left and Workers dropped the request.
  (f.ns as unknown as { get: unknown }).get = (id: never) => (first ? ((first = false), { fetch: () => new Promise(() => {}) }) : get(id));
  const env = { BUDGET: f.ns } as never;
  void admit(env, null, "anon");
  const t0 = performance.now();
  const r = await Promise.all(Array.from({ length: 5 }, () => admit(env, null, "anon")));
  assert.ok(r.every(Boolean));
  assert.ok(performance.now() - t0 < WAIT_MS * 2, "they wait a moment, then one of them asks");
  assert.ok(f.asks <= 2, `asks ${f.asks}`);
});

test("the Durable Object unreachable: a small allowance per isolate", async () => {
  resetLeases();
  const env = { BUDGET: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("down"); } }) } } as never;
  const clock = 5_000_000;
  const r = [];
  for (let i = 0; i < 5; i++) r.push(await admit(env, null, "anon", () => clock));
  assert.deepEqual(r, [true, true, false, false, false]);
});

test("the gate asks on the first query only, and over budget no query reaches D1", async () => {
  const t = await testWorker();
  t.env.BUDGET = {} as DurableObjectNamespace;
  const c = countD1(t);
  let asks = 0;
  const yes = gateEnv(t.env, null, "anon", async () => (asks++, true));
  await yes.env.DB.prepare("SELECT 1").first();
  await yes.env.DB.batch([yes.env.DB.prepare("SELECT 1"), yes.env.DB.prepare("SELECT 2")]);
  await yes.env.DB.prepare("SELECT 3").all();
  assert.equal(asks, 1);
  assert.equal(c.n, 3);
  const no = gateEnv(t.env, null, "anon", async () => false);
  const errs = await Promise.allSettled([no.env.DB.prepare("SELECT 1").first(), no.env.DB.batch([no.env.DB.prepare("SELECT 1")])]);
  assert.ok(errs.every((e) => e.status === "rejected" && isBudgetDenied(e.reason) && e.reason instanceof BudgetDenied));
  assert.ok(no.gate.denied);
  assert.equal(c.n, 3);
});

// ---------------------------------------------------------------------------------------------
// pre-built pages

test("a signed-out paper page is pre-built in KV and served from it while the budget says no", async () => {
  const caches = fakeCaches();
  try {
    const { t, kv, budget } = await setup();
    t.paper("2026/100", ["Ada Lovelace"]);
    const first = await t.get("/2026/100");
    assert.equal(first.status, 200);
    await t.settle();
    assert.ok(kv.m.has("pg:/2026/100"));
    // A flood: the budget refuses everything, the Cache API is empty (another data center).
    budget.deny = true;
    caches.m.clear();
    resetLeases();
    const c = countD1(t);
    const again = await t.get("/2026/100?utm_source=chatgpt.com");
    assert.equal(again.status, 200);
    assert.match(await again.text(), /Paper 2026\/100/);
    assert.match(again.headers.get("server-timing") ?? "", /kv/);
    // A paper with no copy yet: 503 with retry-after, not a 500.
    t.paper("2026/101", ["Alan Turing"]);
    const none = await t.get("/2026/101");
    assert.equal(none.status, 503);
    assert.ok(Number(none.headers.get("retry-after")) > 0);
    await t.settle();
    assert.equal(c.n, 0, c.sql.join(" | "));
  } finally {
    caches.restore();
  }
});

test("a signed-out PDF is served without D1 from the paper page's copy", async () => {
  const { t, budget } = await setup();
  await withPdf(t, "2026/200");
  assert.equal((await t.get("/2026/200")).status, 200);
  await t.settle();
  budget.deny = true;
  resetLeases();
  const c = countD1(t);
  const pdf = await t.get("/2026/200.pdf");
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(pdf.headers.get("x-comments"), "0");
  assert.equal(await pdf.text(), "%PDF-1.7");
  await t.settle();
  // Reads logging is over its budget too: nothing reached D1.
  assert.equal(c.n, 0, c.sql.join(" | "));
});

test("a new comment is in the pre-built page right after it's posted; the cron picks up writes from outside", async () => {
  const caches = fakeCaches();
  try {
    const { t, kv } = await setup();
    t.paper("2026/300", ["Ada Lovelace"]);
    await t.get("/2026/300");
    await t.settle();
    const page = async () => new TextDecoder().decode((await kvStore(t.env)!.get(`${ORIGIN}/2026/300`))!.body);
    assert.doesNotMatch(await page(), /Lovely result/);
    const me = await t.person();
    const agent = await t.token(me);
    assert.equal((await t.postJson("/api/papers/2026/300/comments", { title: "Note", body: "Lovely result." }, agent)).status, 201);
    await t.settle();
    assert.match(await page(), /Lovely result/);

    // Outside the Worker (the harvest): an event row. The first cron run notes the cursor.
    await refreshFromEvents(t.env, ORIGIN);
    t.d1.run("UPDATE papers SET title = 'A Better Title' WHERE id = '2026/300'");
    t.d1.run("INSERT INTO events (at, type, target) VALUES (?1, 'paper.version', '2026/300')", new Date().toISOString());
    kv.m.set(MISSING_COUNTS, { value: new TextEncoder().encode("{}"), metadata: null });
    const r = await refreshFromEvents(t.env, ORIGIN);
    assert.equal(r.papers, 1);
    assert.match(await page(), /A Better Title/);
    assert.ok(!kv.m.has(MISSING_COUNTS)); // a new version: /missing counts again
    assert.ok(kv.m.has("pg:/2026") && kv.m.has("pg:/")); // its year and the home page made again
  } finally {
    caches.restore();
  }
});

test("a new paper makes the page of the paper before it again, for its link to the newer one", async () => {
  const caches = fakeCaches();
  try {
    const { t, kv } = await setup();
    t.paper("2026/400", ["Ada Lovelace"]);
    t.d1.run("INSERT INTO events (at, type, target) VALUES (?1, 'paper.version', '2026/400')", new Date().toISOString());
    await refreshFromEvents(t.env, ORIGIN); // notes the cursor
    assert.doesNotMatch(await t.text("/2026/400"), /href="\/2026\/401"/);
    await t.settle();
    t.paper("2026/401", ["Ada Lovelace"]);
    t.d1.run("INSERT INTO events (at, type, target) VALUES (?1, 'paper.new', '2026/401')", new Date().toISOString());
    assert.equal((await refreshFromEvents(t.env, ORIGIN)).papers, 2);
    const copy = kv.m.get("pg:/2026/400")!;
    const page = await decodePage(copy.value, copy.metadata as Parameters<typeof decodePage>[1]);
    assert.match(new TextDecoder().decode(page.body), /href="\/2026\/401"/);
  } finally {
    caches.restore();
  }
});

test("a copy older than an hour is still served, and made again in the background", async () => {
  const { t, kv } = await setup();
  t.paper("2026/350", ["Ada Lovelace"]);
  await t.get("/2026/350");
  await t.settle();
  const e = kv.m.get("pg:/2026/350")!;
  (e.metadata as { a: number }).a -= 2 * 3600_000;
  t.d1.run("UPDATE papers SET title = 'Retitled' WHERE id = '2026/350'");
  const r = await t.get("/2026/350");
  assert.doesNotMatch(await r.text(), /Retitled/); // the copy, at once
  await t.settle();
  assert.match(await t.text("/2026/350"), /Retitled/); // made again behind it
});

test("after a deploy changes the script or styles, a page's copy is served once more and made again: one build", async () => {
  const caches = fakeCaches();
  try {
    const { t, kv } = await setup();
    for (const id of ["2026/360", "2026/361", "2026/362"]) {
      t.paper(id, ["Ada Lovelace"]);
      assert.equal(scriptVer(await t.text(`/${id}`)), ASSET_VER);
    }
    await t.settle();
    assert.equal((kv.m.get("pg:/2026/360")!.metadata as { v?: string }).v, ASSET_VER);
    const c = countD1(t);
    // What one build costs: a lone reader of a page whose copy is from the version before.
    await madeBefore(kv, "pg:/2026/361", "1");
    caches.m.clear();
    assert.equal(scriptVer(await t.text("/2026/361")), "1");
    await t.settle();
    const one = statements(c);
    assert.ok(one > 0);
    // Readers at once, as in a flood right after the deploy: each gets the copy there is, and
    // the page is made once.
    await madeBefore(kv, "pg:/2026/360", "1");
    caches.m.clear();
    const puts = kv.puts;
    for (const r of await Promise.all(Array.from({ length: 8 }, () => t.get("/2026/360")))) {
      assert.equal(r.status, 200);
      assert.match(r.headers.get("server-timing") ?? "", /kv|hit/);
      assert.equal(scriptVer(await r.text()), "1");
    }
    await t.settle();
    assert.equal(statements(c), 2 * one, c.sql.join(" | "));
    assert.equal(kv.puts - puts, 1);
    // The next readers, from KV (a data center with no Cache API copy) and then from the Cache
    // API: the new version, and nothing more for D1.
    caches.m.clear();
    for (const from of [/kv/, /hit/]) {
      const next = await t.get("/2026/360");
      assert.match(next.headers.get("server-timing") ?? "", from);
      assert.equal(scriptVer(await next.text()), ASSET_VER);
      await t.settle();
    }
    assert.equal(statements(c), 2 * one, c.sql.join(" | "));
    assert.equal(kv.puts - puts, 1);
    // A copy from before copies carried a version could be from any: made again too.
    await madeBefore(kv, "pg:/2026/362", null);
    caches.m.clear();
    assert.equal(scriptVer(await t.text("/2026/362")), "0");
    await t.settle();
    caches.m.clear();
    assert.equal(scriptVer(await t.text("/2026/362")), ASSET_VER);
    await t.settle();
    assert.equal(statements(c), 3 * one, c.sql.join(" | "));
  } finally {
    caches.restore();
  }
});

test("a deploy leaves copies that link no script or styles (JSON) alone", async () => {
  const { t, kv } = await setup();
  t.paper("2026/370", ["Ada Lovelace"]);
  assert.equal((await t.get("/api/papers/2026/370")).status, 200);
  await t.settle();
  assert.equal((kv.m.get("pg:/api/papers/2026/370")!.metadata as { v?: string }).v, undefined);
  const c = countD1(t);
  const again = await t.get("/api/papers/2026/370");
  assert.match(again.headers.get("server-timing") ?? "", /kv/);
  await t.settle();
  assert.equal(c.n, 0, c.sql.join(" | "));
});

test("the sweep makes copies of papers nobody opened, a year at a time, and carries on next run", async () => {
  const { t, kv } = await setup();
  for (let i = 1; i <= 5; i++) t.paper(`2026/${String(i).padStart(3, "0")}`, ["Ada Lovelace"]);
  t.paper("2025/001", ["Alan Turing"]);
  const one = await sweep(t.env, ORIGIN, 3);
  assert.equal(one.made, 3);
  assert.equal(one.year, 2026);
  const two = await sweep(t.env, ORIGIN, 10);
  assert.equal(two.made, 3); // the other two of 2026, then 2025
  for (const id of ["2026/001", "2026/005", "2025/001"]) assert.ok(kv.m.has(`pg:/${id}`), id);
  assert.equal((await sweep(t.env, ORIGIN, 10)).made, 0); // all fresh
  // Copies from before a deploy changed the script or styles are made again, opened or not.
  await madeBefore(kv, "pg:/2026/003", "1");
  await madeBefore(kv, "pg:/2025/001", null);
  assert.equal((await sweep(t.env, ORIGIN, 10)).made, 2);
  assert.equal(scriptVer(new TextDecoder().decode((await kvStore(t.env)!.get(`${ORIGIN}/2026/003`))!.body)), ASSET_VER);
  assert.equal((await sweep(t.env, ORIGIN, 10)).made, 0);
});

test("query parameters don't make pre-built copies (a flood of made-up ones can't fill KV)", async () => {
  const { t, kv } = await setup();
  t.paper("2026/400", ["Ada Lovelace"]);
  await t.get("/2026/400?page=7");
  await t.get("/2026?x=1");
  await t.get("/?days=7");
  await t.settle();
  assert.deepEqual([...kv.m.keys()].filter((k) => k.startsWith("pg:")), []);
  await t.get("/2026");
  await t.get("/api/papers/2026/400");
  await t.settle();
  assert.ok(kv.m.has("pg:/2026") && kv.m.has("pg:/api/papers/2026/400"));
});

test("/missing counts are kept for a while instead of scanning every paper on each view", async () => {
  const { t } = await setup();
  t.paper("2026/500", ["Ada Lovelace"]);
  const c = countD1(t);
  const a = await (await t.get("/api/missing?status=missing")).json();
  const b = await (await t.get("/api/missing?status=missing&year=2026")).json();
  assert.equal((a as { counts: { missing: number } }).counts.missing, 1);
  assert.equal((b as { counts: { missing: number } }).counts.missing, 1);
  assert.equal(c.sql.filter((s) => /GROUP BY year/.test(s)).length, 1);
});

// ---------------------------------------------------------------------------------------------
// who skips the budget

test("logged-in people and agents skip the budget; a made-up cookie is a signed-out visitor", async () => {
  const caches = fakeCaches();
  try {
    const { t, budget } = await setup();
    t.paper("2026/600", ["Ada Lovelace"]);
    const me = await t.person();
    const agent = await t.token(me);
    // Seen once (confirmed by D1, within the small "verify" budget), then remembered.
    assert.equal((await t.get("/2026/600", me)).status, 200);
    assert.equal((await t.get("/api/me", agent)).status, 200);
    budget.deny = true;
    resetLeases();
    const asks = budget.asks;
    assert.equal((await t.get("/2026/600", me)).status, 200);
    assert.equal((await t.form("/2026/600/comments", { body: "Still here." }, me)).status, 303);
    assert.equal((await t.postJson("/api/papers/2026/600/comments", { title: "Also", body: "Me too." }, agent)).status, 201);
    assert.equal(budget.asks, asks); // no budget asked
    await t.settle();
    // A made-up session cookie, over the budget: the shared signed-out page; a write: 503.
    const fake = { id: "nobody", cookie: "__Host-oc_session=made-up" };
    const page = await t.get("/2026/600", fake);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("server-timing") ?? "", /kv|hit/);
    assert.equal((await t.form("/2026/600/comments", { body: "x" }, fake)).status, 503);
  } finally {
    caches.restore();
  }
});

test("a credential is the session cookie or the bearer token", () => {
  const r = (h: Record<string, string>) => credentialOf(new Request("https://x.test/", { headers: h }));
  assert.equal(r({ cookie: "a=1; __Host-oc_session=abc; b=2" }), "abc");
  assert.equal(r({ authorization: "Bearer oct_123" }), "oct_123");
  assert.equal(r({ cookie: "a=1" }), null);
});

test("each logged-in credential has its own rate limit", async () => {
  let n = 0;
  const { t } = await setup({ MEMBER_LIMITER: { limit: async () => ({ success: ++n <= 2 }) } });
  const me = await t.person();
  assert.equal((await t.get("/account", me)).status, 200);
  assert.equal((await t.get("/account", me)).status, 200);
  const third = await t.get("/account", me);
  assert.equal(third.status, 429);
  assert.ok(third.headers.get("retry-after"));
});

// ---------------------------------------------------------------------------------------------
// log-in buttons

const oauth = { GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "s", ORCID_CLIENT_ID: "APP-1", ORCID_CLIENT_SECRET: "s" };

test("log-in buttons are forms (crawlers don't follow them); old /auth links go to the log-in page", async () => {
  const t = await testWorker(oauth);
  t.paper("2026/700", ["Ada Lovelace"]);
  for (const path of ["/account", "/account?next=/2026/700/authors/claim", "/2026/700"]) {
    const html = await t.text(path);
    assert.doesNotMatch(html, /href="\/auth\/(github|google|orcid)/, path);
    assert.match(html, /<form class="provider-form" method="post" action="\/auth\/github"><input type="hidden" name="next"/, path);
  }
  assert.match(await t.text("/account?next=/2026/700/authors/claim"), /name="next" value="\/2026\/700\/authors\/claim"/);
  // An old link (an email, a bookmark, a crawler): the log-in page, keeping where it was headed.
  const old = await t.get("/auth/orcid?next=%2F2026%2F700%2Fauthors%2Fclaim");
  assert.equal(old.status, 303);
  assert.equal(old.headers.get("location"), "/account?next=%2F2026%2F700%2Fauthors%2Fclaim");
  assert.equal(old.headers.get("x-robots-tag"), "noindex");
  assert.equal((await t.get("/auth/github")).headers.get("location"), "/account");
  assert.equal((await t.get("/auth/github?link=1&next=/account")).headers.get("location"), "/account?next=%2Faccount");
  // The button: a POST from our own pages starts the sign-in, keeping `next`.
  const go = await t.form("/auth/github", { next: "/2026/700" });
  assert.equal(go.status, 303);
  assert.match(go.headers.get("location")!, /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  assert.ok(go.headers.getSetCookie().some((c) => c.startsWith("__Host-oc_oauth=")));
  // From another site: refused.
  const cross = await t.fetch("/auth/github", { method: "POST", body: new URLSearchParams({ next: "/" }), headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(cross.status, 403);
});

test("a signed-in person's Connect buttons are forms with link=1; an agent's approve page still asks them to log in", async () => {
  const t = await testWorker(oauth);
  const me = await t.person();
  const acct = await t.text("/account/login", me);
  assert.match(acct, /<form class="provider-form" method="post" action="\/auth\/github"><input type="hidden" name="link" value="1"><input type="hidden" name="next" value="\/account\/login">/);
  // Connecting from the account page (link=1, same origin) starts the provider's flow.
  const go = await t.fetch("/auth/github", {
    method: "POST",
    who: me,
    body: new URLSearchParams({ link: "1", next: "/account/login" }),
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
  });
  assert.match(go.headers.get("location")!, /^https:\/\/github\.com\//);
  // The agent approve flow: signed out, /connect goes to the log-in page, which has the forms.
  const connect = await t.get("/connect?code=ABCD-EFGH");
  assert.equal(connect.status, 303);
  const login = connect.headers.get("location")!;
  assert.match(login, /^\/account\?next=%2Fconnect/);
  assert.match(await t.text(login), /action="\/auth\/github"><input type="hidden" name="next" value="\/connect\?code=ABCD-EFGH">/);
});

test("the Cache API copy is short with pre-built copies behind it", () => {
  assert.ok(L1_MS <= 30_000);
});

// keep the default export referenced (the Worker module loads with the Budget class exported)
test("the Worker exports the Budget class for its Durable Object binding", async () => {
  const m = await import("../src/index");
  assert.equal(typeof (m as unknown as { Budget: unknown }).Budget, "function");
  assert.equal(typeof worker.fetch, "function");
  void ctx;
});

test("a page's copy goes out with today's security headers, not those it was made with", async () => {
  const old = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=120", "content-security-policy": "form-action 'self'" };
  const { value } = await encodePage(new Response("<p>hi</p>", { headers: old }));
  const p = await decodePage(value, { a: 0, x: "", v: ASSET_VER });
  const h = new Headers(p.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(h.get(k), v); // once each, not joined
  assert.equal(h.get("cache-control"), "public, max-age=120");
  assert.equal(p.outdated, undefined);

  // Anything that isn't a page keeps its own headers.
  const json = await encodePage(new Response("{}", { headers: { "content-type": "application/json" } }));
  const j = await decodePage(json.value, { a: 0, x: "" });
  assert.equal(new Headers(j.headers).get("content-security-policy"), null);
});
