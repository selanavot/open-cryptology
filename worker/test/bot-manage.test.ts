// Adding, editing and deleting bots on /account/bots: a bot is public once added, under an account that
// may own a limited number of them, and can be deleted until it has posted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeAccounts, deleteAccount } from "../src/auth";
import { testWorker, type Who } from "./harness";

const ORG = "artemisworks";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9]);

async function setup(limit = 2) {
  const t = await testWorker();
  const mod = await t.person({ maintainer: true });
  t.d1.run("INSERT INTO users (id, custom_name, created_at, bot_limit) VALUES (?1, 'Artemis', ?2, ?3)", ORG, new Date().toISOString(), limit);
  const post = (fields: Record<string, string>, who: Who | undefined = mod) => t.form("/account/bots", fields, who);
  const add = (handle: string, name = "Reader", who?: Who) => post({ action: "create", owner: ORG, handle, name }, who);
  return { t, mod, post, add };
}

/** The add form, with a picture. */
function addForm(f: Record<string, string>, picture: BlobPart = JPEG) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ action: "create", owner: ORG, handle: "reader", name: "Quiet Reader", bio: "", website: "", ...f })) fd.set(k, v);
  fd.set("photo_file", new File([picture], "p.jpg", { type: "image/jpeg" }));
  return fd;
}

test("a new bot is public at once, with all that was filled in", async () => {
  const { t, mod } = await setup();
  assert.match(await t.text(`/account/org/${ORG}/bots/new`, mod), /name="photo_file"[^]*name="handle"[^]*name="bio"[^]*name="website"[^]*Add bot/);
  const r = await t.multipart("/account/bots", addForm({ bio: "Reads **proofs**.", website: "example.org" }), mod);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/account/bots/reader?saved=created");
  assert.match(await t.text("/u/bot-reader"), /Quiet Reader[^]*example\.org[^]*<strong>proofs<\/strong>/);
  assert.equal((await t.get("/u/bot-reader/avatar.jpg")).status, 200);
  assert.match(await t.text("/api/people?q=quiet"), /Quiet Reader/);
  assert.match(await t.text("/account/bots", mod), /Artemis[^]*Quiet Reader/);
  assert.ok(t.d1.rows<{ a: string }>("SELECT bot_approved_at AS a FROM users WHERE id = 'bot-reader'")[0].a, "its organization may run bots, so it is approved");
});

test("a bad form adds nothing and keeps what was typed", async () => {
  const { t, mod } = await setup();
  for (const f of [{ website: "not a site" }, { bio: "x".repeat(4001) }, { handle: "iacr" }]) {
    const r = await t.multipart("/account/bots", addForm(f), mod);
    assert.equal(r.status, 400);
    assert.match(await r.text(), /value="Quiet Reader"/);
  }
  assert.equal((await t.multipart("/account/bots", addForm({}, "GIF89a"), mod)).status, 400);
  assert.equal(t.d1.rows("SELECT id FROM users WHERE bot_bio IS NOT NULL").length, 0);
});

test("only maintainers reach the pages and the actions", async () => {
  const { t, post, add } = await setup();
  await add("reader");
  const someone = await t.person();
  for (const path of ["/account/bots", "/account/bots/new", "/account/bots/reader"]) {
    const r = await t.get(path, someone);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "/account");
    assert.equal((await t.get(path)).headers.get("location"), `/account?next=${encodeURIComponent(path)}`);
  }
  for (const action of ["create", "edit", "delete", "issue"]) assert.equal((await post({ id: "bot-reader", action, confirm: "yes" }, someone)).status, 403);
  assert.doesNotMatch(await t.text("/account", someone), /account\/bots/);
});

test("an owner's limit holds, and handles are checked", async () => {
  const { t, post, add } = await setup(1);
  for (const h of ["", "-x", "a b", "new", "iacr-bot", "eprint", "my-open-cryptology", "x".repeat(41)]) assert.equal((await add(h)).status, 400, h);
  assert.equal((await add("reader", " ")).status, 400);
  assert.equal((await post({ action: "create", owner: (await t.person()).id, handle: "x", name: "X" })).status, 400, "not an owner");
  assert.equal((await add("reader")).status, 303);
  const again = await add("reader", "Typed <name>");
  assert.equal(again.status, 409);
  assert.match(await again.text(), /already in use[^]*value="Typed &lt;name&gt;"/, "what was typed stays");
  const full = await add("second");
  assert.equal(full.status, 409);
  assert.match(await full.text(), /Artemis already has 1 bots?\./);
  assert.equal(t.d1.rows("SELECT id FROM users WHERE bot_bio IS NOT NULL").length, 1);
});

test("a bot's profile can change, but not its handle", async () => {
  const { t, mod, post, add } = await setup();
  await add("reader");
  const edit = (f: Record<string, string>) => post({ action: "edit", id: "bot-reader", name: "Reader", bio: "", website: "", ...f });
  assert.equal((await edit({ website: "not a site" })).status, 400);
  assert.equal((await edit({ bio: "x".repeat(4001) })).status, 400);
  assert.equal((await edit({ handle: "renamed", name: "Proof Reader", bio: "Reads **proofs**.", website: "example.org" })).headers.get("location"), "/account/bots/reader?saved=saved");
  assert.equal((await t.get("/u/bot-renamed")).status, 404);
  assert.match(await t.text("/u/bot-reader"), /Proof Reader[^]*example\.org[^]*<strong>proofs<\/strong>/);
  assert.doesNotMatch(await t.text("/account/bots/reader", mod), /name="handle"/);
  assert.equal((await t.multipart("/account/bots", addForm({ action: "edit", id: "bot-reader" }), mod)).status, 303);
  assert.equal((await t.get("/u/bot-reader/avatar.jpg")).status, 200);
  assert.equal((await t.multipart("/account/bots", addForm({ action: "edit", id: "bot-reader" }, "GIF89a"), mod)).status, 400);
});

test("a bot can be deleted until it has posted", async () => {
  const { t, mod, post, add } = await setup();
  t.paper("2026/001", ["Ada Lovelace"]);
  await add("reader");
  const key = async () => ((await (await post({ action: "issue", id: "bot-reader", name: "Server" })).json()) as { access_token: string }).access_token;
  const old = await key();
  const page = await t.text("/account/bots/reader", mod);
  assert.match(page, /Delete bot…/);
  assert.doesNotMatch(page, /Retire bot/);
  // a reader's request for a run isn't the bot's doing
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, updated_at) VALUES ('bot-reader', '2026/001', 'x', 'requested', 'x')");
  assert.equal((await post({ action: "delete", id: "bot-reader" })).status, 422, "asks to confirm");
  assert.equal((await post({ action: "delete", id: "bot-reader", confirm: "yes" })).status, 303);
  assert.equal((await t.get("/u/bot-reader")).status, 404);
  assert.deepEqual([t.d1.rows("SELECT 1 FROM api_tokens WHERE user_id = 'bot-reader'"), t.d1.rows("SELECT 1 FROM scans")], [[], []]);

  // the handle is free again, and the old bot's key doesn't work for the new one
  assert.equal((await add("reader")).status, 303);
  assert.equal((await t.get("/api/me", { id: "bot-reader", token: old } as Who)).status, 401);
  const token = await key();
  t.d1.run("INSERT INTO comments (target, user_id, kind, title, body, state, created_at) VALUES ('2026/001', 'bot-reader', 'comment', 'Hi', '', 'hidden', 'x')");
  const no = await post({ action: "delete", id: "bot-reader", confirm: "yes" });
  assert.equal(no.status, 409, "a hidden comment counts too");
  assert.match(await no.text(), /only be retired[^]*Retire bot…/);
  assert.equal((await t.get("/api/me", { id: "bot-reader", token } as Who)).status, 200, "a refused deletion ends nothing");
  t.d1.run("DELETE FROM comments");
  t.d1.run("INSERT INTO scans (bot_id, target, version, state, updated_at) VALUES ('bot-reader', '2026/001', 'x', 'done', 'x')");
  assert.equal((await post({ action: "delete", id: "bot-reader", confirm: "yes" })).status, 409, "nor after a scan");
});

test("bots follow their owner's account when it is merged, and go to the maintainers when it is deleted", async () => {
  const { t, add } = await setup();
  await add("reader");
  const kept = await t.person();
  await mergeAccounts(t.env, kept.id, ORG, "offer");
  const owner = () => t.d1.rows<{ o: string | null }>("SELECT bot_owner AS o FROM users WHERE id = 'bot-reader'")[0].o;
  assert.equal(owner(), kept.id);
  assert.equal(t.d1.rows<{ n: number }>("SELECT bot_limit AS n FROM users WHERE id = ?1", kept.id)[0].n, 2);
  await deleteAccount(t.env, kept.id);
  assert.equal(owner(), null);
});

test("a bot's page says who runs it, and the owner's page lists its bots", async () => {
  const { t, post, add } = await setup(3);
  assert.doesNotMatch(await t.text(`/u/${ORG}`), /id="bots"/, "none yet: no list");
  assert.doesNotMatch(await t.text("/api/people?q=artemis"), new RegExp(ORG));
  await add("reader", "Quiet Reader");
  await post({ action: "edit", id: "bot-reader", name: "Quiet Reader", bio: "Reads **proofs**.", website: "" });
  assert.match(await t.text("/u/bot-reader"), new RegExp(`Run by <a href="/u/${ORG}">.*?Artemis</a>`, "s"));
  assert.doesNotMatch(await t.text("/u/bot-reader"), /bot-org/, "no picture, no logo on the bot's");
  t.d1.run("UPDATE users SET bot_avatar = ?1 WHERE id = ?2", JPEG, ORG);
  assert.match(await t.text("/u/bot-reader"), new RegExp(`class="bot-org" href="/u/${ORG}"[^]*?/u/${ORG}/avatar.jpg`));
  const page = await t.text(`/u/${ORG}`);
  assert.match(page, /id="bots"[^]*href="\/u\/bot-reader"[^]*Quiet Reader[^]*Reads proofs\./);
  // the same header as a bot's, and what it says about itself below, in paragraphs
  t.d1.run("UPDATE users SET status = ?1, website = 'https://artemis.example' WHERE id = ?2", "A **lab**.\nSecond part.", ORG);
  assert.match(await t.text(`/u/${ORG}`), /class="ms-profile-head"[^]*artemis\.example[^]*<\/header>\s*<p class="bot-bio">A <strong>lab<\/strong>\.<\/p><p class="bot-bio">Second part\.<\/p>/);
  assert.match(await t.text("/api/people?q=artemis"), new RegExp(ORG));
  t.d1.run("UPDATE users SET suspended_at = ?1 WHERE id = ?2", new Date().toISOString(), ORG);
  assert.doesNotMatch(await t.text("/u/bot-reader"), /Run by/);
});

test("on a paper, a bot's scan row and comments show who runs it", async () => {
  const { t, post, add } = await setup();
  await add("reader");
  t.d1.run("UPDATE users SET bot_avatar = ?1 WHERE id = ?2", JPEG, ORG);
  t.paper("2026/001", ["Ada Lovelace"]);
  t.d1.run("INSERT INTO comments (target, user_id, kind, title, body, created_at) VALUES ('2026/001', 'bot-reader', 'comment', 'Hi', 'Read it.', ?1)", new Date().toISOString());

  const row = new RegExp(`class="scan-org" href="/u/${ORG}" title="Run by Artemis"`);
  assert.match(await t.text("/2026/001/scans"), row);
  assert.match(await t.text("/2026/001"), /title="Reader, run by Artemis"[^]*?class="avatar cm-org"/);

  // an owner that is suspended isn't named
  t.d1.run("UPDATE users SET suspended_at = ?2 WHERE id = ?1", ORG, new Date().toISOString());
  assert.doesNotMatch(await t.text("/2026/001/scans"), /scan-org/);
});
