// On-upload paper text (src/textjob.ts): an upload queues its paper, the consumer writes what the
// container (pipeline/text_server.py) answers, and only statements for that paper get through.
// The container is stood in for by extract_text.paper_stmts itself (python3), so a change to its
// SQL fails here. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeD1, TEXT_SCHEMA, testWorker } from "./harness";
import { makePdf } from "./makepdf";
import { decodeRowid, pageRowid, textKey } from "../src/fulltext";
import { publishUpload } from "../src/publish";
import { checkStmts, extractPaper, handleBatch, sweepEvents, type Extract, type PaperRow, type TextMessage } from "../src/textjob";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ID = "2025/542";
const TITLE = "Succinct Arguments from Lattice Commitments";
const EXTRACTOR = "pdftotext 26.01.0+tesseract 5.5.0/2";
const hasPython = spawnSync("python3", ["--version"]).status === 0;

/** extract_text.paper_stmts(row, sha, pages, …, short=True), as text_server.py answers. */
function pythonStmts(row: PaperRow, sha: string, pages: string[]): unknown {
  const code = `import json, sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, "pipeline"))}); import extract_text as x
a = json.load(sys.stdin); print(json.dumps(x.paper_stmts(a["row"], a["sha"], a["pages"], a["extractor"], "2026-12-08T00:00:00Z", short=True)))`;
  const r = spawnSync("python3", ["-I", "-c", code], { input: JSON.stringify({ row, sha, pages, extractor: EXTRACTOR }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const sha = async (b: ArrayBuffer) => Buffer.from(await crypto.subtle.digest("SHA-256", b)).toString("hex");

class FakeQueue {
  sent: TextMessage[] = [];
  async send(m: TextMessage) {
    this.sent.push(m);
  }
  async sendBatch(ms: { body: TextMessage }[]) {
    this.sent.push(...ms.map((m) => m.body));
  }
}

async function setup() {
  const text = new FakeD1(TEXT_SCHEMA);
  const queue = new FakeQueue();
  const t = await testWorker({ TEXT: text as unknown as D1Database, TEXT_QUEUE: queue as unknown as Queue<TextMessage> });
  t.paper(ID, ["Ada Lovelace"]);
  t.d1.run("UPDATE papers SET title = ?2 WHERE id = ?1", ID, TITLE);
  return { t, text, queue };
}

/** Publish a PDF for the paper, as an accepted upload does. */
async function upload(t: Awaited<ReturnType<typeof setup>>["t"], extra = "A lattice-based argument.") {
  const body = makePdf({ pages: [[TITLE, "Ada Lovelace", extra]] });
  const s = await sha(body);
  await publishUpload(t.env, { paperId: ID, body, sha: s, size: body.byteLength, source: "upload" });
  return s;
}

/** A container that reads the PDF and answers with paper_stmts over the given pages. */
function container(pages: string[], calls: PaperRow[] = []): Extract {
  return async (pdf, size, row) => {
    const bytes = new Uint8Array(await new Response(pdf).arrayBuffer());
    assert.equal(bytes.byteLength, size);
    calls.push(row);
    const s = await sha(bytes.buffer);
    return Response.json({ sha256: s, extractor: EXTRACTOR, pages: pages.length, ocr: 0, stmts: pythonStmts(row, s, pages) });
  };
}

test("an upload queues its paper", async () => {
  const { t, queue } = await setup();
  await upload(t);
  assert.deepEqual(queue.sent, [{ paper: ID }]);
});

test("the consumer writes the container's text: pages, ranking row and docs", { skip: !hasPython && "no python3" }, async () => {
  const { t, text } = await setup();
  const s = await upload(t);
  const calls: PaperRow[] = [];
  const pages = ["Succinct Arguments from Lattice Commitments", "", "We build a lattice-based argument."];
  assert.match(await extractPaper(t.env, ID, container(pages, calls)), /^3 pages/);
  assert.equal(calls[0].title, TITLE);
  assert.deepEqual(
    text.rows("SELECT rowid AS r, body FROM pages_fts ORDER BY rowid"),
    [{ r: pageRowid(2025, 542, 1), body: pages[0] }, { r: pageRowid(2025, 542, 3), body: pages[2] }],
  );
  assert.deepEqual(text.rows("SELECT paper_id, pdf_sha256, extractor, pages FROM docs"), [{ paper_id: ID, pdf_sha256: s, extractor: EXTRACTOR, pages: 3 }]);
  assert.deepEqual(text.rows("SELECT rowid AS r FROM paper_fts WHERE paper_fts MATCH 'lattice'"), [{ r: pageRowid(2025, 542, 0) }]);
  // and the site finds it
  const res = await t.get("/api/fulltext?q=%22lattice-based%20argument%22");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /2025\/542/);

  // a second message for the same PDF does nothing; a new PDF replaces the text
  assert.equal(await extractPaper(t.env, ID, container(["other"])), "text already from this PDF");
  await upload(t, "A second version.");
  await extractPaper(t.env, ID, container(["Version two."]));
  assert.deepEqual(text.rows("SELECT body FROM pages_fts"), [{ body: "Version two." }]);
});

test("a paper without a PDF loses its text", async () => {
  const { t, text } = await setup();
  const r = pageRowid(2025, 542, 1);
  text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, 'old text')", r);
  text.run("INSERT INTO paper_fts (rowid, title, authors, abstract, body) VALUES (?1, 't', 'a', 'b', 'old text')", pageRowid(2025, 542, 0));
  text.run("INSERT INTO docs VALUES (?1, 'x', 'e', 1, 8, '2026-12-01T00:00:00Z')", ID);
  assert.equal(await extractPaper(t.env, ID, () => assert.fail("no container call")), "no PDF: text removed");
  assert.equal(text.rows("SELECT * FROM pages_fts").length, 0);
  assert.equal(text.rows("SELECT * FROM docs").length, 0);
  assert.equal(text.rows("SELECT rowid FROM paper_fts WHERE paper_fts MATCH 'old'").length, 0);
});

test("only statements for this paper get through", { skip: !hasPython && "no python3" }, async () => {
  const row = { id: ID, year: 2025, num: 542, title: "t", authors: "[]", abstract: null };
  const ok = pythonStmts(row, "a".repeat(64), ["p1", "p2"]);
  assert.equal(checkStmts(ok, 2025, 542, ID).length, 6);
  // another paper's rows, another table, or SQL of its own: refused
  assert.throws(() => checkStmts(ok, 2025, 543, ID), /unexpected statement/);
  assert.throws(() => checkStmts([["DELETE FROM pages_fts WHERE 1", []]], 2025, 542, ID), /unexpected statement/);
  assert.throws(() => checkStmts([["INSERT INTO pages_fts (rowid, body) VALUES (CAST(?1 AS INTEGER), ?2)", [pageRowid(2024, 1, 1), "x"]]], 2025, 542, ID), /unexpected/);

  const { t, text } = await setup();
  await upload(t);
  const evil: Extract = async () => Response.json({ sha256: "x", extractor: "e", pages: 1, ocr: 0, stmts: [["DELETE FROM docs", []]] });
  await assert.rejects(extractPaper(t.env, ID, evil), /unexpected statement/);
  assert.equal(text.rows("SELECT * FROM docs").length, 0);
});

test("a broken PDF is logged, a container error retried", async () => {
  const { t } = await setup();
  await upload(t);
  const broken: Extract = async () => Response.json({ broken: "2025/542: truncated" }, { status: 422 });
  assert.equal(await extractPaper(t.env, ID, broken), "broken PDF: 2025/542: truncated");

  const acks: string[] = [];
  const msg = (paper: string) => ({
    body: { paper }, attempts: 2, id: paper, timestamp: new Date(),
    ack: () => acks.push(`ack ${paper}`), retry: (o?: { delaySeconds?: number }) => acks.push(`retry ${paper} ${o?.delaySeconds}`),
  });
  const failing: Extract = async () => new Response("boom", { status: 500 });
  await handleBatch({ messages: [msg(ID), msg("2025/9999")] } as unknown as MessageBatch<TextMessage>, t.env, failing);
  assert.deepEqual(acks, [`retry ${ID} 120`, "ack 2025/9999"]);
});

test("the sweep queues papers of new paper.version events, once", async () => {
  const { t, queue } = await setup();
  const event = (target: string) => t.d1.run("INSERT INTO events (at, type, target, data) VALUES ('2026-12-08T00:00:00Z', 'paper.version', ?1, '{}')", target);
  event("2020/001");
  assert.equal(await sweepEvents(t.env), 0); // the first run only starts the cursor
  event("2025/542");
  event("2025/542");
  t.d1.run("INSERT INTO events (at, type, target) VALUES ('2026-12-08T00:00:00Z', 'paper.new', '2025/600')");
  event("2024/7");
  assert.equal(await sweepEvents(t.env), 2);
  assert.deepEqual(queue.sent, [{ paper: "2025/542" }, { paper: "2024/7" }]);
  assert.equal(await sweepEvents(t.env), 0);
});

test("the container and the scheduled job run the same OS, so they name the same extractor", () => {
  const from = /^FROM ubuntu:(\S+)/m.exec(readFileSync(join(ROOT, "pipeline", "text.Dockerfile"), "utf8"))?.[1];
  const wf = readFileSync(join(ROOT, ".github", "workflows", "text.yml"), "utf8");
  const job = wf.slice(wf.indexOf("\n  extract:"));
  const runner = /runs-on: ubuntu-(\S+)/.exec(job)?.[1];
  assert.ok(from && runner, "FROM ubuntu:X in text.Dockerfile, runs-on: ubuntu-X in text.yml's extract job");
  assert.equal(from, runner);
  for (const pkg of ["poppler-utils", "tesseract-ocr", "wamerican"]) {
    assert.match(readFileSync(join(ROOT, "pipeline", "text.Dockerfile"), "utf8"), new RegExp(pkg));
    assert.match(job, new RegExp(pkg));
  }
});

// ---------------------------------------------------------------------------- manuscripts

const MS_TITLE = "Notes on Lattices";
async function post(t: Awaited<ReturnType<typeof setup>>["t"], who: Awaited<ReturnType<typeof t.person>>, line: string, of?: string) {
  const fd = new FormData();
  fd.set("file", new File([makePdf({ pages: [[MS_TITLE, line]] })], "p.pdf", { type: "application/pdf" }));
  for (const [k, v] of Object.entries({ title: MS_TITLE, author: "Ada Lovelace", author_orcid: "", author_email: "", abstract: "A short note.", agree: "yes", ...(of ? { of } : {}) })) fd.set(k, v);
  const r = await t.multipart("/submit", fd, who);
  assert.equal(r.status, 303, await r.clone().text());
  return r.headers.get("location")!.slice(1).split("?")[0];
}

test("a manuscript's rowids: before every paper, newest first, and back; the same in Python", { skip: !hasPython && "no python3" }, () => {
  const ids = ["2026-12-31/9999", "2026-12-18/2", "2026-12-18/1", "2026-11-15/3", "2026-01-01/1"];
  const r = ids.map((id) => pageRowid(...textKey(id)!, 7));
  assert.deepEqual(r, [...r].sort((a, b) => a - b));
  assert.ok(r[4] < pageRowid(2999, 99999, 0));
  assert.deepEqual(r.map(decodeRowid), ids.map((id) => ({ id, page: 7 })));
  assert.equal(textKey("2025-12-31/1"), null);
  assert.equal(textKey("2026-99-99/1"), null);
  const all = [...ids, "2116-02-29/12", "2025/542"];
  const py = spawnSync("python3", ["-I", "-c", `import json, sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, "pipeline"))}); import extract_text as x
print(json.dumps([x.text_key(i) for i in json.load(sys.stdin)]))`], { input: JSON.stringify(all), encoding: "utf8" });
  assert.deepEqual(JSON.parse(py.stdout), all.map(textKey), py.stderr);
});

test("a manuscript gets text: page, Markdown, search, and again for a new version", { skip: !hasPython && "no python3" }, async () => {
  const { t, text, queue } = await setup();
  const ada = await t.person({ name: "Ada Lovelace" });
  await upload(t);
  await extractPaper(t.env, ID, container(["An isogeny walk in a paper."]));
  queue.sent.length = 0;
  const id = await post(t, ada, "version one");
  assert.deepEqual(queue.sent, [{ paper: id }]);
  assert.equal((await t.get(`/${id}.md`)).status, 404);
  assert.doesNotMatch(await t.text(`/${id}`), /\/text"/);
  assert.match(await extractPaper(t.env, id, container(["An isogeny walk.", "Claptrap two."])), /^2 pages/);

  const md = await t.get(`/${id}.md`);
  assert.equal(md.status, 200);
  const body = await md.text();
  assert.match(body, /^---\nid: "/);
  assert.match(body, /license: "CC BY 4\.0"/);
  assert.match(body, /## Page 2\n\nClaptrap two\./);
  assert.doesNotMatch(body, /from_current_pdf|ePrint/);
  assert.doesNotMatch(await t.text(`/${id}.md?page=1`), /Claptrap/);
  const page = await t.text(`/${id}/text`);
  assert.match(page, /Text of original manuscript/);
  assert.match(page, /Claptrap two\./);
  assert.doesNotMatch(page, /ePrint ↗|eprint\.iacr\.org/);
  assert.match(await t.text(`/${id}`), new RegExp(`href="/${id}/text"`));
  assert.match(await t.text("/sitemap-text.xml"), new RegExp(`/${id}/text<`));
  const j = JSON.parse(await t.text(`/api/manuscripts/${id}`));
  assert.deepEqual([j.text.pages, j.text.from_current_pdf], [2, true]);

  type Hits = { total: number; results: { id: string; title: string; api_url: string; license: string }[] };
  const full = async (q: string) => JSON.parse(await t.text("/api/fulltext?q=" + encodeURIComponent(q))) as Hits;
  const hits = await full("isogeny");
  assert.deepEqual(hits.results.map((h) => h.id), [id, ID]);
  assert.deepEqual([hits.results[0].title, hits.results[0].license], [MS_TITLE, "CC BY"]);
  assert.match(hits.results[0].api_url, /\/api\/manuscripts\//);
  assert.deepEqual((await full(`isogeny id:${id}`)).results.map((h) => h.id), [id]);
  const year = new Date().getUTCFullYear();
  assert.deepEqual((await full(`isogeny year:${year}`)).results.map((h) => h.id), [id]);
  assert.deepEqual((await full("isogeny year:2025")).results.map((h) => h.id), [ID]);
  assert.deepEqual((await full(`isogeny year:2025..${year}`)).results.map((h) => h.id), [id, ID]);
  assert.equal((await full(`isogeny year:2010..2024`)).total, 0);
  assert.equal((await full(`isogeny year:${year + 1}`)).total, 0);

  // /api/search: found by its text, among the manuscripts and not the papers.
  const s = JSON.parse(await t.text("/api/search?q=claptrap"));
  assert.deepEqual(s.manuscript_matches.map((m: { id: string }) => m.id), [id]);
  assert.deepEqual(s.results, []);
  const both = JSON.parse(await t.text("/api/search?q=isogeny"));
  assert.deepEqual([both.manuscript_matches.length, both.results.map((p: { id: string }) => p.id)], [1, [ID]]);

  // A new version: the old text says so until the new one is in.
  await post(t, ada, "version two", id);
  assert.match(await t.text(`/${id}.md`), /from_current_pdf: false/);
  await extractPaper(t.env, id, container(["Balderdash."]));
  assert.match(await t.text(`/${id}.md`), /Balderdash/);
  assert.equal((await full("claptrap")).total, 0);

  // Removed: not shown at once, and the job deletes it.
  t.d1.run("UPDATE manuscripts SET removed_at = '2026-12-18T00:00:00Z' WHERE id = ?1", id);
  assert.equal((await t.get(`/${id}.md`)).status, 410);
  assert.deepEqual((await full("balderdash")).results, []);
  assert.doesNotMatch(await t.text("/sitemap-text.xml"), new RegExp(id));
  assert.equal(await extractPaper(t.env, id, () => assert.fail("no container call")), "no PDF: text removed");
  assert.equal(text.rows("SELECT * FROM docs WHERE paper_id = ?1", id).length, 0);
});

test("the sweep queues manuscripts that were posted, changed or removed", async () => {
  const { t, queue } = await setup();
  assert.equal(await sweepEvents(t.env), 0);
  for (const [type, id] of [["manuscript.new", "2026-12-18/1"], ["manuscript.version", "2026-12-18/2"], ["manuscript.removed", "2026-12-18/3"], ["manuscript.withdrawn", "2026-12-18/4"]])
    t.d1.run("INSERT INTO events (at, type, target) VALUES ('2026-12-18T00:00:00Z', ?1, ?2)", type, id);
  await sweepEvents(t.env);
  assert.deepEqual(queue.sent.map((m) => m.paper), ["2026-12-18/1", "2026-12-18/2", "2026-12-18/3"]);
});
