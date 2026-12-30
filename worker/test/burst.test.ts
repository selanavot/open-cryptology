// Staying up under bursts (burst.ts): a page's queries as one D1 batch, the edge copy of a
// signed-out paper page, and 503s instead of 500s when D1 is overloaded. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, testWorker } from "./harness";
import { BREAK_MS, FRESH_MS, L1_MS, REMAKE_GAP_MS, coalesced, isOverloaded, noteOverload, pageCached, pageKey, resetRebuilds, resetShedding, shedding, type PageStore, type StoredPage } from "../src/burst";

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window";
const EXPORT = "D1_ERROR: Currently processing a long-running export.";

/** A FakeD1 that counts the round trips it is sent (a batch is one). */
function counted(d1: FakeD1 = new FakeD1()) {
  const calls: string[] = [];
  let fail: string | null = null;
  const check = (what: string) => {
    calls.push(what);
    if (fail) throw new Error(fail);
  };
  const stmt = (s: ReturnType<FakeD1["prepare"]>): unknown =>
    new Proxy(s, {
      get(t, p) {
        if (p === "bind") return (...a: unknown[]) => stmt(t.bind(...a));
        if (p === "first" || p === "all" || p === "run" || p === "raw")
          return async (...a: unknown[]) => {
            check(String(p));
            return (t as unknown as Record<string, (...x: unknown[]) => unknown>)[p](...a);
          };
        if (p === "real") return t;
        return Reflect.get(t, p, t);
      },
    });
  const db = {
    prepare: (sql: string) => stmt(d1.prepare(sql)),
    batch: async (ss: unknown[]) => {
      check(`batch${ss.length}`);
      return d1.batch(ss.map((s) => (s as { real?: unknown }).real ?? s) as never);
    },
    exec: (sql: string) => d1.exec(sql),
  };
  return { d1, db: db as unknown as D1Database, calls, failWith: (m: string | null) => void (fail = m) };
}

/** Enough of the Cache API: a Map of responses. */
function fakeCache() {
  const m = new Map<string, Response>();
  const cache = {
    match: async (r: Request) => m.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => void m.set(r.url, res),
    delete: async (r: Request) => m.delete(r.url),
  };
  return { m, cache: cache as unknown as Cache };
}

const ctx = () => {
  const bg: Promise<unknown>[] = [];
  return { c: { waitUntil: (p: Promise<unknown>) => void bg.push(p), passThroughOnException() {} } as unknown as ExecutionContext, settle: () => Promise.all(bg) };
};

test("overload errors are told apart from other D1 errors", () => {
  assert.ok(isOverloaded(new Error(OVERLOAD)));
  assert.ok(isOverloaded(new Error("D1_ERROR: D1 DB is overloaded. Too many requests queued.")));
  assert.ok(isOverloaded(new Error(EXPORT))); // the nightly backup
  assert.ok(isOverloaded(Object.assign(new Error("x"), { overloaded: true })));
  assert.ok(!isOverloaded(new Error("D1_ERROR: no such table: scans")));
});

test("queries made together go to D1 as one batch, with each caller's own result", async () => {
  const { d1, db, calls } = counted();
  d1.run("CREATE TABLE t (k TEXT, v INTEGER)");
  d1.run("INSERT INTO t VALUES ('a', 1), ('b', 2)");
  const c = coalesced(db);
  const [one, col, none, all, [x, y]] = await Promise.all([
    c.prepare("SELECT * FROM t WHERE k = ?1").bind("a").first<{ k: string; v: number }>(),
    c.prepare("SELECT v FROM t WHERE k = ?1").bind("b").first<number>("v"),
    c.prepare("SELECT * FROM t WHERE k = 'zz'").first(),
    c.prepare("SELECT k FROM t ORDER BY k").all<{ k: string }>(),
    c.batch([c.prepare("SELECT count(*) AS n FROM t"), c.prepare("SELECT max(v) AS m FROM t")]),
  ]);
  assert.deepEqual(calls, ["batch6"]);
  assert.deepEqual({ ...one }, { k: "a", v: 1 });
  assert.equal(col, 2);
  assert.equal(none, null);
  assert.deepEqual(all.results.map((r) => r.k), ["a", "b"]);
  assert.equal((x.results[0] as { n: number }).n, 2);
  assert.equal((y.results[0] as { m: number }).m, 2);
  // one on its own goes as itself
  calls.length = 0;
  assert.equal(await c.prepare("SELECT v FROM t WHERE k = 'a'").first("v"), 1);
  assert.deepEqual(calls, ["first"]);
});

test("one bad query fails only its caller; an overload fails all, with no retries", async () => {
  const { d1, db, calls, failWith } = counted();
  d1.run("CREATE TABLE t (v INTEGER)");
  const c = coalesced(db);
  const [good, bad] = await Promise.allSettled([c.prepare("SELECT 1 AS one").first("one"), c.prepare("SELECT * FROM missing").all()]);
  assert.deepEqual(good, { status: "fulfilled", value: 1 });
  assert.equal(bad.status, "rejected");
  assert.deepEqual(calls, ["batch2", "first", "all"]);
  calls.length = 0;
  failWith(OVERLOAD);
  const r = await Promise.allSettled([c.prepare("SELECT 1").first(), c.prepare("SELECT 2").all()]);
  assert.ok(r.every((x) => x.status === "rejected" && isOverloaded(x.reason)));
  assert.deepEqual(calls, ["batch2"]);
});

test("a paper page with comments takes at most 4 round trips to D1", async () => {
  const t = await testWorker();
  t.paper("2026/100", ["Ada Lovelace"]);
  const agent = await t.token(await t.person());
  assert.equal((await t.postJson("/api/papers/2026/100/comments", { title: "Note", body: "Nice, see @x." }, agent)).status, 201);
  await t.settle();
  const { db, calls } = counted(t.d1);
  t.env.DB = db;
  const res = await t.get("/2026/100");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Nice, see/);
  await t.settle();
  assert.ok(calls.length <= 4, calls.join(" "));
});

test("only signed-out views without an action's result share a copy; tracking parameters don't split it", () => {
  const u = (p: string) => new URL(`https://opencryptology.org${p}`);
  const get = (h: Record<string, string> = {}) => new Request("https://opencryptology.org/2026/1", { headers: h });
  assert.equal(pageKey(get(), u("/2026/1?utm_source=chatgpt.com")), "https://opencryptology.org/2026/1");
  assert.equal(pageKey(get(), u("/2026/1?show=issues&page=2&x=1")), "https://opencryptology.org/2026/1?page=2&show=issues");
  assert.equal(pageKey(get({ cookie: "a=1; __Host-oc_session=abc" }), u("/2026/1")), null);
  for (const q of ["upload=live", "comment=empty", "scan=asked&bot=b"]) assert.equal(pageKey(get(), u(`/2026/1?${q}`)), null, q);
  assert.equal(pageKey(new Request("https://opencryptology.org/2026/1", { method: "POST" }), u("/2026/1")), null);
});

test("a path starting with a double slash still gets a key on our own host", () => {
  const u = (p: string) => new URL(`https://opencryptology.org${p}`);
  const req = new Request("https://opencryptology.org/");
  assert.equal(pageKey(req, u("//")), "https://opencryptology.org//");
  assert.equal(pageKey(req, u("//example.com/x")), "https://opencryptology.org//example.com/x");
});

test("the copy is served for a minute, made again after, and kept for when D1 is overloaded", async () => {
  resetShedding();
  const { cache, m } = fakeCache();
  const env = (await testWorker()).env;
  const key = "https://opencryptology.org/2026/1";
  let clock = 1_000_000;
  let made = 0;
  let mode: "ok" | "overload" | "bug" = "ok";
  const make = async () => {
    made++;
    if (mode === "overload") throw new Error(OVERLOAD);
    if (mode === "bug") throw new Error("a bug");
    return new Response(`v${made}`, { headers: { "cache-control": "public, max-age=600", "content-type": "text/html" } });
  };
  const view = async () => {
    const x = ctx();
    const r = await pageCached(env, x.c, key, "/2026/1", make, cache, () => clock);
    await x.settle();
    return { status: r.status, body: await r.text(), cc: r.headers.get("cache-control"), timing: r.headers.get("server-timing"), retry: r.headers.get("retry-after") };
  };
  assert.deepEqual(await view(), { status: 200, body: "v1", cc: "public, max-age=600", timing: null, retry: null });
  clock += FRESH_MS - 1;
  assert.deepEqual(await view(), { status: 200, body: "v1", cc: "public, max-age=600", timing: "cache;desc=hit", retry: null });
  assert.equal(made, 1);
  clock += 2;
  assert.equal((await view()).body, "v2");
  // overloaded: the last copy, even a stale one, and nothing goes to D1 for BREAK_MS
  clock += FRESH_MS;
  mode = "overload";
  assert.deepEqual(await view(), { status: 200, body: "v2", cc: "public, max-age=600", timing: "cache;desc=stale", retry: null });
  assert.equal(made, 3);
  assert.ok(shedding(clock));
  assert.equal((await view()).timing, "cache;desc=stale");
  assert.equal(made, 3);
  // no copy at all: a short 503 to retry
  m.clear();
  const busy = await view();
  assert.equal(busy.status, 503);
  assert.equal(busy.retry, "30");
  assert.equal(busy.cc, "no-store");
  assert.equal(made, 3);
  // after the break, pages are made again; other errors are not hidden
  clock += BREAK_MS;
  mode = "bug";
  await assert.rejects(view(), /a bug/);
  mode = "ok";
  assert.equal((await view()).status, 200);
  resetShedding();
});

test("a copy from before a deploy: one remake, tried again after a gap if the budget said no, none while D1 is overloaded", async () => {
  resetShedding();
  resetRebuilds();
  const { cache } = fakeCache();
  const env = (await testWorker()).env;
  const key = "https://opencryptology.org/2026/2";
  const body = (s: string) => new TextEncoder().encode(s);
  // A store of one page; like KV's, its put skips a body with the digest it is told is unchanged.
  let copy: StoredPage = { status: 200, headers: [["content-type", "text/html"]], body: body("old"), at: 0, hash: "old", outdated: true };
  const puts: Array<string | undefined> = [];
  const store: PageStore = {
    get: async () => copy,
    put: async (_k, res, at, unchangedFrom) => {
      const text = await res.text();
      puts.push(unchangedFrom);
      if (unchangedFrom !== text) copy = { status: 200, headers: [["content-type", "text/html"]], body: body(text), at, hash: text };
    },
    drop: async () => {},
  };
  let clock = 1_000_000;
  let made = 0;
  let denied = false;
  const make = async () => (made++, new Response("new", { headers: { "content-type": "text/html" } }));
  const view = async () => {
    const x = ctx();
    const r = await pageCached(env, x.c, key, "/2026/2", make, cache, () => clock, { store, denied: () => denied });
    await x.settle();
    return r.text();
  };
  // D1 overloaded a moment ago: the copy, and no build.
  noteOverload(clock);
  assert.equal(await view(), "old");
  assert.equal(made, 0);
  clock += BREAK_MS + L1_MS;
  // The budget says no: still the copy; this isolate tries again only after the gap.
  denied = true;
  assert.equal(await view(), "old");
  assert.equal(made, 1);
  denied = false;
  clock += L1_MS;
  assert.equal(await view(), "old");
  assert.equal(made, 1);
  clock += REMAKE_GAP_MS;
  assert.equal(await view(), "old");
  assert.equal(made, 2);
  assert.deepEqual(puts, [undefined]); // written whatever its digest, to carry the new version
  assert.equal(copy.outdated, undefined);
  // Made again: served from then on, with no more builds.
  clock += L1_MS + REMAKE_GAP_MS;
  assert.equal(await view(), "new");
  assert.equal(made, 2);
  resetRebuilds();
});

test("pages marked no-store (a bot run in progress) and errors are not kept", async () => {
  resetShedding();
  const { cache, m } = fakeCache();
  const env = (await testWorker()).env;
  for (const [status, cc] of [[200, "no-store"], [500, "no-store"], [303, "no-store"]] as const) {
    const x = ctx();
    await pageCached(env, x.c, "https://opencryptology.org/2026/1", "/2026/1", async () => new Response("x", { status, headers: { "cache-control": cc } }), cache);
    await x.settle();
  }
  assert.equal(m.size, 0);
});

test("signed-out visitors see a new comment within a minute; its poster and signed-in people at once", async () => {
  resetShedding();
  const { cache, m } = fakeCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  try {
    const t = await testWorker();
    t.paper("2026/100", ["Ada Lovelace"]);
    assert.doesNotMatch(await t.text("/2026/100"), /A fresh finding/);
    await t.settle();
    assert.equal(m.size, 1);
    const reader = await t.person();
    const agent = await t.token(reader);
    assert.equal((await t.postJson("/api/papers/2026/100/comments", { title: "A fresh finding", body: "Theorem 2 needs q prime." }, agent)).status, 201);
    assert.match(await t.text("/2026/100", reader), /A fresh finding/); // signed in: made fresh
    const cached = await t.get("/2026/100");
    assert.equal(cached.headers.get("server-timing")?.startsWith("cache;desc=hit"), true);
    assert.doesNotMatch(await cached.text(), /A fresh finding/);
    // a minute on, the copy is made again
    const [k, old] = [...m][0];
    const aged = new Response(old.body, old);
    aged.headers.set("x-oc-made-at", String(Date.now() - FRESH_MS - 1));
    m.set(k, aged);
    assert.match(await t.text("/2026/100?utm_source=chatgpt.com"), /A fresh finding/);
  } finally {
    (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  }
});

test("D1 overloaded: any page answers 503 with retry-after, not 500, and reads logging pauses", async () => {
  resetShedding();
  const t = await testWorker();
  t.paper("2026/100", ["Ada Lovelace"]);
  t.d1.run("UPDATE papers SET pdf_key = 'pdf/2026/100.pdf'");
  await t.r2.put("pdf/2026/100.pdf", "%PDF-1.7");
  const { db, calls, failWith } = counted(t.d1);
  t.env.DB = db;
  failWith(OVERLOAD);
  for (const p of ["/2026/100", "/missing", "/api/papers/2026/100"]) {
    const r = await t.get(p);
    assert.equal(r.status, 503, p);
    assert.equal(r.headers.get("retry-after"), "30", p);
  }
  assert.ok(shedding());
  // while shedding, a signed-out paper page with no copy doesn't reach D1, and nor do reads
  calls.length = 0;
  failWith(null);
  const r = await t.get("/2026/100.pdf", undefined, { "user-agent": "Claude-User", "cf-connecting-ip": "198.51.100.1" });
  await t.settle();
  assert.equal((await t.get("/2026/100")).status, 503);
  assert.equal(r.status, 200);
  assert.ok(!calls.some((c) => c === "run"), calls.join(" "));
  // and once the break is over, reads are logged again
  resetShedding();
  await t.get("/2026/100.pdf", undefined, { "user-agent": "Claude-User", "cf-connecting-ip": "198.51.100.1" });
  await t.settle();
  assert.equal(t.d1.rows("SELECT * FROM read_events").length, 1);
  resetShedding();
  noteOverload(0);
  assert.ok(!shedding());
});

test("D1 overloaded: the APIs that answer their own errors, and search, say busy too; other failures stay a 500", async () => {
  const t = await testWorker();
  t.paper("2026/100", ["Ada Lovelace"]);
  const { db, failWith } = counted(t.d1);
  t.env.DB = db;
  const bearer = { authorization: "Bearer oct_test" };
  try {
    for (const [p, headers] of [["/api/papers/2026/100/comments", {}], ["/api/me", bearer], ["/api/search?q=lattice", {}], ["/search?q=lattice", {}]] as const) {
      resetShedding();
      failWith(OVERLOAD);
      const r = await t.get(p, undefined, headers);
      assert.equal(r.status, 503, p);
      assert.equal(r.headers.get("retry-after"), "30", p);
      if (p.startsWith("/api/")) assert.equal(((await r.json()) as { error: string }).error, "busy", p);
    }
    failWith("D1_ERROR: no such table: comments");
    const r = await t.get("/api/papers/2026/100/comments");
    assert.equal(r.status, 500);
    assert.equal(((await r.json()) as { error: string }).error, "server_error");
  } finally {
    resetShedding();
  }
});

test("an overloaded D1 in a cached page with a copy: the copy", async () => {
  resetShedding();
  const { cache } = fakeCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  try {
    const t = await testWorker();
    t.paper("2026/100", ["Ada Lovelace"]);
    const { db, failWith } = counted(t.d1);
    t.env.DB = db;
    await t.get("/2026/100");
    await t.settle();
    failWith(OVERLOAD);
    assert.equal((await t.get("/2026/100?utm_source=x")).status, 200); // the plain page's copy, no D1 needed
    assert.equal((await t.get("/2026/100?page=2")).status, 503); // another key, no copy yet
  } finally {
    (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
    resetShedding();
  }
});

test("the nightly backup's export locks D1: the saved copy, else 503 with retry-after", async () => {
  resetShedding();
  const { cache } = fakeCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  try {
    const t = await testWorker();
    t.paper("2026/100", ["Ada Lovelace"]);
    const { db, failWith } = counted(t.d1);
    t.env.DB = db;
    await t.get("/2026/100");
    await t.settle();
    failWith(EXPORT);
    assert.equal((await t.get("/2026/100")).status, 200);
    for (const p of ["/2026/100/authors/1", "/comments/1", "/api/papers/2026/100"]) {
      const r = await t.get(p);
      assert.equal(r.status, 503, p);
      assert.equal(r.headers.get("retry-after"), "30", p);
    }
  } finally {
    (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
    resetShedding();
  }
});
