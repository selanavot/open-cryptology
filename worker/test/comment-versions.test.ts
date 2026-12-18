// Comments are pinned to the version of the paper they are about (comments.version), and the page
// marks those about another version than the current one. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testWorker, type TestWorker } from "./harness";

const ID = "2025/542";
const OLD = "20250301T120000Z";
const NEW = "20250901T080000Z";

/** A paper with two stored copies; the newer one is the PDF we serve. */
function twoVersions(t: TestWorker, o: { stale?: boolean; added?: string } = {}) {
  t.paper(ID, ["Ada", "Bob"]);
  const added = o.added ?? "2026-11-17T00:00:00Z";
  const v = (stamp: string, captured: string) =>
    t.d1.run(
      "INSERT INTO versions (paper_id, stamp, r2_key, sha256, size, source, captured_at, added_at) VALUES (?1, ?2, ?3, ?4, 1000, 'wayback', ?5, ?6)",
      ID, stamp, `pdf/${ID}/${stamp}.pdf`, `sha-${stamp}`, captured, added,
    );
  v(OLD, "2025-03-01T12:00:00Z");
  v(NEW, "2025-09-01T08:00:00Z");
  t.d1.run("UPDATE papers SET pdf_key = ?2, pdf_sha256 = ?3, pdf_maybe_stale = ?4 WHERE id = ?1", ID, `pdf/${ID}/${NEW}.pdf`, `sha-${NEW}`, o.stale ? 1 : 0);
}

const versionOf = (t: TestWorker, id: number) => t.d1.rows<{ version: string | null }>("SELECT version FROM comments WHERE id = ?1", id)[0].version;
const idFrom = (r: Response) => Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);
type CommentJson = { id: number; version: { stamp?: string; v?: number; url?: string; captured_at?: string; current: boolean | null } | null };

test("a new post is about the current version, and shows no marker", async () => {
  const t = await testWorker();
  twoVersions(t);
  const me = await t.person();
  const id = idFrom(await t.form(`/${ID}/comments`, { title: "Lemma 3", body: "Is it tight?" }, me));
  assert.equal(versionOf(t, id), NEW);
  assert.doesNotMatch(await t.text(`/${ID}`), /class="cm-ver"/);
  const j = (await (await t.get(`/api/comments/${id}`)).json()) as CommentJson;
  assert.deepEqual(j.version, { stamp: NEW, captured_at: "2025-09-01T08:00:00Z", url: `https://opencryptology.test/${ID}/versions/${NEW}.pdf`, current: true });
});

test("an agent says a post is about an earlier version; replies follow it; edits keep it", async () => {
  const t = await testWorker();
  twoVersions(t);
  const me = await t.person();
  const agent = await t.token(me);
  const url = `https://opencryptology.test/${ID}/versions/${OLD}.pdf`;
  const r = await t.postJson(`/api/papers/${ID}/comments`, { title: "Old proof", body: "Theorem 2 fails.", version: url }, agent);
  assert.equal(r.status, 201);
  const post = (await r.json()) as CommentJson;
  assert.equal(post.version?.stamp, OLD);
  assert.equal(post.version?.current, false);

  // The stamp alone works too.
  const r2 = await t.postJson(`/api/papers/${ID}/comments`, { title: "Also", body: "x", version: OLD }, agent);
  assert.equal(((await r2.json()) as CommentJson).version?.stamp, OLD);

  // A reply takes its parent's version unless given one.
  const reply = idFrom(await t.form(`/${ID}/comments`, { body: "Agreed.", reply_to: String(post.id) }, me));
  assert.equal(versionOf(t, reply), OLD);
  const r3 = await t.postJson(`/api/papers/${ID}/comments`, { body: "Still there in the new one.", reply_to: post.id, version: NEW }, agent);
  assert.equal(((await r3.json()) as CommentJson).version?.stamp, NEW);

  const page = await t.text(`/${ID}`);
  // The post is marked, linked to that copy; the reply on the same version isn't marked again.
  assert.match(page, new RegExp(`id="comment-${post.id}"[\\s\\S]*?<a class="cm-ver" href="/${ID}/versions/${OLD}.pdf" rel="nofollow">on the <time datetime="2025-03-01T12:00:00Z">`));
  assert.equal(page.match(/class="cm-ver"/g)?.length, 2, "the two posts about the old copy, not the replies");

  // Edits don't change it.
  assert.equal((await t.postJson(`/api/comments/${post.id}`, { body: "Theorem 2 fails, see below." }, agent, "PATCH")).status, 200);
  assert.equal(versionOf(t, post.id), OLD);
});

test("an unknown version is refused", async () => {
  const t = await testWorker();
  twoVersions(t);
  const agent = await t.token(await t.person());
  for (const version of ["20240101T000000Z", "latest", 2, `https://opencryptology.test/2025/999/versions/${OLD}.pdf`]) {
    const r = await t.postJson(`/api/papers/${ID}/comments`, { title: "T", body: "b", version }, agent);
    assert.equal(r.status, 400, String(version));
    assert.equal(((await r.json()) as { error: string }).error, "bad_version");
  }
  assert.equal(t.d1.rows("SELECT 1 FROM comments").length, 0);
});

test("while the PDF may be outdated, new comments aren't pinned unless the version is named", async () => {
  const t = await testWorker();
  twoVersions(t, { stale: true });
  const me = await t.person();
  const id = idFrom(await t.form(`/${ID}/comments`, { title: "T", body: "b" }, me));
  assert.equal(versionOf(t, id), null);
  const r = await t.postJson(`/api/papers/${ID}/comments`, { title: "T", body: "b", version: NEW }, await t.token(me));
  assert.equal(((await r.json()) as CommentJson).version?.stamp, NEW);
});

test("manuscripts: comments are about a version number, v2 being current", async () => {
  const t = await testWorker();
  const me = await t.person();
  const MS = "2026-11-15/3";
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, '2026-11-15', 3, ?2, '2026-11-15T10:00:00Z')", MS, me.id);
  for (const v of [1, 2])
    t.d1.run(
      "INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?1, ?2, 'A manuscript', '[\"Ada\"]', 'Abstract.', 'pdf', ?3, ?4, 10, ?5)",
      MS, v, `manuscripts/${v}.pdf`, `s${v}`, `2026-11-1${4 + v}T10:00:00Z`,
    );
  const agent = await t.token(me);
  const a = (await (await t.postJson(`/api/manuscripts/${MS}/comments`, { title: "On v1", body: "b", version: "v1" }, agent)).json()) as CommentJson;
  assert.deepEqual(a.version, { v: 1, created_at: "2026-11-15T10:00:00Z", url: "https://opencryptology.test/2026-11-15/3/v1.pdf", current: false });
  const b = (await (await t.postJson(`/api/manuscripts/${MS}/comments`, { title: "Now", body: "b" }, agent)).json()) as CommentJson;
  assert.equal(b.version?.v, 2);
  assert.equal((await t.postJson(`/api/manuscripts/${MS}/comments`, { title: "T", body: "b", version: 3 }, agent)).status, 400);
  const page = await t.text(`/${MS}`);
  assert.match(page, /<a class="cm-ver" href="\/2026-11-15\/3\/v1\.pdf" rel="nofollow">on v1<\/a>/);
  assert.equal(page.match(/class="cm-ver"/g)?.length, 1);
});

test("the schema's backfill pins old comments only where it is unambiguous", async () => {
  const SCHEMA = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "schema.sql");
  const schema = readFileSync(SCHEMA, "utf8");
  const updates = schema.slice(schema.indexOf("-- comment versions")).split("\n").filter((l) => !l.startsWith("--") && !l.startsWith("ALTER")).join("\n");

  const t = await testWorker();
  twoVersions(t, { added: "2026-11-17T00:00:00Z" });
  const me = await t.person();
  const MS = "2026-11-15/3";
  t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, '2026-11-15', 3, ?2, '2026-11-15T10:00:00Z')", MS, me.id);
  for (const v of [1, 2])
    t.d1.run(
      "INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?1, ?2, 'M', '[]', 'A.', 'pdf', ?3, ?4, 10, ?5)",
      MS, v, `manuscripts/${v}.pdf`, `s${v}`, `2026-11-1${4 + v}T10:00:00Z`,
    );
  const add = (target: string, at: string) =>
    Number(t.d1.run("INSERT INTO comments (target, user_id, body, created_at) VALUES (?1, ?2, 'b', ?3)", target, me.id, at).lastInsertRowid);
  const beforeCopies = add(ID, "2026-11-10T00:00:00Z"); // copies were added after it: which one the writer saw is unknown
  const afterCopies = add(ID, "2026-11-20T00:00:00Z");
  const onV1 = add(MS, "2026-11-15T12:00:00Z");
  const onV2 = add(MS, "2026-11-17T12:00:00Z");
  t.d1.db.exec(updates);
  assert.equal(versionOf(t, beforeCopies), null);
  assert.equal(versionOf(t, afterCopies), NEW);
  assert.equal(versionOf(t, onV1), "1");
  assert.equal(versionOf(t, onV2), "2");

  // A paper flagged as possibly outdated is left alone.
  t.d1.run("UPDATE comments SET version = NULL");
  t.d1.run("UPDATE papers SET pdf_maybe_stale = 1");
  t.d1.db.exec(updates);
  assert.equal(versionOf(t, afterCopies), null);
});
