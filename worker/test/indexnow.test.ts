// The sitemap's hub and manuscript pages (seo.ts), and IndexNow pings for paper and text pages
// (indexnow.ts). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, TEXT_SCHEMA, testWorker } from "./harness";
import { pingIndexNow } from "../src/indexnow";
import { pageRowid } from "../src/fulltext";

const SHA = "b".repeat(64);
const KEY = "0123456789abcdef";

/** Two papers with text (one BY-NC-ND), and what IndexNow was sent. */
async function setup() {
  const text = new FakeD1(TEXT_SCHEMA);
  const t = await testWorker({ TEXT: text as unknown as D1Database, INDEXNOW_KEY: KEY });
  const add = (id: string, lic: string, at: string) => {
    const [y, n] = id.split("/").map(Number);
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, license_code, pdf_key, pdf_sha256) VALUES (?1, ?2, ?3, ?4, '[]', ?5, ?6, ?7)",
      id, y, n, `Paper ${id}`, lic, `pdf/${id}.pdf`, SHA,
    );
    text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, 'Some text.')", pageRowid(y, n, 1));
    text.run("INSERT INTO docs VALUES (?1, ?2, 'pdftotext 24.02.0/1', 1, 10, ?3)", id, SHA, at);
  };
  add("2020/010", "CC BY", "2026-12-01T00:00:00Z");
  add("2021/020", "CC BY-NC-ND", "2026-12-02T00:00:00Z");
  const sent: string[][] = [];
  const asked: string[] = []; // the hosts asked, in order
  // what each endpoint answers; one missing here answers 200
  const answers: Record<string, number> = {};
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(url)).host;
    assert.ok(["api.indexnow.org", "www.bing.com", "yandex.com"].includes(host), host);
    assert.equal(new URL(String(url)).pathname, "/indexnow");
    asked.push(host);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.key, KEY);
    assert.equal(body.keyLocation, `https://opencryptology.test/${KEY}.txt`);
    const answer = answers[host] ?? 200;
    if (answer === 200) sent.push(body.urlList);
    return new Response(answer === 200 ? "" : "no", { status: answer });
  }) as typeof fetch;
  const fail = (on: boolean) => {
    for (const h of ["api.indexnow.org", "www.bing.com", "yandex.com"]) on ? (answers[h] = 500) : delete answers[h];
  };
  return { t, text, add, sent, asked, answers, fail, restore: () => (globalThis.fetch = real) };
}

test("the homepage's title says what the site is; other pages end with the site's name", async () => {
  const { t, restore } = await setup();
  try {
    assert.match(await t.text("/"), /<title>Open Cryptology: discussion, manuscripts and an ePrint mirror<\/title>/);
    assert.match(await t.text("/eprint"), /<title>[^<]+ · Open Cryptology<\/title>/);
  } finally {
    restore();
  }
});

test("sitemap.xml lists the hub pages and the manuscripts that are neither withdrawn nor removed", async () => {
  const { t, restore } = await setup();
  try {
    for (const [id, day, num, withdrawn] of [["2026-11-15/1", "2026-11-15", 1, null], ["2026-11-15/2", "2026-11-15", 2, "2026-11-16T00:00:00Z"]] as const) {
      t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at, withdrawn_at) VALUES (?1, ?2, ?3, 'u1', '2026-11-15T10:00:00Z', ?4)", id, day, num, withdrawn);
      t.d1.run(
        "INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?1, 1, 'A note', '[]', '', 'pdf', 'k', ?2, 1, '2026-11-20T10:00:00Z')",
        id, SHA,
      );
    }
    const map = await t.text("/sitemap.xml");
    const locs = [...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace("https://opencryptology.test", ""));
    for (const path of ["/", "/eprint", "/popular", "/manuscripts", "/2020", "/2020/010", "/2026-11-15/1"]) assert.ok(locs.includes(path), path);
    assert.ok(!locs.includes("/2026-11-15/2")); // withdrawn
    assert.match(map, /<loc>https:\/\/opencryptology\.test\/2026-11-15\/1<\/loc><lastmod>2026-11-20<\/lastmod>/);
  } finally {
    restore();
  }
});

test("IndexNow: the first run sends every text page and the hub pages, later runs only new text", async () => {
  const { t, add, sent, fail, restore } = await setup();
  try {
    // a refused request keeps the watermark, so the next run sends the same list
    fail(true);
    const refused = await pingIndexNow(t.env);
    assert.match(String((refused.text as { error?: string }).error), /no endpoint took the request \(api\.indexnow\.org answered 500: no; www\.bing\.com answered 500: no; yandex\.com answered 500: no\)/);
    assert.equal(sent.length, 0);
    fail(false);
    const first = await pingIndexNow(t.env);
    assert.deepEqual(first.text, { sent: 5, status: 200, via: "api.indexnow.org", first: true });
    assert.deepEqual(sent.pop(), [
      "https://opencryptology.test/eprint",
      "https://opencryptology.test/popular",
      "https://opencryptology.test/manuscripts",
      "https://opencryptology.test/2021/020/text",
      "https://opencryptology.test/2020/010/text",
    ]);
    // nothing new
    assert.deepEqual((await pingIndexNow(t.env)).text, { sent: 0 });
    // a paper whose text was extracted later
    add("2022/030", "CC BY", "2026-12-05T00:00:00Z");
    const next = await pingIndexNow(t.env);
    assert.deepEqual(next.text, { sent: 1, status: 200, via: "api.indexnow.org", first: false });
    assert.ok(sent.some((l) => l.length === 1 && l[0] === "https://opencryptology.test/2022/030/text"));
    assert.deepEqual((await pingIndexNow(t.env)).text, { sent: 0 });
  } finally {
    restore();
  }
});

test("IndexNow: paper pages keep their own watermarks beside the text pages", async () => {
  const { t, sent, restore } = await setup();
  try {
    const first = await pingIndexNow(t.env);
    assert.ok((first.papers as { initialized?: unknown }).initialized); // the first run only records them
    sent.length = 0;
    t.d1.run("INSERT INTO papers (id, year, num, title, authors) VALUES ('2023/040', 2023, 40, 'New paper', '[]')");
    const next = await pingIndexNow(t.env);
    assert.deepEqual(next.papers, { sent: 1, status: 200, via: "api.indexnow.org" });
    assert.deepEqual(sent, [["https://opencryptology.test/2023/040"]]);
  } finally {
    restore();
  }
});

test("IndexNow: an endpoint that answers 429 hands over to the next; other refusals stop the run", async () => {
  const { t, sent, asked, answers, restore } = await setup();
  try {
    answers["api.indexnow.org"] = 429;
    const r = await pingIndexNow(t.env);
    assert.deepEqual(r.text, { sent: 5, status: 200, via: "www.bing.com", first: true });
    assert.deepEqual(asked, ["api.indexnow.org", "www.bing.com"]);
    assert.equal(sent.length, 1);
    // a refusal that is about the request itself (a bad key: 403) is not retried elsewhere
    asked.length = 0;
    answers["api.indexnow.org"] = 403;
    t.d1.run("DELETE FROM meta WHERE key = 'indexnow_text'");
    const bad = await pingIndexNow(t.env);
    assert.match(String((bad.text as { error?: string }).error), /api\.indexnow\.org answered 403/);
    assert.deepEqual(asked, ["api.indexnow.org"]);
  } finally {
    restore();
  }
});

test("IndexNow: any 2xx answer (Bing has sent 203) counts as accepted", async () => {
  const { t, asked, answers, restore } = await setup();
  try {
    answers["api.indexnow.org"] = 429;
    answers["www.bing.com"] = 203;
    const r = await pingIndexNow(t.env);
    assert.deepEqual(r.text, { sent: 5, status: 203, via: "www.bing.com", first: true });
    assert.deepEqual(asked, ["api.indexnow.org", "www.bing.com"]);
  } finally {
    restore();
  }
});
