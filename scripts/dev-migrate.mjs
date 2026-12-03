#!/usr/bin/env node
// Bring a local D1 state up to db/schema.sql. scripts/dev.sh runs it before wrangler dev.
//   node scripts/dev-migrate.mjs <worker/.wrangler/state dir>
// Runs every statement of db/schema.sql on the state's D1 file, one at a time, and skips the ones
// that already ran ("already exists", "duplicate column"); a backfill UPDATE runs only with the
// ALTER before it. (`wrangler d1 execute --file` stops at the first statement that already ran.)
// A state with no D1 file yet is left alone: npm run db:init makes one.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const state = process.argv[2];
if (!state) {
  console.error("usage: node scripts/dev-migrate.mjs <worker/.wrangler/state dir>");
  process.exit(2);
}
const dir = join(state, "v3", "d1", "miniflare-D1DatabaseObject");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite") : [];

const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "db", "schema.sql"), "utf8");
const statements = schema
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .split(/;\s*\n/)
  .map((s) => s.trim())
  .filter(Boolean);
const done = /already exists|duplicate column/;

const objects = (db) => db.prepare("SELECT count(*) AS n FROM sqlite_master").get().n;

for (const f of files) {
  const db = new DatabaseSync(join(dir, f));
  db.exec("PRAGMA busy_timeout = 5000");
  const before = objects(db);
  let altered = 0;
  let lastAlterRan = false; // a backfill (UPDATE) runs only right after its ALTER ran
  for (const s of statements) {
    const alter = /^ALTER\b/i.test(s);
    if (/^UPDATE\b/i.test(s) && !lastAlterRan) continue;
    try {
      db.exec(s);
      if (alter) altered++, (lastAlterRan = true);
    } catch (e) {
      if (alter) lastAlterRan = false;
      if (!done.test(String(e.message))) {
        console.error(`dev-migrate: ${f}: ${e.message}\n  in: ${s.split("\n")[0]}`);
        process.exitCode = 1;
      }
    }
  }
  const created = objects(db) - before;
  db.close();
  if (created || altered) console.error(`dev-migrate: local D1 brought up to db/schema.sql (${created} new tables/indexes, ${altered} new columns)`);
}
