import type { Env } from "./db";
import { textPageIds } from "./fulltext";
import { HUB_PATHS } from "./seo";

// IndexNow (https://www.indexnow.org): tell Bing (which also feeds ChatGPT search, Copilot and
// DuckDuckGo), Yandex, Naver, Seznam and others which pages changed, instead of waiting for them
// to recrawl the sitemap. Runs from the Worker cron (every 4 h, after the GitHub Actions harvest
// has written new metadata). Off unless the INDEXNOW_KEY secret is set; the key is also served at
// /<key>.txt, which is how IndexNow checks that we own the host.
//
// What counts as changed since the last run, tracked in `meta`:
//   - new papers: rowid above indexnow_rowid (late-approved papers arrive with an old `updated`,
//     so `updated` alone would miss them; a harvest upsert keeps an existing row's rowid);
//   - metadata edits on ePrint: `updated` above indexnow_updated;
//   - new PDFs: versions.added_at above indexnow_at.
// The first run only records the watermarks: the sitemap covers everything older.
//
// Text pages (/YYYY/NNN/text) have their own watermark, indexnow_text: the latest extracted_at
// (TEXT database) already sent. Their first run sends every text page and the hub pages, since no
// engine had seen them or their sitemap when they went live.

// IndexNow's shared endpoint, then engines' own: one accepted request reaches all of them. The
// shared endpoint answered 429 ("too many requests") to every run from this Worker for weeks, so
// a 429 or a 5xx moves on to the next endpoint.
const ENDPOINTS = ["https://api.indexnow.org/indexnow", "https://www.bing.com/indexnow", "https://yandex.com/indexnow"];
const MAX_URLS = 10_000; // IndexNow's limit per request
const KEY_RE = /^[A-Za-z0-9-]{8,128}$/;

export const indexNowKey = (env: Env): string | null =>
  env.INDEXNOW_KEY && KEY_RE.test(env.INDEXNOW_KEY) ? env.INDEXNOW_KEY : null;

/** GET /<key>.txt: the key file IndexNow fetches to verify the host. */
export function indexNowKeyFile(env: Env, path: string): Response | null {
  const key = indexNowKey(env);
  if (!key || path !== `/${key}.txt`) return null;
  return new Response(key, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" } });
}

const KEYS = ["indexnow_rowid", "indexnow_updated", "indexnow_at"] as const;

/** POST the URLs, at most MAX_URLS a request, to the first endpoint that accepts them (the ones
 *  after it are tried when one answers 429 or 5xx). Throws when a request is accepted by none, or
 *  refused for another reason: the caller then keeps its watermarks, so the next run retries. */
async function send(origin: string, key: string, urlList: string[]): Promise<{ status: number; via: string }> {
  const host = new URL(origin).host;
  let at = 0; // the endpoint in use: a later request starts with the one that took the last
  let status = 0;
  for (let i = 0; i < urlList.length; i += MAX_URLS) {
    const body = JSON.stringify({ host, key, keyLocation: `${origin}/${key}.txt`, urlList: urlList.slice(i, i + MAX_URLS) });
    const refused: string[] = [];
    for (; ; at++) {
      if (at >= ENDPOINTS.length) throw new Error(`IndexNow: no endpoint took the request (${refused.join("; ")})`);
      const res = await fetch(ENDPOINTS[at], { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body });
      // 200 OK / 202 Accepted (key check pending); Bing has also answered 203. Any 2xx took it.
      if (res.status >= 200 && res.status < 300) {
        status = res.status;
        break;
      }
      const said = `${new URL(ENDPOINTS[at]).host} answered ${res.status}: ${(await res.text()).slice(0, 200)}`;
      if (res.status !== 429 && res.status < 500) throw new Error(`IndexNow: ${said}`);
      refused.push(said);
    }
  }
  return { status, via: new URL(ENDPOINTS[at]).host };
}

/** Paper pages, then text pages. Either may fail without stopping the other. */
export async function pingIndexNow(env: Env): Promise<Record<string, unknown>> {
  const key = indexNowKey(env);
  if (!key || !env.SITE_URL) return { skipped: "INDEXNOW_KEY or SITE_URL not set" };
  const origin = env.SITE_URL.replace(/\/$/, "");
  const attempt = (what: string, f: () => Promise<Record<string, unknown>>) =>
    f().catch((e) => {
      console.error(`indexnow ${what} failed`, e instanceof Error ? e.stack : String(e));
      return { error: e instanceof Error ? e.message : String(e) };
    });
  const papers = await attempt("papers", () => pingPapers(env, origin, key));
  const text = await attempt("text", () => pingText(env, origin, key));
  return { papers, text };
}

const TEXT_KEY = "indexnow_text";

async function pingText(env: Env, origin: string, key: string): Promise<Record<string, unknown>> {
  const pages = await textPageIds(env);
  if (!pages.length) return { sent: 0 };
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(TEXT_KEY).first<{ value: string }>();
  const since = row?.value ?? null;
  const fresh = since === null ? pages : pages.filter((p) => (p.mod ?? "") > since);
  if (!fresh.length) return { sent: 0 };
  const urlList = [...(since === null ? HUB_PATHS.map((path) => `${origin}${path}`) : []), ...fresh.map((p) => `${origin}/${p.id}/text`)];
  const took = await send(origin, key, urlList);
  const latest = pages.reduce((m, p) => ((p.mod ?? "") > m ? p.mod! : m), since ?? "");
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(TEXT_KEY, latest).run();
  return { sent: urlList.length, ...took, first: since === null };
}

async function pingPapers(env: Env, origin: string, key: string): Promise<Record<string, unknown>> {

  const rows = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN (?1, ?2, ?3)")
    .bind(...KEYS)
    .all<{ key: string; value: string }>();
  const meta = Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));
  const startedAt = new Date().toISOString();
  const [maxRow, maxUpd] = await env.DB.batch([
    env.DB.prepare("SELECT max(rowid) AS v FROM papers"),
    env.DB.prepare("SELECT max(updated) AS v FROM papers"),
  ]);
  const now = {
    indexnow_rowid: String((maxRow.results?.[0] as { v?: number } | undefined)?.v ?? 0),
    indexnow_updated: String((maxUpd.results?.[0] as { v?: string } | undefined)?.v ?? ""),
    indexnow_at: startedAt,
  };
  const save = () =>
    env.DB.batch(
      KEYS.map((k) =>
        env.DB.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(k, now[k]),
      ),
    );
  if (!KEYS.every((k) => meta[k] !== undefined)) {
    await save();
    return { initialized: now };
  }

  const changed = await env.DB.prepare(
    `SELECT id FROM papers WHERE (withdrawn = 0 OR title <> '') AND (rowid > ?1 OR updated > ?2)
     UNION
     SELECT paper_id AS id FROM versions WHERE added_at > ?3
     LIMIT ?4`,
  )
    .bind(Number(meta.indexnow_rowid), meta.indexnow_updated, meta.indexnow_at, MAX_URLS)
    .all<{ id: string }>();
  const ids = (changed.results ?? []).map((r) => r.id);
  if (!ids.length) {
    await save();
    return { sent: 0 };
  }
  const urlList = ids.map((id) => `${origin}/${id}`);
  const took = await send(origin, key, urlList); // throws if not accepted: the watermarks stay, so the next run retries
  await save();
  return { sent: urlList.length, ...took };
}
