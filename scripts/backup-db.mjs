#!/usr/bin/env node
// The database half of the off-site backup (docs/BACKUP.md; scripts/backup.sh runs it nightly).
//
//   node scripts/backup-db.mjs export <out.sql>          # dump production D1, download it, check it
//   node scripts/backup-db.mjs check <dump.sql>          # load a dump into SQLite and check it
//   node scripts/backup-db.mjs to-d1 <dump.sql> <out.sql> # a dump as SQL a new D1 database imports
//
// export needs CLOUDFLARE_API_TOKEN (Account > D1 > Edit: an export locks the database, so D1
// counts it as a write), CF_ACCOUNT_ID and D1_DATABASE_ID. D1 answers no other query while an
// export runs, so run it at a quiet hour. The rows of SKIP_ROWS stay out, to keep that short.
//
// The dump is D1's "sqlite3_cli_only" format, the only one that takes a database with full-text
// tables. It is what `sqlite3 .dump` prints, and it uses unistr(), so it loads only in SQLite 3.50
// or newer: Node 24's built-in SQLite here, or `sqlite3 new.db < dump.sql` with a recent sqlite3.
// D1 itself can't import it (no writable_schema, no unistr), hence to-d1.
//
// Never print the download link: for an hour it opens the whole database, private tables included,
// and this repository's workflow logs are public.
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, closeSync, createWriteStream, mkdtempSync, openSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- reading a dump ----------

/** Whether `sql`, which ends in a top-level ";", is a whole statement. Only a trigger can hold
 *  more: its body's statements end in ";" too, and the trigger ends at "; END;". */
function whole(sql) {
  if (!/^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(sql)) return true;
  return /;\s*END\s*;$/i.test(sql);
}

/** The statements of an SQL dump, one at a time, so a dump larger than a JavaScript string (about
 *  500 MB) still loads. Splits at ";" outside strings, quoted names and comments. */
export function* statements(path, chunkBytes = 4 << 20) {
  const fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(chunkBytes);
  const decoder = new TextDecoder("utf-8");
  // 0 code, 1 '...', 2 "...", 3 `...`, 4 [...], 5 -- comment, 6 /* comment */
  let state = 0;
  let prev = 0; // the character before, in code or a block comment, for the two-character marks
  let cur = "";
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, chunkBytes, null);
      const s = decoder.decode(buf.subarray(0, n), { stream: n > 0 });
      let start = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (state === 0) {
          if (c === 39) (state = 1), (prev = 0);
          else if (c === 34) (state = 2), (prev = 0);
          else if (c === 96) (state = 3), (prev = 0);
          else if (c === 91) (state = 4), (prev = 0);
          else if (c === 45 && prev === 45) (state = 5), (prev = 0);
          else if (c === 42 && prev === 47) (state = 6), (prev = 0);
          else if (c === 59) {
            const sql = cur + s.slice(start, i + 1);
            if (whole(sql)) {
              yield sql;
              cur = "";
              start = i + 1;
            }
            prev = 0;
          } else prev = c;
        } else if (state === 1) {
          if (c === 39) state = 0; // '' inside a string leaves and comes straight back
        } else if (state === 2) {
          if (c === 34) state = 0;
        } else if (state === 3) {
          if (c === 96) state = 0;
        } else if (state === 4) {
          if (c === 93) state = 0;
        } else if (state === 5) {
          if (c === 10) state = 0;
        } else {
          if (c === 47 && prev === 42) (state = 0), (prev = 0);
          else prev = c;
        }
      }
      cur += s.slice(start);
      if (n === 0) break;
    }
  } finally {
    closeSync(fd);
  }
  if (cur.trim()) throw new Error("the dump ends in the middle of a statement");
}

/** Load a dump into a new SQLite file. defensive: false because the dump writes its virtual
 *  tables straight into sqlite_schema, as `sqlite3 .dump` does. */
export function load(dumpPath, dbPath) {
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath, { defensive: false });
  for (const sql of statements(dumpPath)) db.exec(sql);
  db.close();
  // Open again: tables written into sqlite_schema are only seen by a new connection.
  return new DatabaseSync(dbPath, { defensive: false });
}

const ident = (name) => `"${String(name).replaceAll('"', '""')}"`;

/** Tables of a loaded dump by kind: "table", "virtual" or "shadow" (a virtual table's storage). */
function tables(db) {
  return db
    .prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual', 'shadow') AND name NOT LIKE 'sqlite_%'")
    .all();
}

/** Load a dump and check it: SQLite finds no damage, and it holds tables and rows. */
export function check(dumpPath, dbPath) {
  const db = load(dumpPath, dbPath);
  const damage = db.prepare("PRAGMA integrity_check").all().map((r) => r.integrity_check);
  if (damage.length !== 1 || damage[0] !== "ok") throw new Error(`integrity_check: ${damage.slice(0, 5).join("; ")}`);
  const all = tables(db);
  let rows = 0;
  const count = {};
  for (const t of all.filter((t) => t.type === "table")) {
    count[t.name] = db.prepare(`SELECT count(*) AS n FROM ${ident(t.name)}`).get().n;
    rows += count[t.name];
  }
  if (!rows) throw new Error("the dump holds no rows");
  return { db, tables: all.filter((t) => t.type === "table").length, virtual: all.filter((t) => t.type === "virtual").length, rows, count };
}

// ---------- export ----------

/** Tables whose rows stay out of the backup; it keeps the empty table. Every other table is backed
 *  up, one added later too. Only for data that can be had again: docs/BACKUP.md says how. */
export const SKIP_ROWS = ["citation_snapshots", "reference_sources", "paper_references", "arxiv_references"];

async function api(path, body) {
  const { CLOUDFLARE_API_TOKEN: token, CF_ACCOUNT_ID: account, D1_DATABASE_ID: database } = process.env;
  if (!token || !account || !database) throw new Error("set CLOUDFLARE_API_TOKEN, CF_ACCOUNT_ID and D1_DATABASE_ID");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(`D1 ${path}: HTTP ${res.status} ${JSON.stringify(json?.errors ?? [])}`);
  return json.result;
}

const papersLive = async () => Number((await api("query", { sql: "SELECT count(*) AS n FROM papers" }))[0].results[0].n);

/** Everything the live database defines, but for D1's own _cf_ tables. */
const schemaLive = async () =>
  (await api("query", { sql: "SELECT type, name, sql FROM sqlite_schema ORDER BY rowid" }))[0].results.filter((s) => !s.name.startsWith("_cf_"));

/** Ask D1 for a dump of these tables and download it. D1 cancels an export nobody polls, so keep asking. */
async function download(out, only) {
  const started = Date.now();
  let bookmark;
  let link;
  for (;;) {
    const r = await api("export", {
      output_format: "polling",
      dump_options: { compatibility: "sqlite3_cli_only", tables: only },
      ...(bookmark ? { current_bookmark: bookmark } : {}),
    });
    if (r.status === "error") throw new Error(`D1 export failed: ${r.error ?? "no reason given"}`);
    if (r.status === "complete") {
      link = r.result?.signed_url;
      break;
    }
    bookmark = r.at_bookmark;
    if (Date.now() - started > 30 * 60_000) throw new Error("D1 export: no dump after 30 minutes");
    await sleep(1000);
  }
  if (!link) throw new Error("D1 export: finished without a download link");
  const exported = Date.now() - started;
  let res;
  try {
    res = await fetch(link);
  } catch {
    throw new Error("could not download the dump"); // not the cause: its message may hold the link
  }
  if (!res.ok || !res.body) throw new Error(`could not download the dump: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(out, { mode: 0o600 }));
  return exported;
}

/** Add to a dump what D1 leaves out when it is given a list of tables: every index and view, and the
 *  skipped tables themselves. Any other table must be there: D1 ignores a name it doesn't know. */
function complete(dumpPath, dbPath, live, skip) {
  const db = load(dumpPath, dbPath);
  const have = new Set(db.prepare("SELECT name FROM sqlite_schema").all().map((s) => s.name));
  db.close();
  const missing = live.filter((s) => !have.has(s.name));
  const lost = missing.filter((s) => s.type === "table" && !skip.includes(s.name)).map((s) => s.name);
  if (lost.length) throw new Error(`the dump lacks tables: ${lost.join(", ")}`);
  // No sql: an index SQLite makes itself, for a UNIQUE or PRIMARY KEY.
  appendFileSync(dumpPath, missing.filter((s) => s.sql).map((s) => `${s.sql};\n`).join(""));
}

export async function exportDump(out, skip = SKIP_ROWS) {
  const before = await papersLive();
  const live = await schemaLive();
  const exported = await download(out, live.filter((s) => s.type === "table" && !skip.includes(s.name)).map((s) => s.name));
  const scratch = mkdtempSync(join(tmpdir(), "backup-db-"));
  try {
    complete(out, join(scratch, "first.db"), live, skip);
    const r = check(out, join(scratch, "check.db"));
    r.db.close();
    // The dump is newer than the count taken before it, and papers are never deleted.
    if ((r.count.papers ?? 0) < before) throw new Error(`the dump holds ${r.count.papers ?? 0} papers; the site had ${before}`);
    console.log(
      `database: ${(statSync(out).size / 1e6).toFixed(1)} MB dump, ${r.tables} tables, ${r.virtual} full-text tables, ` +
        `${r.rows} rows, ${r.count.papers} papers; exported in ${(exported / 1000).toFixed(1)} s; loads in SQLite, integrity ok; without the rows of ${skip.join(", ")}`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------- to-d1 ----------

/** A value as an SQL literal that reads back as the same value. */
export function literal(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "NULL";
    if (!Number.isFinite(v)) return v > 0 ? "9e999" : "-9e999";
    const s = String(v);
    return /[.e]/.test(s) ? s : `${s}.0`; // stays a REAL
  }
  if (typeof v === "string") {
    // A string with a NUL can't be written as a literal: it would end there.
    if (v.includes("\u0000")) return `CAST(X'${Buffer.from(v, "utf8").toString("hex")}' AS TEXT)`;
    return `'${v.replaceAll("'", "''")}'`;
  }
  return `X'${Buffer.from(v).toString("hex")}'`;
}

/** What fills a full-text table again: "rebuild" for one that indexes another table
 *  (content='papers'), "rows" for one that keeps its own text, "none" for content=''. */
function fts(sql) {
  const m = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s,)]+))/i.exec(sql);
  if (!m) return "rows";
  return (m[1] ?? m[2] ?? m[3]) === "" ? "none" : "rebuild";
}

// D1 refuses a statement over 100 kB ("statement too long"). A longer row goes in pieces.
export const STATEMENT_BYTES = 90_000;
const TEXT_PART = 10_000; // characters: at most 30 kB as UTF-8, 60 kB when written as hex
const BLOB_PART = 30_000; // bytes: 60 kB as hex

/** A long string or blob in pieces, never cutting a character in two. */
function pieces(v) {
  const out = [];
  if (typeof v !== "string") {
    for (let i = 0; i < v.length; i += BLOB_PART) out.push(v.subarray(i, i + BLOB_PART));
    return out;
  }
  for (let i = 0; i < v.length; ) {
    let end = Math.min(i + TEXT_PART, v.length);
    const last = v.charCodeAt(end - 1);
    if (end < v.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(v.slice(i, end));
    i = end;
  }
  return out;
}

/** Write a loaded dump as SQL that D1 imports (`wrangler d1 execute <db> --remote --file`): no
 *  transaction, no unistr(), no writes to sqlite_schema, no statement over 100 kB. Tables and rows
 *  first, then the full-text tables, made again and filled from the rows, then indexes, views and
 *  triggers. */
export function toD1(db, outPath) {
  const fd = openSync(outPath, "w", 0o600);
  let pending = [];
  let size = 0;
  const flush = () => {
    if (pending.length) writeSync(fd, pending.join(""));
    pending = [];
    size = 0;
  };
  const w = (line) => {
    pending.push(line, "\n");
    if ((size += line.length) > 1 << 20) flush();
  };
  let parts = false; // whether _backup_parts exists
  /** One row. A row too long for one statement first builds its long values piece by piece in
   *  _backup_parts, then goes in whole, so the table's own rules see only the finished row. */
  const insert = (table, into, row) => {
    const lits = row.map(literal);
    const short = `${into}${lits.join(", ")});`;
    if (short.length * 3 <= STATEMENT_BYTES || Buffer.byteLength(short) <= STATEMENT_BYTES) return w(short);
    if (!parts) w("CREATE TABLE _backup_parts (k INTEGER PRIMARY KEY, v);");
    parts = true;
    row.forEach((v, i) => {
      if (lits[i].length <= 1000) return;
      const [first, ...rest] = pieces(v);
      w(`INSERT INTO _backup_parts (k, v) VALUES (${i}, ${literal(first)});`);
      // || makes text of two blobs; the bytes are the same, so cast it back.
      for (const p of rest) w(`UPDATE _backup_parts SET v = ${typeof v === "string" ? `v || ${literal(p)}` : `CAST(v || ${literal(p)} AS BLOB)`} WHERE k = ${i};`);
      lits[i] = `(SELECT v FROM _backup_parts WHERE k = ${i})`;
    });
    const long = `${into}${lits.join(", ")});`;
    if (Buffer.byteLength(long) > STATEMENT_BYTES) throw new Error(`a row of ${table} is too long for a D1 statement even in pieces`);
    w(long);
    w("DELETE FROM _backup_parts;");
  };
  const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
  const kind = Object.fromEntries(tables(db).map((t) => [t.name, t.type]));
  const made = { tables: 0, rows: 0, fullText: 0, notFilled: [] };
  // D1 always enforces foreign keys; this lets rows arrive before the rows they point to.
  w("PRAGMA defer_foreign_keys = true;");
  for (const t of schema.filter((s) => s.type === "table" && kind[s.name] === "table" && !s.name.startsWith("_cf_"))) {
    w(`${t.sql};`);
    made.tables++;
    const cols = db.prepare(`SELECT name FROM pragma_table_info(${literal(t.name)})`).all().map((c) => c.name);
    const into = `INSERT INTO ${ident(t.name)} (${cols.map(ident).join(", ")}) VALUES (`;
    const rows = db.prepare(`SELECT ${cols.map(ident).join(", ")} FROM ${ident(t.name)}`);
    rows.setReadBigInts(true);
    rows.setReturnArrays(true);
    for (const row of rows.iterate()) {
      insert(t.name, into, row);
      made.rows++;
    }
  }
  for (const t of schema.filter((s) => s.type === "table" && kind[s.name] === "virtual")) {
    w(`${t.sql};`);
    made.fullText++;
    const how = /\busing\s+fts5\b/i.test(t.sql) ? fts(t.sql) : "none";
    if (how === "rebuild") w(`INSERT INTO ${ident(t.name)} (${ident(t.name)}) VALUES ('rebuild');`);
    else if (how === "rows") {
      const cols = db.prepare(`SELECT name FROM pragma_table_xinfo(${literal(t.name)}) WHERE hidden = 0`).all().map((c) => c.name);
      const into = `INSERT INTO ${ident(t.name)} (rowid, ${cols.map(ident).join(", ")}) VALUES (`;
      const rows = db.prepare(`SELECT rowid, ${cols.map(ident).join(", ")} FROM ${ident(t.name)}`);
      rows.setReadBigInts(true);
      rows.setReturnArrays(true);
      for (const row of rows.iterate()) insert(t.name, into, row);
    } else made.notFilled.push(t.name);
  }
  if (parts) w("DROP TABLE _backup_parts;");
  // Triggers last, so that none fires on the rows above.
  for (const type of ["index", "view", "trigger"]) {
    for (const s of schema.filter((s) => s.type === type && kind[s.tbl_name] !== "shadow")) w(`${s.sql};`);
  }
  flush();
  closeSync(fd);
  return made;
}

// ---------- command line ----------

async function main([cmd, a, b]) {
  if (cmd === "export" && a) return exportDump(a);
  if ((cmd === "check" && a) || (cmd === "to-d1" && a && b)) {
    const scratch = mkdtempSync(join(tmpdir(), "backup-db-"));
    try {
      const r = check(a, join(scratch, "check.db"));
      console.log(`${r.tables} tables, ${r.virtual} full-text tables, ${r.rows} rows; loads in SQLite, integrity ok`);
      if (cmd === "to-d1") {
        const made = toD1(r.db, b);
        console.log(`${b}: ${made.tables} tables, ${made.rows} rows, ${made.fullText} full-text tables`);
        if (made.notFilled.length) console.log(`not filled (fill by hand): ${made.notFilled.join(", ")}`);
      }
      r.db.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return;
  }
  console.error("usage: backup-db.mjs export <out.sql> | check <dump.sql> | to-d1 <dump.sql> <out.sql>");
  process.exit(2);
}

// By name, not by import.meta.url: the tests bundle this file into their own.
if (process.argv[1] && basename(process.argv[1]) === "backup-db.mjs") {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`backup-db: ${e.message}`);
    process.exit(1);
  });
}
