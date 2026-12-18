// The off-site backup's database script (scripts/backup-db.mjs): a D1 dump is cut into statements,
// loads in SQLite, and comes out as SQL that a new D1 database imports. test/backup-dump.sql is a
// real `sqlite3_cli_only` export from D1 of a small made-up database (two full-text tables, a
// trigger with two statements, a WITHOUT ROWID table, awkward values). Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { STATEMENT_BYTES, check, literal, statements, toD1 } from "../../scripts/backup-db.mjs";

const DUMP = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "backup-dump.sql");

function scratch(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "backup-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every row of every plain table, integers as BigInt so that 2 and 2.0 differ. */
function rows(db: DatabaseSync) {
  const out: Record<string, unknown[]> = {};
  const names = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of names as { name: string }[]) {
    const s = db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`);
    s.setReadBigInts(true);
    s.setReturnArrays(true);
    out[name] = s.all();
  }
  return out;
}

const match = (db: DatabaseSync, table: string, q: string) =>
  db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?1 ORDER BY rowid`).all(q).map((r) => Number((r as { rowid: number }).rowid));

test("a dump is cut into statements at any chunk size", (t) => {
  const sql = [
    "/* a comment; with 'quotes' */\nPRAGMA foreign_keys=OFF;",
    "\nCREATE TABLE t (\n  a TEXT, -- it's; here\n  b TEXT /* and; \"here\" */\n);",
    "\nINSERT INTO t VALUES('it''s; -- not a comment','é格🔐;');",
    "\nINSERT INTO t VALUES('''','/* ; */');",
    '\nCREATE TABLE "odd;name" ([x;y] TEXT, `z;` TEXT);',
    "\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  DELETE FROM t WHERE a = 'x; END;';\n  INSERT INTO t VALUES ('END', new.b);\nEND;",
    "\nCREATE TEMP TRIGGER tr2 AFTER DELETE ON t BEGIN SELECT 1; END;",
    "\nSELECT 1 - -1;",
    "\nCOMMIT;",
  ];
  const file = join(scratch(t), "s.sql");
  writeFileSync(file, sql.join("") + "\n");
  for (const chunk of [1, 2, 3, 5, 7, 64, 4 << 20]) assert.deepEqual([...statements(file, chunk)], sql, `chunks of ${chunk}`);
  writeFileSync(file, "SELECT 1;\nSELECT 'never closed;\n");
  assert.throws(() => [...statements(file)], /middle of a statement/);
});

test("a value written as a literal reads back the same", () => {
  const db = new DatabaseSync(":memory:");
  const values = [null, 0n, -5n, 9007199254740993n, 2n ** 63n - 1n, 0.1, 2.0, -1.5e300, 1e21, "", "it's", "a\u0000b'c", "é格🔐\r\n\t", new Uint8Array([0, 255, 16]), new Uint8Array(0)];
  for (const v of values) {
    const s = db.prepare(`SELECT ${literal(v)} AS v`);
    s.setReadBigInts(true);
    assert.deepEqual((s.get() as { v: unknown }).v, v);
  }
  assert.equal((db.prepare(`SELECT typeof(${literal(Infinity)}) AS t`).get() as { t: string }).t, "real");
});

test("a D1 dump loads in SQLite, full-text tables included", (t) => {
  const r = check(DUMP, join(scratch(t), "check.db"));
  t.after(() => r.db.close());
  assert.deepEqual([r.tables, r.virtual, r.rows], [3, 2, 7]);
  assert.deepEqual(r.count, { papers: 3, comments: 2, reads: 2 });
  const all = rows(r.db);
  assert.deepEqual(all.papers[0], ["2024/001", `It's; a "lattice" -- title`, "line one\nline two\ttab; END;", 9007199254740993n, 0.1, new Uint8Array([0, 255, 16])]);
  assert.deepEqual(match(r.db, "papers_fts", "lattice"), [1]);
  assert.deepEqual(match(r.db, "comments_fts", "sieve"), [9]);
});

test("a dump comes out as SQL a new D1 database imports, and nothing is lost", (t) => {
  const dir = scratch(t);
  const r = check(DUMP, join(dir, "check.db"));
  t.after(() => r.db.close());
  // Rows too long for one D1 statement: text with every kind of awkward character, and a blob.
  const long = "It's é格🔐; -- /* \u0000 */\n".repeat(12_000);
  const blob = new Uint8Array(200_000).map((_, i) => (i * 7) % 256);
  r.db.prepare("INSERT INTO papers VALUES ('2024/900', 'long', ?1, 1, 1.5, ?2)").run(long, blob);
  r.db.prepare("INSERT INTO comments VALUES (11, '2024/900', 'Long', ?1)").run("quasicyclic " + "x y ".repeat(40_000));

  const out = join(dir, "d1.sql");
  const made = toD1(r.db, out);
  assert.deepEqual(made, { tables: 3, rows: 9, fullText: 2, notFilled: [] });

  // As D1 runs an import: one transaction, foreign keys on, no statement over 100 kB.
  const d1 = new DatabaseSync(":memory:");
  t.after(() => d1.close());
  d1.exec("BEGIN");
  let longest = 0;
  for (const sql of statements(out)) {
    longest = Math.max(longest, Buffer.byteLength(sql));
    assert.doesNotMatch(sql, /\bunistr\(|writable_schema|^\s*(BEGIN|COMMIT)\b/i);
    d1.exec(sql);
  }
  d1.exec("COMMIT");
  assert.ok(longest <= STATEMENT_BYTES && STATEMENT_BYTES < 100_000, `longest statement: ${longest} bytes`);

  assert.deepEqual(rows(d1), rows(r.db));
  const schema = (db: DatabaseSync) => db.prepare("SELECT type || ' ' || name AS x FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY x").all().map((x) => (x as { x: string }).x);
  assert.deepEqual(schema(d1), schema(r.db));
  assert.deepEqual(d1.prepare("PRAGMA integrity_check").all().map((x) => (x as { integrity_check: string }).integrity_check), ["ok"]);
  // papers_fts is rebuilt from papers; comments_fts gets its own rows back.
  assert.deepEqual(match(d1, "papers_fts", "lattice"), [1]);
  assert.deepEqual(match(d1, "comments_fts", "sieve OR quasicyclic"), [9, 11]);
  const kept = (db: DatabaseSync) => db.prepare("SELECT rowid || ' ' || title || ' ' || length(body) AS x FROM comments_fts ORDER BY rowid").all().map((x) => (x as { x: string }).x);
  assert.deepEqual(kept(d1), kept(r.db));
  // The triggers are back, and fired on none of the restored rows.
  d1.prepare("INSERT INTO comments VALUES (12, '2024/002', NULL, 'A new note on isogenies')").run();
  assert.deepEqual(match(d1, "comments_fts", "isogenies"), [12]);
  assert.equal((d1.prepare("SELECT count(*) AS n FROM comments_fts").get() as { n: number }).n, 4);
});
