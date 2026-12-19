// New versions and withdrawal of original manuscripts (manuscripts.ts publishVersion and
// withdrawManuscript): by the uploader only, from the site's form and the agents' API.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { testWorker, type TestWorker, type Who } from "./harness";
import { makePdf } from "./makepdf";
import { phraseLikes } from "../src/manuscripts";

const pdf = (text: string) => new File([makePdf({ pages: [[text, "Ada Lovelace"]] })], "paper.pdf", { type: "application/pdf" });
const day = () => new Date().toISOString().slice(0, 10);

function form(text: string, f: { title?: string; authors?: [string, string?][]; of?: string } = {}) {
  const fd = new FormData();
  fd.set("file", pdf(text));
  fd.set("title", f.title ?? "On Lattices");
  for (const [name, email] of f.authors ?? [["Ada Lovelace"]]) {
    fd.append("author", name);
    fd.append("author_orcid", "");
    fd.append("author_email", email ?? "");
  }
  fd.set("abstract", "We study lattices.");
  fd.set("agree", "yes");
  if (f.of) fd.set("of", f.of);
  return fd;
}
const apiForm = (text: string, meta: object = {}) => {
  const fd = new FormData();
  fd.set("file", pdf(text));
  fd.set("metadata", JSON.stringify({ title: "On Lattices", authors: ["Ada Lovelace"], abstract: "We study lattices.", license: "CC-BY-4.0", ...meta }));
  return fd;
};
async function posted(t: TestWorker, who: Who, f?: Parameters<typeof form>[1]) {
  const r = await t.multipart("/submit", form("version one", f), who);
  assert.equal(r.status, 303, await r.clone().text());
  return r.headers.get("location")!.slice(1);
}
type Ms = { version: number; title: string; versions: { v: number; pdf_url: string; sha256: string }[]; withdrawn: { reason: string | null } | null; error?: string; duplicate?: boolean };
const get = async (t: TestWorker, id: string) => (await (await t.get(`/api/manuscripts/${id}`)).json()) as Ms;

test("the uploader's links stay hidden from everyone else: the stylesheet doesn't undo their hidden attribute", () => {
  const css = readFileSync(new URL("../public/static/style.css", import.meta.url), "utf8");
  assert.match(css, /^\.meta-links\[hidden\] \{ display: none; \}/m);
});

test("the uploader posts a new version from the form; the old one keeps its link", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const id = await posted(t, ada);
  const page = await t.text(`/${id}`);
  assert.match(page, new RegExp(`data-uploader="${ada.id}" hidden><a href="/submit\\?of=${id}"`));
  const fresh = await t.text(`/submit?of=${id}`, ada);
  assert.match(fresh, /value="On Lattices"/);
  assert.match(fresh, new RegExp(`name="of" value="${id}"`));

  const r = await t.multipart("/submit", form("version two", { title: "On Lattices, Revised", of: id }), ada);
  assert.equal(r.status, 303, await r.clone().text());
  assert.equal(r.headers.get("location"), `/${id}?comment=seen`);
  const j = await get(t, id);
  assert.deepEqual([j.version, j.title, j.versions.map((v) => v.v)], [2, "On Lattices, Revised", [2, 1]]);
  const bytes = async (p: string) => new TextDecoder("latin1").decode(await (await t.get(p)).arrayBuffer());
  assert.match(await bytes(`/${id}.pdf`), /version two/);
  assert.match(await bytes(`/${id}/v2.pdf`), /version two/);
  assert.match(await bytes(`/${id}/v1.pdf`), /version one/);
  assert.deepEqual(t.d1.rows<{ type: string; data: string }>("SELECT type, data FROM events ORDER BY id").map((e) => [e.type, e.data]), [["manuscript.new", '{"version":1}'], ["manuscript.version", '{"version":2}']]);

  // Sent again (a double click): not a third version.
  await t.multipart("/submit", form("version two", { title: "On Lattices, Revised", of: id }), ada);
  assert.equal((await get(t, id)).version, 2);
});

test("nobody else can add a version or withdraw", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const eve = await t.person({ name: "Eve" });
  const id = await posted(t, ada);
  assert.equal((await t.get(`/submit?of=${id}`, eve)).status, 403);
  assert.equal((await t.multipart("/submit", form("mine now", { of: id }), eve)).status, 403);
  assert.equal((await t.get(`/manuscripts/withdraw?id=${id}`, eve)).status, 403);
  const agent = await t.token(eve);
  const v = await t.multipart(`/api/manuscripts/${id}/versions`, apiForm("mine now"), agent);
  assert.deepEqual([v.status, ((await v.json()) as Ms).error], [403, "not_yours"]);
  assert.equal((await t.postJson(`/api/manuscripts/${id}/withdraw`, {}, agent)).status, 403);
  assert.equal((await t.multipart("/submit", form("x", { of: `${day()}/99` }), ada)).status, 404);
  const j = await get(t, id);
  assert.deepEqual([j.version, j.withdrawn], [1, null]);
  // Signed out: log in first, then back to the form.
  assert.equal((await t.get(`/submit?of=${id}`)).headers.get("location"), `/account?next=${encodeURIComponent(`/submit?of=${id}`)}`);
});

test("an agent posts a version, by the rules for a manuscript; GET says how", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const id = await posted(t, ada);
  const agent = await t.token(ada);
  const url = `/api/manuscripts/${id}/versions`;
  const bad = await t.multipart(url, apiForm("version two", { license: "" }), agent);
  assert.deepEqual([bad.status, ((await bad.json()) as Ms).error], [400, "license_not_accepted"]);
  const r = await t.multipart(url, apiForm("version two"), agent);
  assert.equal(r.status, 201);
  assert.equal(((await r.json()) as Ms).version, 2);
  const again = await t.multipart(url, apiForm("version two"), agent);
  assert.deepEqual([again.status, ((await again.json()) as Ms).duplicate], [200, true]);
  assert.equal((await t.get(url)).status, 405);
});

test("changed authors: linked accounts keep their author, private emails are kept", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const bob = await t.person({ name: "Bob Babbage" });
  const cy = await t.person({ name: "Cy" });
  const id = await posted(t, ada, { authors: [["Ada Lovelace", "ada@lab.test"], ["Bob Babbage", "bob@lab.test"], ["Cy"]] });
  for (const [who, pos] of [[bob, 1], [cy, 2]] as const) // Ada, the uploader, is linked already
    t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, ?3, 'maintainer', '2026-11-15T00:00:00Z')", id, who.id, pos);
  const r = await t.multipart("/submit", form("version two", { of: id, authors: [["Bob Babbage"], ["Ada Lovelace", "ada@new.test"], ["Dee"]] }), ada);
  assert.equal(r.status, 303);
  const pos = new Map(t.d1.rows<{ user_id: string; position: number | null }>("SELECT user_id, position FROM paper_authors WHERE target = ?1", id).map((x) => [x.user_id, x.position]));
  assert.deepEqual([pos.get(ada.id), pos.get(bob.id), pos.get(cy.id)], [1, 0, null]);
  assert.deepEqual(t.d1.rows("SELECT v, position, email FROM manuscript_author_emails WHERE v = 2 ORDER BY position").map((x) => ({ ...(x as object) })), [
    { v: 2, position: 0, email: "bob@lab.test" },
    { v: 2, position: 1, email: "ada@new.test" },
  ]);
  assert.doesNotMatch(await t.text(`/submit?of=${id}`, ada), /@(lab|new)\.test/);
});

test("withdrawing: a notice with the reason, versions stay, nothing more is added", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const id = await posted(t, ada);
  assert.match(await t.text(`/manuscripts/withdraw?id=${id}`, ada), /can't be undone/);
  const fd = new FormData();
  fd.set("id", id);
  fd.set("reason", "Lemma 3 is <wrong>.");
  const r = await t.multipart("/manuscripts/withdraw", fd, ada);
  assert.equal(r.status, 303);
  const page = await t.text(`/${id}`);
  assert.match(page, /<strong>Withdrawn<\/strong> by the uploader on .*: Lemma 3 is &lt;wrong&gt;\./);
  assert.doesNotMatch(page, /data-uploader/);
  assert.equal((await t.get(`/${id}.pdf`)).headers.get("x-withdrawn"), "1");
  assert.equal((await get(t, id)).withdrawn?.reason, "Lemma 3 is <wrong>.");
  const agent = await t.token(ada);
  const v = await t.multipart(`/api/manuscripts/${id}/versions`, apiForm("version two"), agent);
  assert.deepEqual([v.status, ((await v.json()) as Ms).error], [409, "withdrawn"]);
  assert.equal((await t.postJson(`/api/manuscripts/${id}/withdraw`, {}, agent)).status, 409);
  assert.deepEqual(t.d1.rows<{ type: string }>("SELECT type FROM events ORDER BY id").map((e) => e.type), ["manuscript.new", "manuscript.withdrawn"]);
});

test("an agent withdraws, with or without a reason", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const id = await posted(t, ada);
  const agent = await t.token(ada);
  assert.equal((await t.postJson(`/api/manuscripts/${id}/withdraw`, { reason: 3 }, agent)).status, 400);
  const r = await t.postJson(`/api/manuscripts/${id}/withdraw`, {}, agent);
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as Ms).withdrawn?.reason, null);
});

test("search finds a manuscript by its whole long title in quotes", async () => {
  const t = await testWorker();
  const ada = await t.person({ name: "Ada Lovelace" });
  const title = "Scalable Verification of Zero-Knowledge Protocols with Worst-Case Logarithmic Overhead";
  const id = await posted(t, ada, { title });
  const found = async (q: string) => {
    const r = await t.get(`/search?q=${encodeURIComponent(q)}`);
    assert.equal(r.status, 200, q);
    return (await r.text()).includes(`href="/${id}"`);
  };
  assert.equal(await found(`"${title}"`), true);
  assert.equal(await found(`title:"${title}"`), true);
  assert.equal(await found(`"${title.replace("Worst", "Best")}"`), false);
  assert.equal(await found(`"${title.replace("of Zero", "Zero")}"`), false);
  assert.equal(await found("a".repeat(120)), false);
  const api = await t.get(`/api/search?q=${encodeURIComponent(`title:"${title}"`)}&sort=new`);
  assert.equal(api.status, 200);
  assert.match(await api.text(), new RegExp(id));
});

test("a long phrase becomes short patterns that overlap by a word", () => {
  assert.deepEqual(phraseLikes(["zero", "knowledge"]), ["%zero_knowledge%"]);
  const ws = "scalable verification of zero knowledge protocols with worst case overhead".split(" ");
  assert.deepEqual(phraseLikes(ws), ["%scalable_verification_of_zero_knowledge%", "%knowledge_protocols_with_worst_case_overhead%"]);
  for (const l of phraseLikes(["é".repeat(40), "b", "c".repeat(60), "d"])) assert.ok(new TextEncoder().encode(l).length <= 50, l);
});
