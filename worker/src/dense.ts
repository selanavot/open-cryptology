// Meaning-based list for longer queries: papers whose title and abstract embed close to the query
// (bge-base-en-v1.5 on Workers AI, vectors in Vectorize). Offline on the eval sets it lifted
// passage-style queries (R@10 .87 -> .91, MRR .60 -> .67) and left review queries level, but only
// from 4 content terms up: short queries are names and topics, which the word lists rank better.
// Without the AI / VECTORIZE bindings (tests, local dev) the list is empty and search ranks as before.
import { STOP, type Env, type Term } from "./db";

const MODEL = "@cf/baai/bge-base-en-v1.5";
/** The model's query instruction (BGE v1.5): papers are embedded without it. */
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
export const DENSE_MIN_TERMS = 4;
const TOP_K = 100;
/** A search never waits longer than this for the list; it ranks without it instead. */
const DENSE_TIMEOUT_MS = 400;
/** A query's list is kept in the colo's cache this long: 40% of searches repeat a query of the
 *  last 3 days and 17% are later pages of one, and new papers get vectors hourly. */
const CACHE_SECONDS = 6 * 3600;
/** The cache key's site: the Cache API keys by URL (and does nothing off the zone, as in tests). */
const CACHE_ORIGIN = "https://opencryptology.org/__cache/dense/";

/** Terms that carry meaning: not column-restricted, and not a lone stopword. */
export const contentTerms = (ts: Term[]): number =>
  ts.filter((t) => !t.col && (t.quoted || t.text.includes(" ") || !STOP.has(t.text.toLowerCase()))).length;

/** What gets embedded for a query: operators and quotes out. */
export const denseQueryText = (q: string): string =>
  q.replace(/\b(title|authors?|abstract):/gi, "").replace(/"/g, "").replace(/\s+/g, " ").trim();

/** A paper's embedded text, the same as the eval's: "Title. Abstract", at most 4000 characters
 *  (the model reads the first 512 tokens). */
export const paperText = (title: string, abstract: string | null): string => `${title}. ${abstract ?? ""}`.slice(0, 4000);

async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const r = (await env.AI!.run(MODEL, { text: texts, pooling: "cls" })) as { data?: number[][] };
  return r.data ?? [];
}

/** Paper ids nearest the query, best first; [] for short queries, without the bindings, or on
 *  any failure or delay (search must not depend on it). `parts` gets the ms of each step. */
export async function denseList(env: Env, q: string, ts: Term[], parts: { ran?: boolean; ai?: number; vec?: number; cached?: boolean } = {}): Promise<string[]> {
  if (!env.AI || !env.VECTORIZE || contentTerms(ts) < DENSE_MIN_TERMS) return [];
  const text = denseQueryText(q);
  if (!text) return [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  parts.ran = true;
  const key = new Request(CACHE_ORIGIN + encodeURIComponent(`${MODEL} ${TOP_K} ${text}`));
  try {
    const run = (async () => {
      const t0 = Date.now();
      const hit = await caches.default.match(key).catch(() => undefined);
      if (hit) {
        parts.cached = true;
        parts.ai = parts.vec = 0;
        return (await hit.json()) as string[];
      }
      const [v] = await embed(env, [QUERY_PREFIX + text]);
      parts.ai = Date.now() - t0;
      if (!v) return [];
      const r = await env.VECTORIZE!.query(v, { topK: TOP_K });
      parts.vec = Date.now() - t0 - parts.ai;
      const ids = r.matches.map((m) => m.id);
      // not awaited: the search goes on to its second round meanwhile
      caches.default
        .put(key, new Response(JSON.stringify(ids), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${CACHE_SECONDS}` } }))
        .catch(() => {});
      return ids;
    })();
    const late = new Promise<string[]>((res) => (timer = setTimeout(() => res([]), DENSE_TIMEOUT_MS)));
    return await Promise.race([run, late]);
  } catch (e) {
    console.warn("dense list failed", String(e));
    return [];
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const CURSOR = "dense_cursor"; // meta key: "updated|id" of the last paper embedded
/** Where the first fill (offline, same model and text, 2026-12-08) stopped: the sync goes on from here. */
const FILLED_UP_TO = "2026-12-08T04:08:37Z|2026/1689";
const SYNC_BATCH = 100; // papers per AI call (the model's batch limit)
const SYNC_ROUNDS = 5; // AI calls per cron run at most

/** Embed papers new or changed since the last run (by their OAI datestamp) into Vectorize. Run
 *  from the hourly cron: a few papers a day, 500 at most per run. */
export async function syncVectors(env: Env): Promise<number> {
  if (!env.AI || !env.VECTORIZE) return 0;
  const cur = (await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(CURSOR).first<string>("value")) ?? FILLED_UP_TO;
  let [u, id] = [cur.slice(0, cur.lastIndexOf("|")), cur.slice(cur.lastIndexOf("|") + 1)];
  let n = 0;
  for (let round = 0; round < SYNC_ROUNDS; round++) {
    const { results } = await env.DB.prepare(
      `SELECT id, title, abstract, updated FROM papers
        WHERE (updated, id) > (?1, ?2) ORDER BY updated, id LIMIT ${SYNC_BATCH}`,
    )
      .bind(u, id)
      .all<{ id: string; title: string; abstract: string | null; updated: string }>();
    if (!results.length) break;
    const todo = results.filter((r) => r.title || r.abstract);
    if (todo.length) {
      const vs = await embed(env, todo.map((r) => paperText(r.title, r.abstract)));
      if (vs.length !== todo.length) throw new Error(`embedded ${vs.length} of ${todo.length}`);
      await env.VECTORIZE.upsert(todo.map((r, i) => ({ id: r.id, values: vs[i] })));
    }
    const last = results[results.length - 1];
    [u, id] = [last.updated, last.id];
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .bind(CURSOR, `${u}|${id}`)
      .run();
    n += todo.length;
    if (results.length < SYNC_BATCH) break;
  }
  return n;
}
