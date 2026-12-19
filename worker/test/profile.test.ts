// Profiles (account.ts, auth.ts): on /account a person sets their name, a one-line status, a
// website and which photo shows (an uploaded one, Google's, GitHub's or initials); the public
// profile shows them. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";
import { cleanWebsite, stripJpeg } from "../src/auth";

const location = (r: Response) => r.headers.get("location") ?? "";

/** A tiny JPEG-shaped file: JFIF, an EXIF segment with a "GPS" marker, a comment, then the scan. */
function jpeg(): Uint8Array {
  const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  return new Uint8Array([
    0xff, 0xd8,
    ...seg(0xe0, ascii("JFIF\0\x01\x01")),
    ...seg(0xe1, ascii("Exif\0\0GPS 51.5N 0.1W")),
    ...seg(0xfe, ascii("a comment")),
    ...seg(0xdb, [0, 1, 2, 3]),
    0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0x11, 0x22, 0x33, 0xff, 0xd9,
  ]);
}

test("cleanWebsite takes web addresses only, adding https://", () => {
  assert.equal(cleanWebsite("ada.example.org"), "https://ada.example.org");
  assert.equal(cleanWebsite(" http://ada.example.org/papers "), "http://ada.example.org/papers");
  assert.equal(cleanWebsite(""), null);
  for (const bad of ["javascript:alert(1)", "ftp://x.org", "https://user:pw@x.org", "localhost", "two words.org", "https://x"]) assert.equal(cleanWebsite(bad), undefined, bad);
});

test("stripJpeg drops EXIF and comments, keeps the image", () => {
  const out = stripJpeg(jpeg())!;
  const s = new TextDecoder("latin1").decode(out);
  assert.doesNotMatch(s, /Exif|GPS|a comment/);
  assert.match(s, /JFIF/);
  assert.deepEqual([...out.slice(-2)], [0xff, 0xd9]);
  assert.equal(stripJpeg(new TextEncoder().encode("<svg onload=alert(1)>")), null);
});

test("name, status and website show on the public profile", async () => {
  const t = await testWorker();
  const me = await t.person({ name: "Ada Lovelace" });

  // Saving the name unchanged keeps it following the log-in methods.
  let r = await t.form("/account", { action: "profile", name: "Ada Lovelace", status: "", website: "" }, me);
  assert.equal(r.status, 303);
  assert.equal(t.d1.db.prepare("SELECT custom_name FROM users WHERE id = ?").get(me.id)!.custom_name, null);

  r = await t.form("/account", { action: "profile", name: "Ada  King", status: "Postdoc,\nworking on  lattices", website: "ada.example.org" }, me);
  assert.equal(location(r), "/account?saved=profile");
  assert.match(r.headers.get("set-cookie") ?? "", /oc_login=.*Ada%20King/);
  const page = await t.text(`/u/${me.id}`);
  assert.match(page, /<h1 class="profile-name">Ada King<\/h1>/);
  assert.match(page, /<p class="profile-status">Postdoc, working on lattices<\/p>/);
  assert.match(page, /href="https:\/\/ada\.example\.org" rel="nofollow ugc noopener"/);
  assert.match(page, />ada\.example\.org<\/a>/);

  // A bad website or too long a status: nothing saved, and what was typed stays in the form.
  r = await t.form("/account", { action: "profile", name: "Ada", status: "Fine", website: "javascript:alert(1)" }, me);
  assert.equal(r.status, 400);
  const body = await r.text();
  assert.match(body, /website address doesn’t work/);
  assert.match(body, /value="javascript:alert\(1\)"/);
  r = await t.form("/account", { action: "profile", name: "Ada", status: "x".repeat(101) }, me);
  assert.equal(r.status, 400);
  assert.equal(t.d1.db.prepare("SELECT status FROM users WHERE id = ?").get(me.id)!.status, "Postdoc, working on lattices");

  // Clearing them.
  await t.form("/account", { action: "profile", name: "Ada King", status: " ", website: "" }, me);
  const row = t.d1.db.prepare("SELECT status, website FROM users WHERE id = ?").get(me.id)!;
  assert.deepEqual({ ...row }, { status: null, website: null });
});

test("an uploaded photo: stripped, shown, swapped for initials, removed", async () => {
  const t = await testWorker();
  const me = await t.person({ name: "Ada Lovelace" });
  const other = await t.person({ name: "Someone" });
  const save = (fields: Record<string, string>, file?: Uint8Array) => {
    const fd = new FormData();
    fd.set("action", "profile");
    fd.set("name", "Ada Lovelace");
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    if (file) fd.set("photo_file", new File([file], "me.jpg", { type: "image/jpeg" }));
    return t.multipart("/account", fd, me);
  };

  let r = await save({}, new TextEncoder().encode("not a jpeg"));
  assert.equal(r.status, 400);
  r = await save({ photo: "none" }, jpeg());
  assert.equal(r.status, 303);

  const src = /value="upload" checked>\s*<img class="avatar" src="([^"]+)"/.exec(await t.text("/account", me))![1];
  assert.match(src, new RegExp(`^/u/${me.id}/avatar\\.jpg\\?v=\\d+$`));
  r = await t.get(src);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/jpeg");
  assert.match(r.headers.get("cache-control")!, /public/);
  assert.doesNotMatch(new TextDecoder("latin1").decode(await r.arrayBuffer()), /GPS/);
  assert.match(await t.text(`/u/${me.id}`), new RegExp(`src="/u/${me.id}/avatar\\.jpg`));

  // Initials instead: the photo stays for its owner to pick again, and no one else sees it.
  await save({ photo: "none", status: "" });
  assert.doesNotMatch(await t.text(`/u/${me.id}`), /avatar\.jpg/);
  assert.equal((await t.get(src, other)).status, 404);
  assert.equal((await t.get(src)).status, 404);
  r = await t.get(src, me);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "private, no-store");

  await save({ photo: "upload" });
  assert.equal((await t.get(src)).status, 200);

  r = await t.form("/account", { action: "photo-remove" }, me);
  assert.equal(location(r), "/account?saved=photo-removed");
  assert.equal((await t.get(src, me)).status, 404);
});

test("deleting an account clears its profile; maintainers can clear one", async () => {
  const t = await testWorker();
  const mod = await t.person({ name: "Maintainer", maintainer: true });
  const a = await t.person({ name: "A" });
  const b = await t.person({ name: "B" });
  for (const who of [a, b]) {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ action: "profile", name: "X", status: "Rude", website: "rude.example.org" })) fd.set(k, v);
    fd.set("photo_file", new File([jpeg()], "x.jpg"));
    assert.equal((await t.multipart("/account", fd, who)).status, 303);
  }
  const profile = (id: string) => ({ ...t.d1.db.prepare("SELECT status, website, photo, bot_avatar IS NOT NULL AS has FROM users WHERE id = ?").get(id) });
  const cleared = { status: null, website: null, photo: null, has: 0 };

  await t.form("/account", { action: "delete", confirm: "yes" }, a);
  assert.deepEqual(profile(a.id), cleared);

  assert.match(await t.text(`/review/users/${b.id}`, mod), /Clear status, website and photo/);
  const r = await t.form("/review/act", { kind: "user", target: b.id, action: "clear_profile", back: `/review/users/${b.id}` }, mod);
  assert.equal(r.status, 303);
  assert.deepEqual(profile(b.id), cleared);
  assert.equal(t.d1.db.prepare("SELECT action FROM mod_log WHERE target = ? ORDER BY rowid DESC").get(b.id)!.action, "clear_profile");
});

test("the settings: a page per section, with a menu of the ones the account has", async () => {
  const t = await testWorker();
  const me = await t.person({ name: "Ada" });
  const menu = (page: string) => [...(/<nav class="pills" aria-label="Settings">([^]*?)<\/nav>/.exec(page)?.[1] ?? "").matchAll(/href="([^"]+)"( aria-current="page")?/g)].map((m) => m[1] + (m[2] ? " *" : ""));
  assert.deepEqual(menu(await t.text("/account", me)), ["/account *", "/account/login", "/account/notifications", "/account/papers"]);
  const login = await t.text("/account/login", me);
  assert.deepEqual(menu(login), ["/account", "/account/login *", "/account/notifications", "/account/papers"]);
  assert.match(login, /Log-in methods[^]*Delete account/);
  assert.equal(location(await t.get("/account/maintainer", me)), "/account", "only for maintainers");
  // Signed out: to the log-in page, and back here after.
  assert.equal(location(await t.get("/account/notifications")), "/account?next=%2Faccount%2Fnotifications");
  // A form that fails comes back in its own section.
  const r = await t.form("/account/login", { action: "delete" }, me);
  assert.equal(r.status, 422);
  assert.match(await r.text(), /Tick the box to confirm[^]*Log-in methods/);
});
