// The MCP endpoint (worker/src/mcp.ts): POST /mcp in both generations of the protocol (the
// `initialize` handshake, and stateless 2026-07-28), its five read-only tools on seeded papers,
// and what it refuses. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeD1, TEXT_SCHEMA, testWorker, type TestWorker } from "./harness";
import { pageRowid } from "../src/fulltext";
import { paperIdArg, TEXT_BYTES } from "../src/mcp";

const SHA = "a".repeat(64);
const ORIGIN = "https://opencryptology.test";

/** Three papers with a PDF and its text; 2024/1534 is BY-NC-ND. */
async function setup(over: Record<string, unknown> = {}) {
  const text = new FakeD1(TEXT_SCHEMA);
  const t = await testWorker({ TEXT: text as unknown as D1Database, ...over });
  const add = (id: string, title: string, pages: string[], lic = "CC BY") => {
    const [y, n] = id.split("/").map(Number);
    t.d1.run(
      "INSERT INTO papers (id, year, num, title, authors, abstract, license_code, pdf_key, pdf_sha256) VALUES (?1, ?2, ?3, ?4, '[\"Ada Lovelace\"]', 'An abstract.', ?5, ?6, ?7)",
      id, y, n, title, lic, `pdf/${id}.pdf`, SHA,
    );
    pages.forEach((body, i) => body && text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, ?2)", pageRowid(y, n, i + 1), body));
    text.run("INSERT INTO paper_fts (rowid, title, authors, abstract, body) VALUES (?1, ?2, 'Ada Lovelace', 'An abstract.', ?3)", pageRowid(y, n, 0), title, pages.join("\n\n"));
    text.run("INSERT INTO docs VALUES (?1, ?2, 'pdftotext 24.02.0/1', ?3, 100, '2026-12-07T00:00:00Z')", id, SHA, pages.length);
  };
  add("2019/114", "Threshold signatures from oracles", ["Threshold ECDSA.", "", "So the oracle is a very weak oracle, which stops working."]);
  add("2016/505", "MASCOT: faster arithmetic computation", ["MASCOT.", "Selective failures in SPDZ.", "A selective-failure attack."]);
  add("2024/1534", "Lattice-based encryption", ["Enhanced CPA security, footnote 14."], "CC BY-NC-ND");
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  return t;
}

const post = (t: TestWorker, body: unknown, headers: Record<string, string> = {}) =>
  t.fetch("/mcp", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  });

/** A request as a client of the handshake generation sends it (after `initialize`). */
async function legacy(t: TestWorker, method: string, params?: unknown) {
  const res = await post(t, { jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }, { "mcp-protocol-version": "2025-11-25" });
  return { status: res.status, ...((await res.json()) as { result?: any; error?: any }) };
}

/** A 2026-07-28 request: its version and capabilities in _meta, mirrored in the headers. */
async function modern(t: TestWorker, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await post(
    t,
    {
      jsonrpc: "2.0",
      id: "a",
      method,
      params: {
        ...params,
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } },
      },
    },
    { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}), ...headers },
  );
  return { status: res.status, ...((await res.json()) as { result?: any; error?: any }) };
}

/** Call a tool (2026-07-28) and return its text and whether it is an error. */
async function call(t: TestWorker, name: string, args: Record<string, unknown>) {
  const r = await modern(t, "tools/call", { name, arguments: args });
  assert.equal(r.status, 200, JSON.stringify(r.error));
  assert.equal(r.result.resultType, "complete");
  return { text: r.result.content[0].text as string, isError: !!r.result.isError };
}

test("initialize: the handshake of the earlier protocol versions, then ping and notifications", async () => {
  const t = await setup();
  const res = await post(t, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /application\/json/);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("mcp-session-id"), null);
  const r = ((await res.json()) as any).result;
  assert.equal(r.protocolVersion, "2025-06-18");
  assert.deepEqual(r.capabilities, { tools: {} });
  assert.equal(r.serverInfo.name, "open-cryptology");
  assert.match(r.instructions, /2024\/123/);
  assert.equal(r.resultType, undefined);
  // A version we don't know: our latest handshake version, for the client to accept or leave.
  const other = await post(t, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2031-01-01" } });
  assert.equal(((await other.json()) as any).result.protocolVersion, "2025-11-25");
  const note = await post(t, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), "");
  assert.deepEqual((await legacy(t, "ping")).result, {});
});

test("server/discover (2026-07-28): versions, capabilities, who we are, cacheable", async () => {
  const t = await setup();
  const r = await modern(t, "server/discover");
  assert.equal(r.status, 200);
  assert.equal(r.result.resultType, "complete");
  assert.deepEqual(r.result.supportedVersions.slice(0, 2), ["2026-07-28", "2025-11-25"]);
  assert.deepEqual(r.result.capabilities, { tools: {} });
  assert.equal(r.result._meta["io.modelcontextprotocol/serverInfo"].name, "open-cryptology");
  assert.equal(r.result.cacheScope, "public");
  assert.ok(r.result.ttlMs > 0);
  // The stateless version has no ping, and the handshake versions no server/discover.
  assert.deepEqual([(await modern(t, "ping")).status, (await modern(t, "ping")).error.code], [404, -32601]);
  assert.equal((await legacy(t, "server/discover")).error.code, -32601);
});

test("tools/list: five read-only tools, in both generations", async () => {
  const t = await setup();
  const old = await legacy(t, "tools/list");
  const now = await modern(t, "tools/list");
  assert.deepEqual(old.result.tools.map((x: any) => x.name), ["search_papers", "search_full_text", "get_paper", "read_paper_text", "get_paper_comments"]);
  assert.deepEqual(now.result.tools, old.result.tools);
  assert.equal(old.result.resultType, undefined);
  assert.deepEqual([now.result.resultType, now.result.cacheScope], ["complete", "public"]);
  for (const tool of old.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.inputSchema.type, "object");
    assert.match(tool.description, /2024\/123/, tool.name);
    assert.ok(tool.title);
    assert.ok(tool.description.length < 300, tool.name);
  }
  // What the server is for, in its own words: what is known about a paper, nothing about ePrint's bot check.
  const said = JSON.stringify([now.result.tools, (await modern(t, "server/discover")).result.instructions, await t.text("/llms.txt").then((g) => /^MCP server.*$/m.exec(g)?.[0])]);
  assert.match(said, /comments and reported issues/);
  assert.doesNotMatch(said, /403|block|bypass|bot check/i);
});

test("search_papers: what /api/search returns, with the next page as a tool call", async () => {
  const t = await setup();
  const r = await call(t, "search_papers", { query: "threshold signatures" });
  assert.equal(r.isError, false);
  const j = JSON.parse(r.text);
  assert.equal(j.results[0].id, "2019/114");
  assert.equal(j.results[0].pdf_url, `${ORIGIN}/2019/114.pdf`);
  assert.deepEqual(j, JSON.parse(await t.text("/api/search?q=threshold+signatures")));
  // An id finds its paper; an unknown operator is an error the model can read.
  assert.equal(JSON.parse((await call(t, "search_papers", { query: "2016/505" })).text).id_match.id, "2016/505");
  const bad = await call(t, "search_papers", { query: "sort:new lattice" });
  assert.equal(bad.isError, true);
  assert.match(JSON.parse(bad.text).error, /Unknown operator/);
  assert.equal((await call(t, "search_papers", { query: " " })).isError, true);
  assert.match((await call(t, "search_papers", { query: "x", sort: "old" })).text, /sort must be/);
  // More than one page: "next" names the call for page 2.
  for (let i = 1; i <= 25; i++) t.d1.run("INSERT INTO papers (id, year, num, title, authors) VALUES (?1, 2020, ?2, 'Isogeny walks', '[]')", `2020/${String(i).padStart(3, "0")}`, i);
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  const p1 = JSON.parse((await call(t, "search_papers", { query: "isogeny", sort: "new" })).text);
  assert.deepEqual(p1.next, { tool: "search_papers", arguments: { query: "isogeny", page: 2, sort: "new" } });
  const p2 = JSON.parse((await call(t, "search_papers", { query: "isogeny", sort: "new", page: "2" })).text);
  assert.deepEqual([p2.page, p2.results.length, p2.next], [2, 5, null]);
});

test("search_full_text: PDF pages with snippets; id: and year:; a cursor for more", async () => {
  const t = await setup();
  const j = JSON.parse((await call(t, "search_full_text", { query: '"selective failure"' })).text);
  assert.deepEqual(j.results.map((h: any) => [h.id, h.page]), [["2016/505", 2], ["2016/505", 3]]);
  assert.match(j.results[0].snippet, /Selective failures/);
  assert.equal(j.results[0].pdf_url, `${ORIGIN}/2016/505.pdf#page=2`);
  assert.match(j.note, /source of truth/);
  assert.equal(JSON.parse((await call(t, "search_full_text", { query: "oracle id:2019/114" })).text).results[0].page, 3);
  assert.equal(JSON.parse((await call(t, "search_full_text", { query: "oracle year:2020..2026" })).text).total, 0);
  const bad = await call(t, "search_full_text", { query: "oracle title:x" });
  assert.equal(bad.isError, true);
  assert.match(JSON.parse(bad.text).error, /only with id: and year:/);
  const text = t.env.TEXT as unknown as FakeD1;
  for (let i = 1; i <= 25; i++) text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, 'isogeny')", pageRowid(2021, i, 1));
  const p1 = JSON.parse((await call(t, "search_full_text", { query: "isogeny" })).text);
  assert.equal(p1.results.length, 20);
  assert.equal(p1.next.tool, "search_full_text");
  const p2 = JSON.parse((await call(t, "search_full_text", p1.next.arguments)).text);
  assert.deepEqual([p2.results.length, p2.results.at(-1).id, p2.next], [5, "2021/001", null]);
});

test("get_paper: what /api/papers returns; a missing paper and a bad id say so", async () => {
  const t = await setup();
  const r = await call(t, "get_paper", { id: "2019/114" });
  assert.equal(r.isError, false);
  const j = JSON.parse(r.text);
  assert.deepEqual(j, { ...JSON.parse(await t.text("/api/papers/2019/114")), comments: { count: 0, open_issues: 0 } });
  assert.equal(j.pdf.url, `${ORIGIN}/2019/114.pdf`);
  assert.equal(j.text.url, `${ORIGIN}/2019/114.md`);
  assert.equal(j.license.code, "CC BY");
  assert.match(j.bibtex, /cryptoeprint:2019\/114/);
  // BY-NC-ND: the PDF, but no text.
  const nd = JSON.parse((await call(t, "get_paper", { id: "2024/1534" })).text);
  assert.deepEqual([nd.license.redistribute_verbatim_only, nd.text, nd.pdf.url], [true, null, `${ORIGIN}/2024/1534.pdf`]);
  const missing = await call(t, "get_paper", { id: "1999/001" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no paper 1999\/001/);
  for (const id of ["Regev05", "2024", 2024, undefined, "2026-11-15/3"]) {
    const bad = await call(t, "get_paper", { id });
    assert.equal(bad.isError, true, String(id));
    assert.match(bad.text, /like 2024\/123/);
  }
});

test("get_paper_comments: what /api/papers/YYYY/NNN/comments returns; get_paper counts them", async () => {
  const t = await setup();
  const pat = await t.person({ name: "Pat Poster" });
  const agent = await t.token(pat);
  const post = async (o: object) => ((await (await t.postJson("/api/papers/2016/505/comments", o, agent)).json()) as { id: number }).id;
  const issue = await post({ kind: "issue", severity: "high", title: "Lemma 3 is false", body: "The bound fails for $n = 2$." });
  await post({ title: "A remark", body: "See also 2019/114." });
  await post({ reply_to: issue, body: "Agreed." });
  const r = await call(t, "get_paper_comments", { id: "2016/505" });
  assert.equal(r.isError, false);
  const j = JSON.parse(r.text);
  assert.deepEqual(j, JSON.parse(await t.text("/api/papers/2016/505/comments")));
  assert.deepEqual([j.total, j.next], [3, null]);
  assert.deepEqual(
    j.comments.map((c: any) => [c.kind, c.severity, c.state, c.score, c.title, c.author.name]),
    [["issue", "high", "open", 0, "Lemma 3 is false", "Pat Poster"], ["comment", null, null, 0, "A remark", "Pat Poster"], ["comment", null, null, 0, null, "Pat Poster"]],
  );
  const counts = async (id: string) => JSON.parse((await call(t, "get_paper", { id })).text).comments;
  assert.deepEqual(await counts("2016/505"), { count: 3, open_issues: 1 });
  assert.deepEqual(await counts("2019/114"), { count: 0, open_issues: 0 });
  // Closing the issue: one open issue fewer, and the event reply isn't a comment to count.
  assert.equal((await t.postJson(`/api/comments/${issue}`, { state: "closed" }, agent, "PATCH")).status, 200);
  assert.deepEqual(await counts("2016/505"), { count: 3, open_issues: 0 });
  assert.equal(JSON.parse((await call(t, "get_paper_comments", { id: "2016/505" })).text).comments[0].state, "closed");
  // A paper nobody commented on, a missing paper, a bad id.
  assert.deepEqual(JSON.parse((await call(t, "get_paper_comments", { id: "2019/114" })).text).comments, []);
  const missing = await call(t, "get_paper_comments", { id: "1999/001" });
  assert.deepEqual([missing.isError, /no paper 1999\/001/.test(missing.text)], [true, true]);
  assert.match((await call(t, "get_paper_comments", { id: "lemma 3" })).text, /like 2024\/123/);
  // More than 200: "next" names the call for page 2.
  for (let i = 0; i < 200; i++) t.d1.run("INSERT INTO comments (target, user_id, body, created_at, title) VALUES ('2016/505', ?1, 'More.', '2027-01-01T00:00:00Z', 'More')", pat.id);
  const p1 = JSON.parse((await call(t, "get_paper_comments", { id: "2016/505" })).text);
  assert.deepEqual([p1.comments.length, p1.next], [200, { tool: "get_paper_comments", arguments: { id: "2016/505", page: 2 } }]);
  const p2 = JSON.parse((await call(t, "get_paper_comments", p1.next.arguments)).text);
  assert.deepEqual([p2.page, p2.next, p2.comments.length], [2, null, p2.total - 200]);
});

test("paper ids: bare, zero-padded, or inside a URL", () => {
  assert.equal(paperIdArg("2024/7")?.id, "2024/007");
  assert.equal(paperIdArg(" 2019/114 ")?.id, "2019/114");
  assert.equal(paperIdArg("https://eprint.iacr.org/2016/505.pdf")?.id, "2016/505");
  assert.equal(paperIdArg("https://opencryptology.org/api/papers/2016/505")?.id, "2016/505");
  assert.equal(paperIdArg("ia.cr/2016/505")?.id, "2016/505");
  assert.equal(paperIdArg("2016/0"), null);
  assert.equal(paperIdArg("see 2016/505 for details"), null);
});

test("read_paper_text: the Markdown of /YYYY/NNN.md, a range of pages, the same note and refusals", async () => {
  const t = await setup();
  const r = await call(t, "read_paper_text", { id: "2019/114" });
  assert.equal(r.isError, false);
  assert.match(r.text, /^---\nid: "2019\/114"\n/);
  assert.match(r.text, /note: "Machine-generated from the PDF for searchability;.*source of truth/);
  assert.match(r.text, /license: "CC BY 4\.0"/);
  assert.match(r.text, /## Page 1\n\nThreshold ECDSA\.\n\n## Page 2\n\n+## Page 3\n\nSo the oracle/);
  assert.match(r.text, /Pages 1 to 3 of 3: the end of the paper\.\n$/);
  // The front matter and pages are the .md's, but for the lines about the range.
  const md = await t.text("/2019/114.md");
  const lines = (s: string) => s.split("\n").filter((l) => l && !l.startsWith("pages_shown:") && !l.startsWith("Pages ") && l !== "---");
  assert.deepEqual(lines(r.text), lines(md));
  const one = await call(t, "read_paper_text", { id: "2019/114", first_page: 3, last_page: 3 });
  assert.doesNotMatch(one.text, /## Page 1/);
  assert.match(one.text, /pages_shown: "3-3"/);
  const two = await call(t, "read_paper_text", { id: "2019/114", last_page: "2" });
  assert.match(two.text, /Pages 1 to 2 of 3\. For the pages after: read_paper_text with id "2019\/114" and first_page 3\./);
  assert.match((await call(t, "read_paper_text", { id: "2019/114", first_page: 4 })).text, /first_page must be 1 to 3/);
  assert.equal((await call(t, "read_paper_text", { id: "2019/114", first_page: 3, last_page: 2 })).isError, true);
  assert.equal((await call(t, "read_paper_text", { id: "2019/114", first_page: 0 })).isError, true);
  const nd = await call(t, "read_paper_text", { id: "2024/1534" });
  assert.equal(nd.isError, true);
  assert.match(nd.text, /licensed CC BY-NC-ND.*verbatim copies only.*2024\/1534\.pdf/);
  assert.doesNotMatch(nd.text, /Enhanced CPA/);
  const missing = await call(t, "read_paper_text", { id: "1999/001" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no paper 1999\/001/);
  // A paper without text yet.
  t.d1.run("INSERT INTO papers (id, year, num, title, authors, license_code, pdf_key) VALUES ('2025/001', 2025, 1, 'New', '[]', 'CC BY', 'pdf/2025/001.pdf')");
  assert.match((await call(t, "read_paper_text", { id: "2025/001" })).text, /no text for this paper yet.*2025\/001\.pdf/);
});

test("read_paper_text: a long paper comes in parts of about 40 KB", async () => {
  const t = await setup();
  const text = t.env.TEXT as unknown as FakeD1;
  t.d1.run("INSERT INTO papers (id, year, num, title, authors, license_code, pdf_key, pdf_sha256) VALUES ('2022/010', 2022, 10, 'Long', '[]', 'CC BY', 'pdf/2022/010.pdf', ?1)", SHA);
  for (let i = 1; i <= 30; i++) text.run("INSERT INTO pages_fts (rowid, body) VALUES (?1, ?2)", pageRowid(2022, 10, i), `p${i} ` + "x".repeat(4000));
  text.run("INSERT INTO docs VALUES ('2022/010', ?1, 'pdftotext 24.02.0/1', 30, 100, '2026-12-07T00:00:00Z')", SHA);
  const seen: number[] = [];
  let first = 1;
  for (let part = 0; part < 10 && first <= 30; part++) {
    const r = await call(t, "read_paper_text", { id: "2022/010", first_page: first });
    assert.ok(new TextEncoder().encode(r.text).length < TEXT_BYTES + 2000);
    for (const m of r.text.matchAll(/^## Page (\d+)$/gm)) seen.push(Number(m[1]));
    const next = /first_page (\d+)\.\n$/.exec(r.text);
    if (!next) {
      assert.match(r.text, /of 30: the end of the paper\.\n$/);
      break;
    }
    first = Number(next[1]);
  }
  assert.deepEqual(seen, Array.from({ length: 30 }, (_, i) => i + 1));
  // 9 pages of 4 KB fit in the first part.
  assert.match((await call(t, "read_paper_text", { id: "2022/010" })).text, /Pages 1 to 9 of 30\./);
});

test("tools/call in the handshake generation; unknown tools and bad arguments", async () => {
  const t = await setup();
  const r = await legacy(t, "tools/call", { name: "get_paper", arguments: { id: "2016/505" } });
  assert.equal(r.result.resultType, undefined);
  assert.equal(JSON.parse(r.result.content[0].text).id, "2016/505");
  assert.equal((await legacy(t, "tools/call", { name: "delete_paper", arguments: {} })).error.code, -32602);
  assert.equal((await legacy(t, "tools/call", { arguments: {} })).error.code, -32602);
  assert.equal((await legacy(t, "tools/call", { name: "get_paper", arguments: [] })).error.code, -32602);
  assert.equal((await legacy(t, "resources/list")).error.code, -32601);
});

test("2026-07-28 requests: version, capabilities and headers are checked", async () => {
  const t = await setup();
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const raw = async (params: unknown, headers: Record<string, string>) => {
    const res = await post(t, { jsonrpc: "2.0", id: 7, method: "tools/list", params }, headers);
    return { status: res.status, ...((await res.json()) as { id?: number; error?: any }) };
  };
  const ok = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" };
  // A version we don't serve: the error lists the ones we do.
  const v = await raw({ _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2030-01-01" } }, { ...ok, "mcp-protocol-version": "2030-01-01" });
  assert.deepEqual([v.status, v.error.code, v.id], [400, -32022, 7]);
  assert.deepEqual([v.error.data.requested, v.error.data.supported.includes("2026-07-28")], ["2030-01-01", true]);
  // Headers that don't match the body, or are missing.
  assert.deepEqual([(await raw({ _meta: meta }, { "mcp-method": "tools/list" })).status, (await raw({ _meta: meta }, { "mcp-method": "tools/list" })).error.code], [400, -32020]);
  assert.equal((await raw({ _meta: meta }, { ...ok, "mcp-protocol-version": "2025-11-25" })).error.code, -32020);
  assert.equal((await raw({ _meta: meta }, { ...ok, "mcp-method": "tools/call" })).error.code, -32020);
  assert.equal((await modern(t, "tools/call", { name: "get_paper", arguments: { id: "2016/505" } }, { "mcp-name": "read_paper_text" })).error.code, -32020);
  // Required _meta fields.
  assert.deepEqual([(await raw({}, ok)).status, (await raw({}, ok)).error.code], [400, -32602]);
  assert.equal((await raw({ _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }, ok)).error.code, -32602);
  // A tool name that isn't plain ASCII travels base64-encoded in the header.
  const odd = await modern(t, "tools/call", { name: "café", arguments: {} }, { "mcp-name": "=?base64?Y2Fmw6k=?=" });
  assert.deepEqual([odd.error.code, /Unknown tool: café/.test(odd.error.message)], [-32602, true]);
});

test("malformed requests and other methods", async () => {
  const t = await setup();
  const err = async (res: Response) => ({ status: res.status, ...((await res.json()) as { error: { code: number; message: string } }) });
  const notJson = await err(await post(t, "{not json"));
  assert.deepEqual([notJson.status, notJson.error.code], [400, -32700]);
  const batch = await err(await post(t, [{ jsonrpc: "2.0", id: 1, method: "ping" }]));
  assert.deepEqual([batch.status, batch.error.code], [400, -32600]);
  assert.equal((await err(await post(t, { id: 1, method: "ping" }))).error.code, -32600);
  assert.equal((await err(await post(t, { jsonrpc: "2.0", id: 1 }))).error.code, -32600);
  assert.equal((await err(await post(t, { jsonrpc: "2.0", id: null, method: "ping" }))).error.code, -32600);
  assert.equal((await err(await post(t, "null"))).error.code, -32600);
  // A response (to a request we never send) is taken and dropped.
  assert.equal((await post(t, { jsonrpc: "2.0", id: 1, result: {} })).status, 202);
  // GET opens no stream and DELETE ends no session.
  for (const method of ["GET", "DELETE", "PUT"]) {
    const res = await t.fetch("/mcp", { method });
    assert.deepEqual([res.status, res.headers.get("allow")], [405, "POST, OPTIONS"], method);
  }
  const pre = await t.fetch("/mcp", { method: "OPTIONS", headers: { origin: "https://example.com", "access-control-request-method": "POST" } });
  assert.deepEqual([pre.status, pre.headers.get("access-control-allow-origin"), pre.headers.get("access-control-allow-headers")], [204, "*", "*"]);
  // A body over 1 MB is refused before it is read (index.ts).
  assert.equal((await post(t, "x", { "content-length": String(2 * 1024 * 1024) })).status, 413);
});

test("llms.txt names the endpoint and its tools", async () => {
  const t = await setup();
  const guide = await t.text("/llms.txt");
  assert.match(guide, /^MCP server \(read-only, no sign-in\): https:\/\/opencryptology\.test\/mcp, /m);
  const names = (await legacy(t, "tools/list")).result.tools.map((x: any) => x.name);
  for (const name of names) assert.ok(guide.includes(name), name);
});

test("rate limit: 429 with a JSON-RPC error", async () => {
  let left = 2;
  const t = await setup({ MCP_LIMITER: { limit: async () => ({ success: left-- > 0 }) } as unknown as RateLimit });
  assert.equal((await legacy(t, "ping")).status, 200);
  assert.equal((await legacy(t, "ping")).status, 200);
  const res = await post(t, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.deepEqual([res.status, res.headers.get("retry-after")], [429, "60"]);
  assert.match(((await res.json()) as any).error.message, /Too many requests/);
});

test("without the TEXT database: search and papers still answer; text says why not", async () => {
  const t = await testWorker();
  t.paper("2019/114", ["Ada"]);
  t.d1.run("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')");
  assert.equal(JSON.parse((await call(t, "get_paper", { id: "2019/114" })).text).text, null);
  assert.equal(JSON.parse((await call(t, "search_papers", { query: "paper", sort: "new" })).text).results[0].id, "2019/114");
  const ft = await call(t, "search_full_text", { query: "oracle" });
  assert.equal(ft.isError, true);
  assert.match(ft.text, /isn't available/);
  assert.equal((await call(t, "read_paper_text", { id: "2019/114" })).isError, true);
});
