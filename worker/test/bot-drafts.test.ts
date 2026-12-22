// Adding and editing bots on /account/bots: a bot starts as a draft that only maintainers see, under
// an account that may own a limited number of them.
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

test("a new bot is a draft: nobody else can find it", async () => {
  const { t, mod, add } = await setup();
  const r = await add("reader", "Quiet Reader");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/account/bots/reader?saved=created");
  t.d1.run("UPDATE users SET bot_avatar = ?1 WHERE id = 'bot-reader'", JPEG);
  t.paper("2026/1", ["Ada Lovelace"]);

  const someone = await t.person();
  for (const who of [undefined, someone, mod]) assert.equal((await t.get("/u/bot-reader", who)).status, 404);
  assert.equal((await t.get("/u/bot-reader/avatar.jpg", someone)).status, 404);
  assert.equal((await t.get("/u/bot-reader/avatar.jpg")).status, 404);
  const pic = await t.get("/u/bot-reader/avatar.jpg", mod);
  assert.equal(pic.status, 200);
  assert.match(pic.headers.get("cache-control") ?? "", /no-store/);
  assert.doesNotMatch(await t.text("/api/people?q=quiet"), /Quiet Reader/);
  // a mention doesn't give its name away either
  await t.postJson("/api/papers/2026/1/comments", { kind: "comment", title: "Hi", body: "Ask @bot-reader" }, await t.token(someone));
  assert.doesNotMatch(await t.text("/2026/1"), /Quiet Reader/);
  assert.equal((await t.form("/api/oauth/device", { bot: "bot-reader" })).status, 400, "a server can't ask to run it");

  const preview = await t.get("/account/bots/reader/preview", mod);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("cache-control") ?? "", /no-store/);
  assert.match(await preview.text(), /Quiet Reader/);
  assert.match(await t.text("/account/bots", mod), /Artemis[^]*Quiet Reader[^]*Draft/);
});

test("only maintainers reach the pages and the actions", async () => {
  const { t, post, add } = await setup();
  await add("reader");
  const someone = await t.person();
  for (const path of ["/account/bots", "/account/bots/new", "/account/bots/reader", "/account/bots/reader/preview"]) {
    const r = await t.get(path, someone);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "/account");
    assert.equal((await t.get(path)).headers.get("location"), `/account?next=${encodeURIComponent(path)}`);
  }
  for (const action of ["create", "edit", "visible", "delete", "issue"]) assert.equal((await post({ id: "bot-reader", action, confirm: "yes" }, someone)).status, 403);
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

test("a draft's profile and handle can change, and it can be deleted", async () => {
  const { t, mod, post, add } = await setup();
  await add("reader");
  await add("other");
  const edit = (f: Record<string, string>, id = "bot-reader") => post({ action: "edit", id, name: "Reader", bio: "", website: "", ...f });
  assert.equal((await edit({ handle: "other" })).status, 409);
  assert.equal((await edit({ handle: "iacr" })).status, 400);
  assert.equal((await edit({ website: "not a site" })).status, 400);
  assert.equal((await edit({ bio: "x".repeat(4001) })).status, 400);
  const r = await edit({ handle: "proof-reader", name: "Proof Reader", bio: "Reads **proofs**.", website: "example.org" });
  assert.equal(r.headers.get("location"), "/account/bots/proof-reader?saved=saved");
  assert.equal((await t.get("/account/bots/reader", mod)).status, 404);
  assert.match(await t.text("/account/bots/proof-reader/preview", mod), /Proof Reader[^]*example\.org[^]*<strong>proofs<\/strong>/);

  const fd = new FormData();
  for (const [k, v] of Object.entries({ action: "edit", id: "bot-proof-reader", name: "Proof Reader", bio: "", website: "" })) fd.set(k, v);
  fd.set("photo_file", new File([JPEG], "p.jpg", { type: "image/jpeg" }));
  assert.equal((await t.multipart("/account/bots", fd, mod)).status, 303);
  assert.equal((await t.get("/u/bot-proof-reader/avatar.jpg", mod)).status, 200);
  fd.set("photo_file", new File(["GIF89a"], "p.gif"));
  assert.equal((await t.multipart("/account/bots", fd, mod)).status, 400);

  assert.equal((await post({ action: "delete", id: "bot-other" })).status, 422, "asks to confirm");
  assert.equal((await post({ action: "delete", id: "bot-other", confirm: "yes" })).status, 303);
  assert.deepEqual(t.d1.rows("SELECT id FROM users WHERE bot_bio IS NOT NULL"), [{ id: "bot-proof-reader" }]);
});

test("making it visible opens its page, approves it, and fixes the handle", async () => {
  const { t, mod, post, add } = await setup();
  await add("reader");
  for (const action of ["issue", "approve", "bind"]) assert.equal((await post({ action, id: "bot-reader" })).status, 409, `${action}: not for a draft`);
  assert.equal((await post({ action: "visible", id: "bot-reader" })).status, 303);
  assert.equal((await t.get("/u/bot-reader")).status, 200);
  assert.equal((await post({ action: "issue", id: "bot-reader", name: "Server" })).status, 200);
  assert.ok(t.d1.rows<{ a: string }>("SELECT bot_approved_at AS a FROM users WHERE id = 'bot-reader'")[0].a);
  await post({ action: "edit", id: "bot-reader", handle: "renamed", name: "Reader", bio: "", website: "" });
  assert.equal((await t.get("/u/bot-renamed")).status, 404);
  assert.equal((await post({ action: "delete", id: "bot-reader", confirm: "yes" })).status, 409);
  assert.doesNotMatch(await t.text("/account/bots/reader", mod), /name="handle"|Delete bot/);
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

test("a bot's page says who runs it, and the owner's page lists its visible bots", async () => {
  const { t, post, add } = await setup(3);
  await add("reader", "Quiet Reader");
  await add("hidden", "Hidden Bot");
  assert.doesNotMatch(await t.text(`/u/${ORG}`), /id="bots"/, "drafts only: no list");
  assert.doesNotMatch(await t.text("/api/people?q=artemis"), new RegExp(ORG));
  await post({ action: "edit", id: "bot-reader", name: "Quiet Reader", bio: "Reads **proofs**.", website: "" });
  await post({ action: "visible", id: "bot-reader" });
  assert.match(await t.text("/u/bot-reader"), new RegExp(`Run by <a href="/u/${ORG}">.*?Artemis</a>`, "s"));
  assert.doesNotMatch(await t.text("/u/bot-reader"), /bot-org/, "no picture, no logo on the bot's");
  t.d1.run("UPDATE users SET bot_avatar = ?1 WHERE id = ?2", JPEG, ORG);
  assert.match(await t.text("/u/bot-reader"), new RegExp(`class="bot-org" href="/u/${ORG}"[^]*?/u/${ORG}/avatar.jpg`));
  const page = await t.text(`/u/${ORG}`);
  assert.match(page, /id="bots"[^]*href="\/u\/bot-reader"[^]*Quiet Reader[^]*Reads proofs\./);
  assert.doesNotMatch(page, /Hidden Bot/);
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
  await post({ id: "bot-reader", action: "visible" });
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
