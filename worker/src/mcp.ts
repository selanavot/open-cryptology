// The mirror as an MCP server (Model Context Protocol, https://modelcontextprotocol.io), for
// assistants whose web search doesn't find the site: POST /mcp, Streamable HTTP, no sign-in.
// Read-only: four tools over what the JSON API already serves (search, full-text search, a paper,
// its text). Posting comments or manuscripts needs a person's approval click, so it stays on the
// HTTP API (/llms.txt).
//
// Hand-written JSON-RPC: Cloudflare's helper (createMcpHandler in the `agents` package) needs
// `agents` and @modelcontextprotocol/server, about 21 MB of packages, for four tools.
//
// Two generations of the protocol answer on the one endpoint, as the spec's "dual-era" server:
//   - 2026-07-28 (stateless): every request names its version in params._meta and in the
//     MCP-Protocol-Version, Mcp-Method and Mcp-Name headers; server/discover describes the server.
//   - 2025-11-25 and earlier: an `initialize` handshake first, then requests without that _meta.
//     We keep no session either way (no Mcp-Session-Id), so every POST stands alone.
// One JSON object per answer, never a stream: no tool runs long enough to report progress.
import { canonicalId, getPaper, nearestReplica, parseAuthors, type Env } from "./db";
import { apiFulltext, decodeRowid, pageRowid, TEXT_NOTE, textAllowed, textDoc } from "./fulltext";
import { licenseInfo } from "./license";
import { apiSearch, edgeCached } from "./pages";
import { apiPaper } from "./paper";
import { ipHash } from "./uploadguard";

export const MCP_PATH = "/mcp";

const MODERN = ["2026-07-28"];
/** Handshake versions: we answer `initialize` with the client's own if it is one of these. */
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SUPPORTED = [...MODERN, ...LEGACY];

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT = "io.modelcontextprotocol/clientInfo";
const META_SERVER = "io.modelcontextprotocol/serverInfo";

const SERVER_INFO = { name: "open-cryptology", title: "Open Cryptology", version: "1.0.0" };

// JSON-RPC and MCP error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;
/** Ours (outside the range JSON-RPC and MCP reserve): too many requests. */
const RATE_LIMITED = 429;

/** One call of read_paper_text returns this much page text at most (UTF-8 bytes; about 40 KB with
 *  the front matter) and this many pages; the answer says how to ask for the pages after it. */
export const TEXT_BYTES = 38_000;
const TEXT_PAGES = 40;

const instructions = (origin: string): string =>
  `Open Cryptology (${origin}) is an unofficial mirror of the IACR Cryptology ePrint Archive: metadata, PDFs and the searchable text of cryptography papers. ` +
  "Paper ids look like 2024/123. Find papers with search_papers (topic, title, author) or search_full_text (exact words inside the PDFs), " +
  "then get_paper for the metadata, license and PDF link, and read_paper_text to read the paper. " +
  `The text is machine-generated from the PDF: quote and cite the PDF (${origin}/YYYY/NNN.pdf#page=N), and credit the authors as the paper's license asks. ` +
  `Everything else the site offers (comments, original manuscripts): ${origin}/llms.txt`;

// ---------------------------------------------------------------------------- tools

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ID_ARG = { type: "string", description: "The paper's ePrint id: year/number, e.g. 2024/123." };

const TOOLS = [
  {
    name: "search_papers",
    title: "Search papers",
    description:
      "Find cryptography papers in the IACR Cryptology ePrint Archive by topic, title or author. Use this first when you don't know a paper's id. " +
      "It searches the title, authors, abstract and PDF text of every paper, best match first, 20 per page; each result has the paper's id (like 2024/123), " +
      "title, authors, a snippet and, when the PDF text matches, the best-matching page. " +
      'Query syntax: words, "a phrase", prefix*, and title:, author:, abstract: to limit a term to one field.',
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'What to look for, e.g. threshold ECDSA, author:Boneh pairings, or title:"zero knowledge".' },
        page: { type: "integer", minimum: 1, maximum: 50, description: "Page of results (20 per page). Default 1." },
        sort: {
          type: "string",
          enum: ["relevance", "new"],
          description: "relevance (default): best match first, papers with only some of the words included. new: only papers with every word in title, authors or abstract, newest first.",
        },
      },
      required: ["query"],
    },
    annotations: { title: "Search papers", ...READ_ONLY },
  },
  {
    name: "search_full_text",
    title: "Search inside the PDFs",
    description:
      "Find every PDF page of an ePrint paper that contains exact words or a phrase, newest paper first, with a snippet and the page number. " +
      "Use it to find which papers use a term, quote a definition or cite a result, or to find a passage inside one paper (add id:2024/123); " +
      "use search_papers instead to find papers about a topic. No ranking and no partial matches: every word must be on the page.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'Words, "a phrase" or prefix* to find on one PDF page. Add id:2024/123 to search one paper, year:2020 or year:2015..2020 to limit the years.',
        },
        cursor: { type: "string", description: 'For the next 20 matches: the cursor from the previous answer\'s "next".' },
      },
      required: ["query"],
    },
    annotations: { title: "Search inside the PDFs", ...READ_ONLY },
  },
  {
    name: "get_paper",
    title: "Get a paper",
    description:
      "The record of one ePrint paper by its id (like 2024/123): title, authors, abstract, dates, license and how to attribute it, BibTeX, " +
      "the PDF's URL (null when the mirror has no PDF yet) and whether the paper's text can be read with read_paper_text. " +
      "Use it when you know the id, to cite a paper or before reading it.",
    inputSchema: { type: "object", properties: { id: ID_ARG }, required: ["id"] },
    annotations: { title: "Get a paper", ...READ_ONLY },
  },
  {
    name: "read_paper_text",
    title: "Read a paper's text",
    description:
      "The text of an ePrint paper's PDF as Markdown, by its id (like 2024/123), one section per PDF page. Use it to read a paper, or the pages that search_full_text or search_papers pointed to. " +
      "One call returns up to about 40 KB of pages and says how to get the pages after them. " +
      "The text is machine-generated: formulas, tables and figures may be garbled, so quote and cite the PDF. Not available for papers licensed CC BY-NC-ND.",
    inputSchema: {
      type: "object",
      properties: {
        id: ID_ARG,
        first_page: { type: "integer", minimum: 1, description: "First PDF page to return. Default 1." },
        last_page: { type: "integer", minimum: 1, description: "Last PDF page to return. Default: as many pages as fit in one answer." },
      },
      required: ["id"],
    },
    annotations: { title: "Read a paper's text", ...READ_ONLY },
  },
];

interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type Args = Record<string, unknown>;

const say = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
/** An answer the model can act on (a wrong id, an unknown operator): a result, not a protocol error. */
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** An optional whole number of 1 or more; models also send "2". */
function whole(v: unknown, name: string): number | undefined | string {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,6}$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : `${name} must be a whole number, 1 or more.`;
}

/** "2024/123", also as part of a URL of this site or ePrint's (…/2024/123.pdf). */
export function paperIdArg(v: unknown): { id: string; year: number; num: number } | null {
  if (typeof v !== "string") return null;
  const m = /^\s*(?:(?:https?:\/\/)?[a-z0-9.-]+(?::\d+)?\/(?:eprint\/|api\/papers\/)?)?(\d{4})\s*\/\s*(\d{1,6})(?:\.pdf|\.md|\/text)?\/?\s*$/i.exec(v);
  if (!m || Number(m[2]) < 1) return null;
  const year = Number(m[1]);
  const num = Number(m[2]);
  return { id: canonicalId(year, num), year, num };
}

const badId = (v: unknown): ToolResult =>
  fail(`id must be an ePrint paper id like 2024/123 (year/number), not ${JSON.stringify(v ?? null).slice(0, 80)}. Use search_papers to find a paper's id.`);

/** The JSON of an API answer as a tool result. Its "next" (a URL of the HTTP API) becomes the
 *  tool call that gets the next page. */
async function fromApi(res: Response, query: string): Promise<ToolResult> {
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.next === "string") {
    const next = new URL(data.next).searchParams;
    const cursor = next.get("cursor");
    const sort = next.get("sort");
    data.next = cursor
      ? { tool: "search_full_text", arguments: { query, cursor } }
      : { tool: "search_papers", arguments: { query, page: Number(next.get("page")), ...(sort ? { sort } : {}) } };
  }
  const out = say(JSON.stringify(data, null, 2));
  return res.ok ? out : { ...out, isError: true };
}

async function searchPapers(env: Env, origin: string, ctx: ExecutionContext, a: Args): Promise<ToolResult> {
  const query = typeof a.query === "string" ? a.query.trim() : "";
  if (!query) return fail('Give a query: words, "a phrase", or title:, author:, abstract: terms.');
  const page = whole(a.page, "page");
  if (typeof page === "string") return fail(page);
  if (a.sort !== undefined && a.sort !== null && a.sort !== "relevance" && a.sort !== "new") return fail('sort must be "relevance" or "new".');
  const u = new URL(`${origin}/api/search`);
  u.searchParams.set("q", query);
  if (page && page > 1) u.searchParams.set("page", String(page));
  if (a.sort === "new") u.searchParams.set("sort", "new");
  // The same key as GET /api/search, so both share the colo's cache.
  return fromApi(await edgeCached(u, ctx, 600, () => apiSearch(env, u)), query);
}

async function searchFullText(env: Env, origin: string, ctx: ExecutionContext, a: Args): Promise<ToolResult> {
  const query = typeof a.query === "string" ? a.query.trim() : "";
  if (!query) return fail('Give at least one word or "phrase" to find in the papers\' text.');
  const u = new URL(`${origin}/api/fulltext`);
  u.searchParams.set("q", query);
  if (a.cursor !== undefined && a.cursor !== null && a.cursor !== "") {
    if (!/^\d{1,16}$/.test(String(a.cursor))) return fail('cursor must be the one from the previous answer\'s "next".');
    u.searchParams.set("cursor", String(a.cursor));
  }
  return fromApi(await edgeCached(u, ctx, 600, () => apiFulltext(env, u, query, true)), query);
}

async function getPaperTool(env: Env, origin: string, a: Args): Promise<ToolResult> {
  const p = paperIdArg(a.id);
  if (!p) return badId(a.id);
  const res = await apiPaper(env, new URL(`${origin}/api/papers/${p.id}`), p.year, p.num);
  if (res.status === 404) return fail(`There is no paper ${p.id} in the mirror. Use search_papers to find a paper's id.`);
  return fromApi(res, "");
}

/** The text of a paper's PDF pages: what /YYYY/NNN.md serves (serveText in fulltext.ts: the same
 *  front matter, note and refusals), for a range of pages that fits one answer. */
async function readPaperText(env: Env, origin: string, a: Args): Promise<ToolResult> {
  const id = paperIdArg(a.id);
  if (!id) return badId(a.id);
  const firstArg = whole(a.first_page, "first_page");
  if (typeof firstArg === "string") return fail(firstArg);
  const lastArg = whole(a.last_page, "last_page");
  if (typeof lastArg === "string") return fail(lastArg);

  const p = await getPaper(env, id.id);
  if (!p) return fail(`There is no paper ${id.id} in the mirror. Use search_papers to find a paper's id.`);
  const lic = licenseInfo(p, env.ORIGIN_BASE);
  const pdf = `${origin}/${p.id}.pdf`;
  if (!textAllowed(p)) {
    return fail(`This paper is licensed ${lic.label}, which allows verbatim copies only, so we don't serve text extracted from it. The PDF: ${pdf}`);
  }
  const doc = await textDoc(env, p.id);
  if (!doc) return fail(p.pdf_key ? `We have no text for this paper yet. The PDF: ${pdf}` : `We have no PDF of this paper yet: ${origin}/${p.id}`);

  const first = firstArg ?? 1;
  if (first > doc.pages) return fail(`first_page must be 1 to ${doc.pages}: the PDF has ${doc.pages} pages.`);
  const last = Math.min(lastArg ?? doc.pages, doc.pages);
  if (last < first) return fail("last_page must not be before first_page.");
  const stop = Math.min(last, first + TEXT_PAGES - 1);
  const r = await env.TEXT!.prepare("SELECT rowid AS r, body FROM pages_fts WHERE rowid BETWEEN CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)")
    .bind(pageRowid(id.year, id.num, first), pageRowid(id.year, id.num, stop))
    .all<{ r: number; body: string }>();
  const bodies = new Map<number, string>();
  for (const row of r.results ?? []) bodies.set(decodeRowid(Number(row.r)).page, row.body);

  // Whole pages until the answer is full; always at least one.
  const enc = new TextEncoder();
  const pages: [number, string][] = [];
  let bytes = 0;
  for (let n = first; n <= stop; n++) {
    let t = (bodies.get(n) ?? "").replace(/\s+$/, "");
    if (t.length > TEXT_BYTES) t = `${t.slice(0, TEXT_BYTES)}\n\n[This page's text is cut here: read the page in the PDF.]`;
    const size = enc.encode(t).length;
    if (pages.length && bytes + size > TEXT_BYTES) break;
    pages.push([n, t]);
    bytes += size;
  }
  const end = pages[pages.length - 1][0];
  const shown = first === end ? `Page ${first}` : `Pages ${first} to ${end}`;
  const rest =
    end < doc.pages
      ? `${shown} of ${doc.pages}. For the pages after: read_paper_text with id "${p.id}" and first_page ${end + 1}.`
      : `${shown} of ${doc.pages}: the end of the paper.`;

  const front = [
    "---",
    `id: ${JSON.stringify(p.id)}`,
    `title: ${JSON.stringify(p.title)}`,
    `authors: ${JSON.stringify(parseAuthors(p.authors))}`,
    `license: ${JSON.stringify(lic.label)}`,
    ...(lic.url ? [`license_url: ${JSON.stringify(lic.url)}`] : []),
    `attribution: ${JSON.stringify(lic.attribution)}`,
    `pdf: ${JSON.stringify(pdf)}`,
    `pdf_sha256: ${JSON.stringify(doc.pdf_sha256)}`,
    ...(doc.pdf_sha256 === p.pdf_sha256 ? [] : ["from_current_pdf: false"]),
    `pages: ${doc.pages}`,
    `pages_shown: ${JSON.stringify(`${first}-${end}`)}`,
    `note: ${JSON.stringify(`${TEXT_NOTE} (${pdf}#page=N). Extracted with ${doc.extractor.split("/")[0]}.`)}`,
    ...(p.withdrawn ? [`withdrawn: ${JSON.stringify(p.withdrawn_on ?? true)}`] : []),
    "---",
    "",
    `# ${p.title}`,
    "",
    "",
  ];
  return say(front.join("\n") + pages.map(([n, t]) => `## Page ${n}\n\n${t}\n`).join("\n") + `\n---\n${rest}\n`);
}

function callTool(env: Env, origin: string, ctx: ExecutionContext, name: string, a: Args): Promise<ToolResult> | null {
  switch (name) {
    case "search_papers":
      return searchPapers(env, origin, ctx, a);
    case "search_full_text":
      return searchFullText(env, origin, ctx, a);
    case "get_paper":
      return getPaperTool(env, origin, a);
    case "read_paper_text":
      return readPaperText(env, origin, a);
  }
  return null;
}

// ---------------------------------------------------------------------------- protocol

// Any website may call: the data is public and no request carries a login, so there is nothing
// for the Origin check (the spec's guard for servers on a person's own machine) to protect.
const CORS = { "access-control-allow-origin": "*" };

type Id = string | number | null;

function send(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...CORS, ...extra },
  });
}

const rpcError = (status: number, id: Id, code: number, message: string, data?: unknown, extra?: Record<string, string>): Response =>
  send(status, { jsonrpc: "2.0", ...(id === null ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } }, extra);

/** An Mcp-Name header value: plain, or =?base64?…?= for names that aren't plain ASCII. */
function headerValue(v: string): string {
  const m = /^=\?base64\?(.*)\?=$/.exec(v);
  if (!m) return v;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return v;
  }
}

/** A 2026-07-28 request: its version, capabilities and headers, or the error to answer with. */
function checkModern(req: Request, id: Id, method: string, meta: Record<string, unknown>): Response | null {
  const version = meta[META_VERSION];
  const header = req.headers.get("mcp-protocol-version");
  if (version === undefined && header !== null && MODERN.includes(header)) {
    return rpcError(400, id, INVALID_PARAMS, `params._meta must hold "${META_VERSION}".`);
  }
  const asked = version ?? header;
  if (typeof asked !== "string" || !MODERN.includes(asked)) {
    return rpcError(400, id, UNSUPPORTED_VERSION, "Unsupported protocol version", { supported: SUPPORTED, requested: asked });
  }
  if (header !== asked) {
    return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: the MCP-Protocol-Version header must be "${asked}", as in the body.`);
  }
  if (req.headers.get("mcp-method") !== method) {
    return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: the Mcp-Method header must be "${method}", as in the body.`);
  }
  if (!isObj(meta[META_CAPABILITIES])) {
    return rpcError(400, id, INVALID_PARAMS, `params._meta must hold "${META_CAPABILITIES}" (an object, {} for none).`);
  }
  return null;
}

/** OPTIONS, GET and the rest answer here too: the router sends every request for /mcp. */
export async function handleMcp(req: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const origin = url.origin;
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...CORS, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "*", "access-control-max-age": "86400" },
    });
  }
  // No stream to open with GET and no session to end with DELETE.
  if (req.method !== "POST") {
    return rpcError(405, null, INVALID_REQUEST, `This is an MCP endpoint (Streamable HTTP): POST JSON-RPC to it. About the site: ${origin}/llms.txt`, undefined, {
      allow: "POST, OPTIONS",
    });
  }
  if (env.MCP_LIMITER) {
    const { success } = await env.MCP_LIMITER.limit({ key: await ipHash(env, req) });
    if (!success) return rpcError(429, null, RATE_LIMITED, "Too many requests in the last minute. Wait a minute.", undefined, { "retry-after": "60" });
  }

  let msg: unknown;
  try {
    msg = JSON.parse(await req.text());
  } catch {
    return rpcError(400, null, PARSE_ERROR, "Parse error: the body must be one JSON-RPC message.");
  }
  if (Array.isArray(msg)) return rpcError(400, null, INVALID_REQUEST, "Send one JSON-RPC message per POST, not a batch.");
  if (!isObj(msg) || msg.jsonrpc !== "2.0") return rpcError(400, null, INVALID_REQUEST, 'Invalid request: a JSON-RPC 2.0 message has "jsonrpc": "2.0" and a "method".');
  // A response to a request of ours: we never send any, so there is nothing to match it to.
  if (msg.method === undefined && ("result" in msg || "error" in msg)) return new Response(null, { status: 202, headers: CORS });
  if (typeof msg.method !== "string") return rpcError(400, null, INVALID_REQUEST, 'Invalid request: "method" must be a string.');
  const method = msg.method;
  // Notifications (notifications/initialized, notifications/cancelled): accepted, nothing to do.
  if (msg.id === undefined) return new Response(null, { status: 202, headers: CORS });
  if (typeof msg.id !== "string" && typeof msg.id !== "number") return rpcError(400, null, INVALID_REQUEST, 'Invalid request: "id" must be a string or a number.');
  const id = msg.id;
  const params = isObj(msg.params) ? msg.params : {};
  const meta = isObj(params._meta) ? params._meta : {};

  // Which generation: `initialize`, or a request with neither the per-request version nor a
  // header naming a version we don't know as a handshake one, is the older protocol.
  const header = req.headers.get("mcp-protocol-version");
  const legacy = method === "initialize" || (meta[META_VERSION] === undefined && (header === null || LEGACY.includes(header)));
  if (!legacy) {
    const bad = checkModern(req, id, method, meta);
    if (bad) return bad;
  }
  const result = (body: Record<string, unknown>, cacheable = false): Response =>
    send(200, {
      jsonrpc: "2.0",
      id,
      result: legacy
        ? body
        : { resultType: "complete", ...body, ...(cacheable ? { ttlMs: 3600_000, cacheScope: "public" } : {}), _meta: { [META_SERVER]: SERVER_INFO } },
    });
  const capabilities = { tools: {} };
  // One log line per request, beside the request line (reqlog.ts), which can't see the body:
  // which method and tool, for which paper or query, from which client.
  const info = legacy ? params.clientInfo : meta[META_CLIENT];
  const arg = method === "tools/call" && isObj(params.arguments) ? (params.arguments.id ?? params.arguments.query) : undefined;
  console.log({
    kind: "mcp",
    rpc: method.slice(0, 80),
    version: legacy ? (method === "initialize" ? params.protocolVersion : header) ?? "" : meta[META_VERSION],
    tool: method === "tools/call" && typeof params.name === "string" ? params.name.slice(0, 80) : "",
    arg: typeof arg === "string" ? arg.slice(0, 300) : "",
    client: isObj(info) && typeof info.name === "string" ? info.name.slice(0, 80) : "",
  });

  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      return result({
        protocolVersion: typeof asked === "string" && LEGACY.includes(asked) ? asked : LEGACY[0],
        capabilities,
        serverInfo: SERVER_INFO,
        instructions: instructions(origin),
      });
    }
    case "server/discover":
      if (legacy) break;
      return result({ supportedVersions: SUPPORTED, capabilities, instructions: instructions(origin) }, true);
    case "ping":
      if (!legacy) break; // 2026-07-28 has no ping
      return result({});
    case "tools/list":
      return result({ tools: TOOLS }, true);
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string") return rpcError(legacy ? 200 : 400, id, INVALID_PARAMS, 'params.name must be the name of a tool, e.g. "search_papers".');
      if (!legacy && headerValue(req.headers.get("mcp-name") ?? "") !== name) {
        return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: the Mcp-Name header must be "${name}", as in the body.`);
      }
      const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
      if (!isObj(args)) return rpcError(legacy ? 200 : 400, id, INVALID_PARAMS, "params.arguments must be an object.");
      let run: Promise<ToolResult> | null;
      try {
        run = callTool(nearestReplica(env, req), origin, ctx, name, args);
        if (!run) return rpcError(legacy ? 200 : 400, id, INVALID_PARAMS, `Unknown tool: ${name.slice(0, 80)}. Tools: ${TOOLS.map((t) => t.name).join(", ")}.`);
        return result({ ...(await run) });
      } catch (e) {
        console.error("mcp tool failed", name, e instanceof Error ? e.stack : String(e));
        return result({ ...fail("Something went wrong on our side. Try again in a moment.") });
      }
    }
  }
  return rpcError(legacy ? 200 : 404, id, METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 80)}`);
}
