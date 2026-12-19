// Authorship (authors.ts, authormatch.ts): linking accounts to papers through ORCID, the uploader's
// iDs and the maintainers; the public pages; and the log every change writes.
// ORCID's API is faked (fetch is replaced). Run: npm --prefix worker test
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { testWorker, type TestWorker, type Who } from "./harness";
import { makePdf } from "./makepdf";
import { eprintIdOf, matchingPositions, nameMatches, normTitle, sameTitle, type OrcidWork } from "../src/authormatch";
import { emailUnvouchedLinks } from "../src/authors";

const ADA = "0000-0002-1825-0097"; // ORCID's documented example iD
const BOB = "0000-0001-5109-3700";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------------------------------------
// fake ORCID

interface FakeWork {
  title: string;
  url?: string;
  doi?: string;
  self?: boolean;
  tool?: boolean; // imported through a search-and-link tool (Scopus)
}
const records = new Map<string, { given: string; family: string; works: FakeWork[] }>();
let orcidDown = false;

function fakeOrcid() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input instanceof Request ? input.url : input);
    const m = /^https:\/\/pub\.orcid\.org\/v3\.0\/([\dX-]+)\/(person|works)$/.exec(u);
    if (!m) throw new Error(`unexpected fetch ${u}`);
    const r = records.get(m[1]);
    if (orcidDown || !r) return new Response("{}", { status: orcidDown ? 503 : 404 });
    if (m[2] === "person") return Response.json({ name: { "given-names": { value: r.given }, "family-name": { value: r.family } } });
    return Response.json({
      group: r.works.map((w, i) => ({
        "work-summary": [
          {
            "put-code": 1000 + i,
            title: { title: { value: w.title } },
            url: w.url ? { value: w.url } : null,
            "external-ids": { "external-id": w.doi ? [{ "external-id-type": "doi", "external-id-value": w.doi }] : [] },
            source: w.self
              ? { "source-orcid": { path: m[1] }, "source-client-id": null, "source-name": { value: `${r.given} ${r.family}` } }
              : w.tool
                ? { "source-orcid": null, "source-client-id": { path: "0000-0002-5982-8983" }, "source-name": { value: "Scopus - Elsevier" } }
                : { "source-orcid": null, "source-client-id": { path: "0000-0001-9884-1913" }, "source-name": { value: "Crossref" } },
          },
        ],
      })),
    });
  }) as typeof fetch;
}

/** A worker with dev sign-ins, a fake ORCID, and two ePrint papers in the full-text index. */
async function setup(): Promise<TestWorker> {
  records.clear();
  orcidDown = false;
  fakeOrcid();
  const t = await testWorker({ AUTH_DEV_LOGIN: "1", AUTH_ORIGIN: "http://localhost:8788" });
  t.paper("2025/542", ["Ada Lovelace", "Bob Babbage"]);
  t.d1.run("UPDATE papers SET title = 'Faster Lattice Folding' WHERE id = '2025/542'");
  t.paper("2024/100", ["A. Lovelace", "Carol Ching"]);
  t.d1.run("UPDATE papers SET title = 'On the Hardness of Something Rather Specific' WHERE id = '2024/100'");
  t.d1.run("INSERT INTO papers_fts (rowid, id, title, authors, abstract) SELECT rowid, id, title, authors, abstract FROM papers");
  return t;
}

/** Sign in with a (dev) ORCID; returns the session. */
async function orcidSignIn(t: TestWorker, orcid: string, name = "Ada Lovelace"): Promise<Who> {
  const r = await t.get(`/auth/dev-orcid?orcid=${orcid}&name=${encodeURIComponent(name)}&next=/`);
  assert.equal(r.status, 303, await r.clone().text());
  await t.settle(); // the ORCID sync runs after the response
  const c = r.headers.getSetCookie().find((x) => x.startsWith("__Host-oc_session="))!;
  const who: Who = { id: "", cookie: c.split(";")[0] };
  who.id = t.d1.rows<{ user_id: string }>("SELECT user_id FROM identities WHERE provider = 'orcid' AND provider_user_id = ?1", orcid)[0].user_id;
  return who;
}

const links = (t: TestWorker) => t.d1.rows<{ target: string; user_id: string; position: number | null; via: string; removed_at: string | null }>("SELECT target, user_id, position, via, removed_at FROM paper_authors ORDER BY target, user_id");
const events = (t: TestWorker, target?: string) =>
  t.d1.rows<{ event: string; via: string | null; user_id: string; by: string | null; note: string | null }>(
    `SELECT event, via, user_id, by, note FROM author_log ${target ? "WHERE target = ?1" : ""} ORDER BY id`,
    ...(target ? [target] : []),
  );
/** The claim page's form to the maintainers, folded under the ORCID step. */
const FOLDED = /<details class="[^"]*"><summary>Ask the maintainers instead<\/summary>/;
const claim = (t: TestWorker, target: string, fields: Record<string, string>, who: Who) => t.form(`/${target}/authors/claim`, fields, who);
const notice = (r: Response) => new URL(r.headers.get("location")!, "https://x.test").searchParams.get("n");

/** Every live link has a log row saying how it got there: the invariant of write(). */
function assertLogged(t: TestWorker) {
  for (const l of links(t).filter((x) => !x.removed_at)) {
    const e = t.d1.rows("SELECT 1 FROM author_log WHERE target = ?1 AND user_id = ?2 AND event IN ('linked', 'approved')", l.target, l.user_id);
    assert.ok(e.length, `link ${l.target} ${l.user_id} has no log row`);
  }
}

// ---------------------------------------------------------------------------------------------
// matching (pure)

const work = (title: string, url = "", ids: OrcidWork["ids"] = []): OrcidWork => ({ putCode: "1", title, url, ids, journal: "", source: "Crossref", self: false, client: "0000-0001-9884-1913" });

test("titles match through TeX, case, punctuation and a dropped subtitle, and not otherwise", () => {
  assert.equal(normTitle("$\\mathsf{LatticeFold}+$: Faster, Simpler"), "latticefold faster simpler");
  assert.ok(sameTitle("Moz$\\mathbb{Z}_{2^k}$arella: Efficient Vector-OLE", "Moz$$\\mathbb {Z}_{2^k}$$arella: Efficient Vector-OLE"));
  assert.ok(sameTitle("Midori: A Block Cipher for Low Energy", "Midori: a block cipher for low energy"));
  assert.ok(sameTitle("Red team vs. blue team", "Red Team vs. Blue Team: A Real-World Hardware Trojan Detection Case Study"));
  assert.ok(!sameTitle("Optimal Pairings", "Optimal Pairings on Elliptic Curves"), "short titles need the exact words");
  // A real pair of different papers (2021/1591 and a later one): titles alone can't tell them
  // apart, so the author-name check has to (it does, in the measurement and below).
  assert.ok(sameTitle("Practical Asynchronous Distributed Key Generation", "Practical Asynchronous Distributed Key Generation: Improved Efficiency, Weaker Assumption, and Standard Model"));
  assert.ok(!sameTitle("Lattice-Based Folding Schemes", "Code-Based Folding Schemes"));
});

test("names match on family name plus a given name or initial, in either order", () => {
  assert.ok(nameMatches("Binyi Chen", ["binyi"], ["chen"]));
  assert.ok(nameMatches("Chen Binyi", ["binyi"], ["chen"]));
  assert.ok(nameMatches("B. Chen", ["binyi"], ["chen"]));
  assert.ok(nameMatches("Ramsès Fernàndez-València", ["ramses"], ["fernandez"]));
  assert.ok(!nameMatches("Wei Chen", ["binyi"], ["chen"]), "same family name, different person");
  assert.ok(!nameMatches("Binyi Cheng", ["binyi"], ["chen"]));
  const r = { given: "Ada", family: "Lovelace", credit: "", others: [] };
  assert.deepEqual(matchingPositions(["Ada Lovelace", "Bob Babbage"], r), [0]);
  assert.deepEqual(matchingPositions(["Ada Lovelace", "Augusta A. Lovelace"], r), [0, 1], "two candidates: ambiguous");
});

test("an ePrint URL or id in a work names the paper", () => {
  assert.equal(eprintIdOf(work("x", "https://eprint.iacr.org/2025/0542")), "2025/542");
  assert.equal(eprintIdOf(work("x", "", [{ type: "uri", value: "https://eprint.iacr.org/2019/17.pdf", url: "" }])), "2019/017");
  assert.equal(eprintIdOf(work("x", "https://doi.org/10.1007/978-3")), null);
});

// ---------------------------------------------------------------------------------------------
// ORCID sign-in

test("signing in with ORCID links the papers the record lists, and the page links the name", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster lattice folding" }, { title: "Unrelated Paper", url: "https://eprint.iacr.org/2024/100" }] });
  const ada = await orcidSignIn(t, ADA);
  assert.deepEqual(
    links(t).map((l) => [l.target, l.position, l.via]),
    [
      ["2024/100", 0, "orcid-work"],
      ["2025/542", 0, "orcid-work"],
    ],
  );
  assertLogged(t);
  const ev = JSON.parse(t.d1.rows<{ evidence: string }>("SELECT evidence FROM author_log WHERE target = '2025/542'")[0].evidence);
  assert.equal(ev.rule, "title");
  assert.equal(ev.added_by, "Crossref");

  const page = await t.text("/2025/542");
  assert.match(page, new RegExp(`<span class="authorName"><a href="/u/${ada.id}">Ada Lovelace</a></span>`));
  assert.match(page, /<span class="authorName"><a href="\/2025\/542\/authors\/2" rel="nofollow">Bob Babbage<\/a><\/span>/);
  assert.match(page, /href="\/2025\/542\/authors\/claim"[^>]*data-login/);

  // The old public authors page goes to the paper; the profile lists the papers.
  const old = await t.get("/2025/542/authors");
  assert.equal(old.status, 301);
  assert.equal(old.headers.get("location"), "/2025/542");
  const prof = await t.text(`/u/${ada.id}`);
  assert.match(prof, /Author of/);
  assert.match(prof, /href="\/2025\/542"/);

  // Signing in again changes nothing and logs nothing new.
  const n = events(t).length;
  await orcidSignIn(t, ADA);
  assert.equal(events(t).length, n);
});

test("a record whose name isn't among the authors links nothing; ORCID being down doesn't block sign-in", async () => {
  const t = await setup();
  records.set(BOB, { given: "Mallory", family: "Mallet", works: [{ title: "Faster Lattice Folding", url: "https://eprint.iacr.org/2025/542" }] });
  await orcidSignIn(t, BOB, "Mallory Mallet");
  assert.equal(links(t).length, 0);
  orcidDown = true;
  await orcidSignIn(t, ADA);
  assert.equal(links(t).length, 0);
});

test("every author's name links: linked ones to their profile, the others to a page offering to claim", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  const page = await t.text("/2025/542");
  assert.match(page, new RegExp(`<a href="/u/${ada.id}">Ada Lovelace</a>`));
  assert.match(page, /<a href="\/2025\/542\/authors\/2" rel="nofollow">Bob Babbage<\/a>/);

  // Bob's page: not linked yet; "Is this you?" claims as Bob.
  const bob = await t.get("/2025/542/authors/2");
  assert.equal(bob.status, 200);
  const html = await bob.text();
  assert.match(html, /<h1 class="settings-title">Bob Babbage<\/h1>/);
  assert.match(html, /Not linked to an account on .* yet/);
  assert.match(html, /href="\/2025\/542\/authors\/claim\?as=1"[^>]*>\s*<strong>Is this you\?<\/strong>/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  // Ada's goes to her profile; no such author is a 404.
  const a1 = await t.get("/2025/542/authors/1");
  assert.equal(a1.status, 303);
  assert.equal(a1.headers.get("location"), `/u/${ada.id}`);
  for (const n of ["0", "3"]) assert.equal((await t.get(`/2025/542/authors/${n}`)).status, 404, n);

  // Signed out, claiming keeps who; signed in, the claim page has Bob picked.
  const out = await t.get("/2025/542/authors/claim?as=1");
  assert.equal(out.headers.get("location"), `/account?next=${encodeURIComponent("/2025/542/authors/claim?as=1")}`);
  const me = await t.person();
  assert.match(await t.text("/2025/542/authors/claim?as=1", me), /<option value="1" selected>Bob Babbage<\/option>/);
  assert.doesNotMatch(await t.text("/2025/542/authors/claim?as=7", me), /selected>/);
});

test("a maintainer re-reads the ORCID records of accounts that signed in before (never read first)", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  orcidDown = true; // as for accounts from before authorship: signed in, record never read
  const ada = await orcidSignIn(t, ADA);
  orcidDown = false;
  assert.equal(links(t).length, 0);
  const m = await t.person({ maintainer: true });
  assert.match(await t.text("/review/authors?show=orcid", m), /1 accounts with ORCID, 1 records never read/);
  const r = await t.form("/review/authors/act", { action: "resync", back: "/review/authors" }, m);
  assert.match(r.headers.get("location") ?? "", /done=read%201%20ORCID%20records/);
  assert.deepEqual(links(t).map((l) => [l.target, l.user_id, l.via]), [["2025/542", ada.id, "orcid-work"]]);
  assert.match(await t.text("/review/authors?show=orcid", m), /1 accounts with ORCID, 0 records never read/);
  // Only maintainers.
  const other = await t.person();
  assert.ok((await t.form("/review/authors/act", { action: "resync", back: "/review/authors" }, other)).status >= 400);
  assertLogged(t);
});

test("comments by a linked author carry the Author badge", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  const other = await t.person();
  for (const who of [ada, other]) {
    const r = await t.form("/2025/542/comments", { title: "Hello", body: `hello from ${who.id}`, kind: "comment" }, who);
    assert.ok(r.status < 400, String(r.status));
  }
  const page = await t.text("/2025/542");
  const badge = /class="cm-flair cm-flair-author"/g;
  assert.equal(page.match(badge)?.length, 1);
});

// ---------------------------------------------------------------------------------------------
// the claim page

test("signed out, I'm an author sends you to log in and back", async () => {
  const t = await setup();
  const r = await t.get("/2025/542/authors/claim");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `/account?next=${encodeURIComponent("/2025/542/authors/claim")}`);
  // The log-in page says what claiming gets you; so does the pop-up the paper page's link opens.
  const login = await t.text(r.headers.get("location")!);
  assert.match(login, /claim authorship/);
  assert.match(login, /your comments get an Author badge/);
  assert.doesNotMatch(await t.text("/account"), /Author badge/);
  assert.match(await t.text("/2025/542"), /class="claim-link"[^>]*data-login-note="As an author, your comments get an Author badge/);
  assert.equal((await t.get("/2025/0542/authors/claim")).headers.get("location"), "/2025/542/authors/claim");
});

test("claiming a paper with ORCID: the name has to match an author; the paper needn't be on the record", async () => {
  const t = await setup();
  records.set(ADA, { given: "Augusta", family: "King", works: [{ title: "Faster Lattice Folding", self: true }] });
  const ada = await orcidSignIn(t, ADA);
  // The one step shown is ORCID's; the form to the maintainers is folded, until the name doesn't match.
  const first = await t.text("/2025/542/authors/claim", ada);
  assert.match(first, /name="action" value="add"><button[^>]*>Claim<\/button>/);
  assert.match(first, FOLDED);
  let r = await claim(t, "2025/542", { action: "add" }, ada);
  assert.equal(notice(r), "no-match");
  const missed = await t.text(r.headers.get("location")!, ada);
  assert.match(missed, /name on your ORCID record doesn(&#39;|')t match/);
  assert.doesNotMatch(missed, FOLDED);
  assert.match(missed, /name="action" value="request"/);
  assert.equal(links(t).length, 0);

  records.set(ADA, { given: "Ada", family: "Lovelace", works: [] });
  orcidDown = true;
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, ada)), "orcid");
  orcidDown = false;
  r = await claim(t, "2025/542", { action: "add" }, ada);
  assert.equal(notice(r), "linked");
  assert.deepEqual(links(t).map((l) => [l.target, l.position, l.via]), [["2025/542", 0, "orcid-name"]]);
  assert.equal(t.d1.rows("SELECT * FROM author_requests").length, 0);
  assertLogged(t);
  const page = await t.text("/2025/542/authors/claim", ada);
  assert.match(page, /<h1 class="page-title">You(&#39;|')re an author of this paper<\/h1>/);
  assert.match(page, /<a class="result-title tex" href="\/2025\/542">/);
});

test("an account without ORCID is pointed at connecting it", async () => {
  const t = await setup();
  const me = await t.person();
  const page = await t.text("/2025/542/authors/claim", me);
  assert.match(page, /<h1 class="page-title">Claim this paper<\/h1>/);
  assert.doesNotMatch(page, /Authors on the site/);
  // Connecting comes back here, to claim it.
  // A small form (not a link, so crawlers don't follow it), with link=1 and the way back.
  const form = page.match(/<form class="provider-form" method="get" action="(\/auth\/dev-orcid)">(.*?)<button[^>]*>Connect</)!;
  const fields = new URLSearchParams([...form[2].matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]));
  assert.equal(fields.get("link"), "1");
  assert.equal(fields.get("next"), "/2025/542/authors/claim");
  assert.match(page, FOLDED);
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, me)), "");
  assert.equal(links(t).length, 0);
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [] });
  const href = `${form[1]}?${fields}`;
  const back = await t.fetch(href, { who: me, headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(back.headers.get("location"), "/2025/542/authors/claim");
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, me)), "linked");
});

test("removing yourself sticks until you claim it again; a maintainer's removal sticks", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  await claim(t, "2025/542", { action: "remove" }, ada);
  assert.ok(links(t).find((l) => l.target === "2025/542")!.removed_at);
  await orcidSignIn(t, ADA); // automatic sync doesn't undo it
  assert.ok(links(t).find((l) => l.target === "2025/542")!.removed_at);
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, ada)), "linked");
  assert.equal(links(t).find((l) => l.target === "2025/542")!.removed_at, null);

  const m = await t.person({ maintainer: true });
  const r = await t.form("/review/authors/act", { action: "remove", target: "2025/542", user: ada.id, note: "not them", back: "/review/authors" }, m);
  assert.equal(r.status, 303);
  assert.ok(links(t).find((l) => l.target === "2025/542")!.removed_at);
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, ada)), "blocked");
  assert.ok(links(t).find((l) => l.target === "2025/542")!.removed_at);
});

test("a maintainer's removal survives merging the account into another", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  const m = await t.person({ maintainer: true });
  await t.form("/review/authors/act", { action: "remove", target: "2025/542", user: ada.id, back: "/review/authors" }, m);
  // Merge Ada's account into another one (as auth.ts mergeAccounts does): the ORCID sign-in moves.
  const keep = await t.person();
  t.d1.run("UPDATE identities SET user_id = ?1 WHERE user_id = ?2", keep.id, ada.id);
  t.d1.run("UPDATE users SET merged_into = ?1, deleted_at = '2026-01-01' WHERE id = ?2", keep.id, ada.id);
  await orcidSignIn(t, ADA);
  assert.deepEqual(links(t).filter((l) => !l.removed_at && l.target === "2025/542"), []);
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, keep)), "blocked");
});

test("re-reading an ORCID record is logged and limited; suspended accounts aren't linked", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  let last = "";
  for (let i = 0; i < 21; i++) last = notice(await t.form("/account/papers", { action: "check" }, ada)) ?? "";
  assert.equal(last, "rate");
  assert.equal(events(t, `orcid/${ADA}`).filter((e) => e.event === "checked").length, 20);

  t.d1.run("UPDATE users SET suspended_at = '2026-01-01' WHERE id = ?1", ada.id);
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }, { title: "x", url: "https://eprint.iacr.org/2024/100" }] });
  await orcidSignIn(t, ADA);
  assert.equal(links(t).filter((l) => l.target === "2024/100").length, 0);
});

test("ambiguous name: linked without a position until the person says which author", async () => {
  const t = await setup();
  t.d1.run(`UPDATE papers SET authors = '["Ada Lovelace", "Ada B. Lovelace"]' WHERE id = '2025/542'`);
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  assert.equal(links(t).find((l) => l.target === "2025/542")!.position, null);
  assert.doesNotMatch(await t.text("/2025/542"), /<a href="\/u\//);
  assert.match(await t.text("/2025/542/authors/claim", ada), /Which author are you\?/);
  assert.equal(notice(await claim(t, "2025/542", { action: "position", position: "1" }, ada)), "position");
  assert.equal(links(t).find((l) => l.target === "2025/542")!.position, 1);
  assert.match(await t.text("/2025/542"), new RegExp(`<a href="/u/${ada.id}">Ada B. Lovelace</a>`));
  assert.ok(events(t, "2025/542").some((e) => e.event === "position_set"));
});

// ---------------------------------------------------------------------------------------------
// requests to the maintainers

test("a request: pending, emailed, visible to its sender; approved, it links and the badge appears", async () => {
  const t = await setup();
  const me = await t.person({ name: "Bob Babbage" });
  const c = await t.form("/2025/542/comments", { title: "Note", body: "a comment before approval", kind: "comment" }, me);
  assert.ok(c.status < 400, String(c.status));
  let r = await claim(t, "2025/542", { action: "request", position: "1", note: "I'm Bob; see my homepage" }, me);
  assert.equal(notice(r), "requested");
  assert.equal(notice(await claim(t, "2025/542", { action: "request", position: "1" }, me)), "pending");
  const asked = await t.text("/2025/542/authors/claim", me);
  assert.match(asked, /pending/);
  assert.doesNotMatch(asked, FOLDED);
  assert.match(await t.text("/account/papers", me), /authors\/claim">Requested</);
  assert.equal(t.mail.filter((m) => /authorship/.test(m.subject)).length, 1);
  assert.doesNotMatch(await t.text("/2025/542"), /cm-flair-author/);

  // Not for non-maintainers.
  assert.equal((await t.get("/review/authors", me)).status, 403);
  const m = await t.person({ maintainer: true });
  const q = await t.text("/review/authors", m);
  assert.match(q, /says they.re <strong>Bob Babbage<\/strong>/);
  assert.match(q, /see my homepage/);
  const id = t.d1.rows<{ id: number }>("SELECT id FROM author_requests")[0].id;
  r = await t.form("/review/authors/act", { action: "approve", id: String(id), back: "/review/authors" }, m);
  assert.equal(r.status, 303);
  assert.deepEqual(links(t).map((l) => [l.target, l.position, l.via]), [["2025/542", 1, "maintainer"]]);
  assertLogged(t);
  const page = await t.text("/2025/542");
  assert.match(page, /cm-flair-author/, "the earlier comment now has the badge");
  assert.match(page, new RegExp(`<a href="/u/${me.id}">Bob Babbage</a>`));
  assert.match(await t.text("/2025/542/authors/claim", me), /approved by the maintainers/);
});

test("a declined request shows to its sender; withdrawing closes it", async () => {
  const t = await setup();
  const me = await t.person();
  await claim(t, "2025/542", { action: "request", position: "0" }, me);
  const m = await t.person({ maintainer: true });
  const id = t.d1.rows<{ id: number }>("SELECT id FROM author_requests")[0].id;
  await t.form("/review/authors/act", { action: "decline", id: String(id), note: "no evidence", back: "/review/authors" }, m);
  assert.equal(links(t).length, 0);
  const declined = await t.text("/2025/542/authors/claim", me);
  assert.match(declined, /Declined/);
  assert.doesNotMatch(declined, FOLDED);

  await claim(t, "2025/542", { action: "request", position: "0" }, me);
  assert.equal(notice(await claim(t, "2025/542", { action: "withdraw" }, me)), "withdrawn");
  assert.deepEqual(
    events(t, "2025/542").map((e) => e.event),
    ["requested", "declined", "requested", "withdrawn"],
  );
  assert.equal(events(t, "2025/542")[1].note, "no evidence");
});

test("cross-site posts are refused", async () => {
  const t = await setup();
  const me = await t.person();
  const r = await t.fetch("/2025/542/authors/claim", { method: "POST", who: me, body: new URLSearchParams({ action: "request" }), headers: { origin: "https://evil.test", "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(r.status, 403);
  assert.equal(t.d1.rows("SELECT * FROM author_requests").length, 0);
});

// ---------------------------------------------------------------------------------------------
// manuscripts

/** A manuscript by Ada Lovelace and Bob Babbage, with `orcid` given for the author at `at`. */
function msForm(orcid: string, title = "On Lattices", at = 0) {
  const fd = new FormData();
  fd.set("file", new File([makePdf({ pages: [[title, "Ada Lovelace"]] })], "paper.pdf", { type: "application/pdf" }));
  fd.set("title", title);
  for (const [i, n] of ["Ada Lovelace", "Bob Babbage"].entries()) {
    fd.append("author", n);
    fd.append("author_orcid", i === at ? orcid : "");
    fd.append("author_email", "");
  }
  fd.set("abstract", "We study lattices.");
  fd.set("agree", "yes");
  return fd;
}

test("a manuscript links the accounts behind the iDs its uploader gave, before or after they sign in", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [] });
  records.set(BOB, { given: "Bob", family: "Babbage", works: [] });
  const ada = await orcidSignIn(t, ADA);
  const up = await t.person();
  let r = await t.multipart("/submit", msForm(ADA), up);
  assert.equal(r.status, 303, await r.clone().text());
  const id1 = r.headers.get("location")!.slice(1);
  const others = () => links(t).filter((l) => l.user_id !== up.id); // besides the uploader, always linked
  assert.deepEqual(others().map((l) => [l.target, l.user_id, l.position, l.via]), [[id1, ada.id, 0, "manuscript-orcid"]]);
  assert.match(await t.text(`/${id1}`), new RegExp(`<a href="/u/${ada.id}">Ada Lovelace</a>`));

  r = await t.multipart("/submit", msForm(BOB, "On Lattices II", 1), up);
  assert.equal(r.status, 303, await r.clone().text());
  const id2 = r.headers.get("location")!.slice(1);
  assert.equal(others().filter((l) => l.target === id2).length, 0);
  const bob = await orcidSignIn(t, BOB, "Bob Babbage");
  assert.deepEqual(others().filter((l) => l.target === id2).map((l) => [l.user_id, l.position]), [[bob.id, 1]]);
  assertLogged(t);
});

test("an uploader's own iD on someone else's name doesn't link that name", async () => {
  const t = await setup();
  records.set(BOB, { given: "Bob", family: "Babbage", works: [] });
  const bob = await orcidSignIn(t, BOB, "Bob Babbage");
  // Bob lists "Ada Lovelace" as the first author, with his own iD.
  const r = await t.multipart("/submit", msForm(BOB), bob);
  assert.equal(r.status, 303, await r.clone().text());
  const id = r.headers.get("location")!.slice(1);
  const of = () => links(t).filter((l) => l.target === id).map((l) => [l.user_id, l.position, l.via]);
  assert.deepEqual(of(), [[bob.id, 1, "uploader"]]);
  await orcidSignIn(t, BOB, "Bob Babbage");
  assert.deepEqual(of(), [[bob.id, 1, "uploader"]]);
  const page = await t.text(`/${id}`); // his own name, not Ada's
  assert.match(page, new RegExp(`<a href="/u/${bob.id}">Bob Babbage</a>`));
  assert.match(page, new RegExp(`<a href="/${id}/authors/1" rel="nofollow">Ada Lovelace</a>`));
});

test("the uploader is an author at once, listed or not, and stays one", async () => {
  const t = await setup();
  const up = await t.person({ name: "Grace Hopper" });
  const of = (id: string) => links(t).filter((l) => l.target === id && !l.removed_at).map((l) => [l.user_id, l.position, l.via]);
  // Not listed: an author all the same, with no name of the list linked to them.
  let r = await t.multipart("/submit", msForm(ADA), up);
  const id = r.headers.get("location")!.slice(1);
  assert.deepEqual(of(id), [[up.id, null, "uploader"]]);
  const page = await t.text(`/${id}`);
  assert.match(page, new RegExp(`data-not-uploader="${up.id}"> · <a class="claim-link"`));
  assert.doesNotMatch(page, new RegExp(`<a href="/u/${up.id}">(Ada|Bob)`));
  const profile = await t.text(`/u/${up.id}`);
  assert.match(profile, /Author of <span class="profile-count">1</);
  assert.doesNotMatch(profile, /Original manuscripts uploaded/);
  // Their comment has the Author badge.
  const c = await t.postJson(`/api/manuscripts/${id}/comments`, { title: "A note", body: "Hello." }, await t.token(up));
  assert.ok(c.status < 300, await c.clone().text());
  assert.match(await t.text(`/${id}`), /cm-flair-author/);

  // Nothing takes them off but a maintainer.
  const claim = await t.text(`/${id}/authors/claim`, up);
  assert.match(claim, /You(?:'|&#39;)re an author of this manuscript/);
  assert.match(claim, /as the uploader/);
  assert.doesNotMatch(claim, /Remove me/);
  await t.form(`/${id}/authors/claim`, { action: "remove" }, up);
  await t.form("/account/papers", { action: "remove", paper: id }, up);
  assert.deepEqual(of(id), [[up.id, null, "uploader"]]);
  assert.doesNotMatch(await t.text("/account/papers", up), /Remove from my papers/);

  // Listed under the account's name: that name links to them.
  const ada = await t.person({ name: "Ada Lovelace" });
  r = await t.multipart("/submit", msForm("", "On Lattices III"), ada);
  assert.equal(r.status, 303, await r.clone().text());
  const id2 = r.headers.get("location")!.slice(1);
  assert.deepEqual(of(id2), [[ada.id, 0, "uploader"]]);
  assert.match(await t.text(`/${id2}`), new RegExp(`<a href="/u/${ada.id}">Ada Lovelace</a>`));
  assertLogged(t);
});

test("uploaders of older manuscripts are linked by the hourly run; not one a maintainer took off", async () => {
  const t = await setup();
  const up = await t.person({ name: "Grace Hopper" });
  const main = await t.person({ name: "Ada Lovelace" });
  const ms = (id: string, who: string, removed: string | null = null) => {
    t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at, removed_at) VALUES (?1, ?2, ?3, ?4, '2026-12-01T00:00:00Z', ?5)", id, id.slice(0, 10), Number(id.split("/")[1]), who, removed);
    t.d1.run("INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, sha256, size, created_at) VALUES (?1, 1, 'T', '[\"Ada Lovelace\"]', '', 'pdf', '', 0, '2026-12-01')", id);
  };
  ms("2026-12-01/1", up.id);
  ms("2026-12-01/2", up.id, "2026-12-02T00:00:00Z");
  // Uploaded from an account since merged into Ada's.
  t.d1.run("UPDATE users SET merged_into = ?1 WHERE id = ?2", main.id, up.id);
  const { linkUploaders, unlink } = await import("../src/authors");
  assert.equal(await linkUploaders(t.env), 1);
  assert.deepEqual(links(t).map((l) => [l.target, l.user_id, l.position, l.via]), [["2026-12-01/1", main.id, 0, "uploader"]]);
  assert.equal(await linkUploaders(t.env), 0);
  await unlink(t.env, "2026-12-01/1", main.id, "maintainer42", "removed");
  assert.equal(await linkUploaders(t.env), 0);
  assert.ok(links(t).every((l) => l.removed_at));
  assertLogged(t);
});

// ---------------------------------------------------------------------------------------------
// accounts and privacy

test("deleting the account removes its links, logged", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  const r = await t.form("/account", { action: "delete", confirm: "yes" }, ada);
  assert.ok(r.status < 400, String(r.status));
  assert.ok(links(t).every((l) => l.removed_at));
  assert.ok(events(t).some((e) => e.event === "removed_self" && e.note === "account deleted"));
  assert.doesNotMatch(await t.text("/2025/542"), /<a href="\/u\//);
});

test("no public page shows emails, notes or evidence beyond the ORCID work", async () => {
  const t = await setup();
  const me = await t.person();
  t.d1.run("INSERT INTO identity_emails (provider, provider_user_id, email, updated_at) SELECT provider, provider_user_id, 'secret@uni.test', '2026-01-01' FROM identities WHERE user_id = ?1", me.id);
  await claim(t, "2025/542", { action: "request", position: "0", note: "private words" }, me);
  for (const path of ["/2025/542", "/2025/542/authors", `/u/${me.id}`, "/api/papers/2025/542"]) {
    const page = await t.text(path);
    assert.doesNotMatch(page, /secret@|uni\.test|private words/, path);
  }
  // The maintainer sees the address, to check it.
  const m = await t.person({ maintainer: true });
  assert.match(await t.text("/review/authors", m), /secret@uni\.test/);
});

// ---------------------------------------------------------------------------------------------
// ORCID records nobody vouches for

test("a record nobody vouches for links too, and the maintainer is emailed its links once", async () => {
  const t = await setup();
  // Works typed in or picked through Scopus: the person's own claim.
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding", self: true }, { title: "x", url: "https://eprint.iacr.org/2024/100", tool: true }] });
  const ada = await orcidSignIn(t, ADA);
  assert.deepEqual(links(t).map((l) => [l.target, l.position, l.via]), [["2024/100", 0, "orcid-work"], ["2025/542", 0, "orcid-work"]]);
  assertLogged(t);
  assert.equal(t.d1.rows("SELECT * FROM author_requests").length, 0);
  assert.equal(t.mail.length, 0);

  assert.equal(await emailUnvouchedLinks(t.env, "https://x.test"), 2);
  assert.equal(t.mail.length, 1);
  assert.equal(t.mail[0].subject, "[Open Cryptology] 2 papers linked to an author through ORCID");
  assert.match(t.mail[0].text, new RegExp(`Ada Lovelace \\(https://orcid.org/${ADA}\\)`));
  assert.match(t.mail[0].text, /2025\/542 Faster Lattice Folding\n {2}https:\/\/x\.test\/review\/authors\?target=2025%2F542/);
  assert.equal(await emailUnvouchedLinks(t.env, "https://x.test"), 0);
  assert.equal(t.mail.length, 1);

  // One more by name: emailed on its own. One already removed isn't.
  t.paper("2021/300", ["Ada Lovelace"]);
  t.paper("2021/301", ["Ada Lovelace"]);
  for (const paper of ["2021/300", "2021/301"]) await t.form("/account/papers", { action: "add", paper }, ada);
  await t.form("/account/papers", { action: "remove", paper: "2021/301" }, ada);
  assert.equal(await emailUnvouchedLinks(t.env, "https://x.test"), 1);
  assert.match(t.mail[1].text, /2021\/300/);
  assert.doesNotMatch(t.mail[1].text, /2025\/542|2021\/301/);

  // The email's page removes a link.
  const m = await t.person({ maintainer: true });
  assert.match(await t.text("/review/authors?target=2025%2F542", m), /value="remove"/);
  assert.equal((await t.get("/authors/verify", ada)).headers.get("location"), "/account/papers");
  assert.equal((await t.get("/authors/find?q=x", ada)).headers.get("location"), "/account/papers?q=x");
});

test("links that couldn't be emailed are emailed by the next run", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding", self: true }] });
  await orcidSignIn(t, ADA);
  const down = { ...t.env, MAILER: { send: async () => Promise.reject(new Error("mail down")) } as unknown as SendEmail };
  await assert.rejects(emailUnvouchedLinks(down, "https://x.test"), /mail down/);
  assert.equal(await emailUnvouchedLinks(t.env, "https://x.test"), 1);
  assert.equal(await emailUnvouchedLinks(t.env, "https://x.test"), 0);
});

test("a record a publisher vouches for links everything on it, and nobody is emailed", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding", self: true }, { title: "x", url: "https://eprint.iacr.org/2024/100" }] });
  await orcidSignIn(t, ADA);
  assert.deepEqual(links(t).map((l) => [l.target, l.via]), [["2024/100", "orcid-work"], ["2025/542", "orcid-work"]]);
  const ev = JSON.parse(t.d1.rows<{ evidence: string }>("SELECT evidence FROM author_log WHERE target = '2025/542'")[0].evidence);
  assert.equal(ev.added_by, "self");
  assert.deepEqual(ev.vouched_by, { paper: "2024/100", put_code: "1001", source: "Crossref" });
  assert.equal(await emailUnvouchedLinks(t.env, "https://x.test"), 0);
  assert.equal(t.mail.length, 0);
});

test("nobody is linked as an author someone else already is, except by a maintainer", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  // A second record with the same name.
  records.set(BOB, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const imp = await orcidSignIn(t, BOB);
  assert.deepEqual(links(t).map((l) => l.user_id), [ada.id]);
  assert.equal(notice(await claim(t, "2025/542", { action: "add" }, imp)), "taken");
  const m = await t.person({ maintainer: true });
  const q = await t.text("/review/authors", m);
  assert.match(q, new RegExp(`Already linked as Ada Lovelace:</strong> <a href="/review/users/${ada.id}">`));

  // Choosing a taken author slot is refused too.
  t.d1.run(`UPDATE papers SET authors = '["Ada Lovelace", "Ada B. Lovelace"]' WHERE id = '2024/100'`);
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES ('2024/100', ?1, 0, 'orcid-work', '2026-01-01'), ('2024/100', ?2, NULL, 'orcid-work', '2026-01-01')", ada.id, imp.id);
  assert.equal(notice(await claim(t, "2024/100", { action: "position", position: "0" }, imp)), "position-taken");
  assert.equal(links(t).find((l) => l.target === "2024/100" && l.user_id === imp.id)!.position, null);
});

test("an author's page searches for that whole name as an author, newest first, and shows it in long author lists", async () => {
  const t = await setup();
  t.paper("2025/900", ["A One", "B Two", "C Three", "D Four", "E Five", "F Six", "Bob Babbage"]);
  t.paper("2025/901", ["Bob Smith", "Ann Babbage"]); // both words, not the name
  t.d1.run("INSERT INTO papers_fts (rowid, id, title, authors, abstract) SELECT rowid, id, title, authors, abstract FROM papers WHERE id IN ('2025/900', '2025/901')");
  const href = (await t.text("/2025/542/authors/2")).match(/<a href="([^"]+)" rel="nofollow">Papers listing Bob Babbage<\/a>/)![1].replace(/&amp;/g, "&");
  assert.equal(new URL(href, "http://x").searchParams.get("q"), 'author:"Bob Babbage"');
  assert.equal(new URL(href, "http://x").searchParams.get("sort"), "new");
  const res = await t.text(href);
  assert.match(res, /2 ePrint papers sorted by date/);
  assert.ok(res.indexOf("2025/900") < res.indexOf("2025/542"), "newest first");
  assert.doesNotMatch(res, /2025\/901/);
  // Bob is seventh of seven: the shortened list keeps him rather than dropping him.
  assert.match(res, /A One, B Two, C Three, D Four, E Five, <mark>Bob Babbage<\/mark>, and 1 more/);
});

test("with ORCID, papers listing the person's name are suggested and add in one click", async () => {
  const t = await setup();
  t.paper("2023/700", ["Grace Hopper"]);
  t.d1.run("INSERT INTO papers_fts (rowid, id, title, authors, abstract) SELECT rowid, id, title, authors, abstract FROM papers WHERE id = '2023/700'");
  // 2024/100 ("A. Lovelace") isn't on the record.
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  assert.deepEqual(links(t).map((l) => l.target), ["2025/542"]);

  assert.equal((await t.get("/account/papers")).headers.get("location"), `/account?next=${encodeURIComponent("/account/papers")}`);
  assert.match(await t.text(`/u/${ada.id}`), new RegExp(`class="profile-more" data-owner="${ada.id}"`));
  let page = await t.text("/account/papers", ada);
  assert.match(page, /<strong>A\. Lovelace<\/strong>/);
  assert.doesNotMatch(page, /value="add"><input type="hidden" name="paper" value="2025\/542"/);
  assert.doesNotMatch(page, /2023\/700/);

  const r = await t.form("/account/papers", { action: "add", paper: "2024/100" }, ada);
  assert.equal(new URL(r.headers.get("location")!, "https://x.test").searchParams.get("n"), "added");
  assert.deepEqual(links(t).map((l) => [l.target, l.position, l.via]), [["2024/100", 0, "orcid-name"], ["2025/542", 0, "orcid-work"]]);
  assertLogged(t);
  page = await t.text("/account/papers", ada);
  assert.doesNotMatch(page, /value="add"><input type="hidden" name="paper" value="2024\/100"/);

  // A paper that doesn't list the name isn't added.
  const no = await t.form("/account/papers", { action: "add", paper: "2023/700" }, ada);
  assert.equal(new URL(no.headers.get("location")!, "https://x.test").searchParams.get("n"), "no-match");
  assert.equal(links(t).length, 2);

  // The search box: an id shows that paper (claimed through its page when the name isn't on it),
  // words search titles and authors; a paper already linked says so; adding keeps the search.
  assert.match(await t.text("/account/papers?q=2023/700", ada), /href="\/2023\/700\/authors\/claim">Claim</);
  assert.match(await t.text("/account/papers?q=lattice+folding", ada), /value="2025\/542"><input type="hidden" name="q" value="lattice folding"><button class="cm-menu-item" type="submit">Remove from my papers/);
  assert.match(await t.text("/account/papers?q=nothing+like+this", ada), /No papers found/);
  t.paper("2021/300", ["Ada Lovelace"]);
  t.d1.run("INSERT INTO papers_fts (rowid, id, title, authors, abstract) SELECT rowid, id, title, authors, abstract FROM papers WHERE id = '2021/300'");
  const s = await t.form("/account/papers", { action: "add", paper: "2021/300", q: "2021/300" }, ada);
  assert.equal(s.headers.get("location"), "/account/papers?q=2021%2F300&n=added#find");
});

test("'Add all' links every suggested paper", async () => {
  const t = await setup();
  t.paper("2022/500", ["Dan Ditto", "Ada Lovelace"]);
  t.d1.run("INSERT INTO papers_fts (rowid, id, title, authors, abstract) SELECT rowid, id, title, authors, abstract FROM papers WHERE id = '2022/500'");
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  assert.match(await t.text("/account/papers", ada), /Add all 2/);
  const r = await t.form("/account/papers", { action: "add-all" }, ada);
  assert.equal(new URL(r.headers.get("location")!, "https://x.test").searchParams.get("n"), "added-all");
  assert.deepEqual(links(t).map((l) => [l.target, l.position, l.via]), [["2022/500", 1, "orcid-name"], ["2024/100", 0, "orcid-name"], ["2025/542", 0, "orcid-work"]]);
  assertLogged(t);
});

test("a person unlinks a paper from their page of papers, with or without ORCID", async () => {
  const t = await setup();
  records.set(ADA, { given: "Ada", family: "Lovelace", works: [{ title: "Faster Lattice Folding" }] });
  const ada = await orcidSignIn(t, ADA);
  let page = await t.text("/account/papers", ada);
  assert.match(page, /value="remove"><input type="hidden" name="paper" value="2025\/542">[\s\S]*>Remove from my papers<[\s\S]*Suggested papers/);
  const r = await t.form("/account/papers", { action: "remove", paper: "2025/542" }, ada);
  assert.equal(new URL(r.headers.get("location")!, "https://x.test").searchParams.get("n"), "removed");
  assert.ok(links(t).find((l) => l.target === "2025/542")!.removed_at);
  assert.ok(events(t, "2025/542").some((e) => e.event === "removed_self" && e.by === ada.id));
  assert.doesNotMatch(await t.text(`/u/${ada.id}`), /href="\/2025\/542"/);
  page = await t.text("/account/papers", ada);
  assert.doesNotMatch(page, /Remove from my papers/);
  assert.match(page, /None yet\./);

  // An account without ORCID (linked by a maintainer) can unlink too.
  const bob = await t.person();
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES ('2024/100', ?1, 1, 'maintainer', '2026-01-01')", bob.id);
  await t.form("/account/papers", { action: "remove", paper: "2024/100" }, bob);
  assert.ok(links(t).find((l) => l.target === "2024/100" && l.user_id === bob.id)!.removed_at);
});

test("a profile's lists come 20 at a time, newest first, each paging on its own", async () => {
  const t = await setup();
  const me = await t.person({ name: "Pat Paged" });
  // 41 links: ePrint papers across years and numbers (2 vs 10 sorts by number), and manuscripts,
  // which come before their year's papers, newest day first, then by that day's number.
  const ids = [
    ...Array.from({ length: 36 }, (_, i) => `${2020 + (i % 4)}/${i * 7 + 2}`),
    "2023-03-01/2", "2023-03-01/10", "2023-11-30/1", "2021-01-05/1", "2022-06-01/3",
  ];
  for (const [i, id] of ids.entries()) {
    if (id.includes("-")) {
      t.d1.run("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)", id, id.slice(0, 10), Number(id.split("/")[1]), me.id, `${id.slice(0, 10)}T00:00:${String(i).padStart(2, "0")}Z`);
      t.d1.run("INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, sha256, size, created_at) VALUES (?1, 1, ?2, '[\"Pat Paged\"]', '', 'md', '', 0, '2026-01-01')", id, `Manuscript ${id}`);
    } else t.paper(id, ["Pat Paged"]);
    t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES (?1, ?2, 0, 'maintainer', '2026-01-01')", id, me.id);
  }
  // A second, linked account's duplicate link counts once.
  const other = await t.person();
  t.d1.run("UPDATE users SET merged_into = ?1 WHERE id = ?2", me.id, other.id);
  t.d1.run("INSERT INTO paper_authors (target, user_id, position, via, created_at) VALUES ('2020/2', ?1, 0, 'maintainer', '2026-01-01')", other.id);

  // Year, then manuscripts by day and number, then ePrint papers by number.
  const key = (id: string) => [id.slice(0, 4), id.includes("-") ? `1${id.slice(5, 10)}` : "0", id.split("/")[1].padStart(4, "0")].join(" ");
  const expected = [...ids].sort((a, b) => (key(a) < key(b) ? 1 : -1));
  const seen: string[] = [];
  for (const a of [1, 2, 3]) {
    const page = await t.text(`/u/${me.id}${a > 1 ? `?a=${a}` : ""}`);
    const authored = page.slice(page.indexOf('id="authored"'), page.indexOf("</section>", page.indexOf('id="authored"')));
    seen.push(...[...authored.matchAll(/class="profile-paper-id">([^<]+)</g)].map((m) => m[1]));
    assert.match(authored, /Author of <span class="profile-count">41<\/span>/);
    assert.match(authored, new RegExp(`<span class="pager-at">${a} of 3</span>`));
  }
  assert.deepEqual(seen, expected);
  // In their settings too.
  const mine = (page: string) => [...page.slice(0, page.indexOf("Suggested papers")).matchAll(/class="acct-label tex" href="\/([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...mine(await t.text("/account/papers", me)), ...mine(await t.text("/account/papers?page=2", me)), ...mine(await t.text("/account/papers?page=3", me))], expected);

  // Manuscripts they uploaded are under "Author of", not listed twice.
  const p2 = await t.text(`/u/${me.id}?a=2`);
  assert.doesNotMatch(p2, /Original manuscripts uploaded/);
  assert.match(p2, new RegExp(`href="/u/${me.id}\\?a=3#authored" rel="next"`));
  assert.match(p2, new RegExp(`href="/u/${me.id}#authored" rel="prev"`));
});

test("a name ePrint spells with the Dutch ĳ ligature is still found as the plain ij name", async () => {
  const t = await setup();
  t.paper("2022/010", ["Krijn Reijnders"]);
  t.d1.run("UPDATE papers SET title = 'Pairings on Kummer Lines' WHERE id = '2022/010'");
  t.paper("2026/2377", ["Andrea Basso", "Krijn Reĳnders"]);
  t.d1.run("INSERT INTO papers_fts (rowid, id, title, authors, abstract) SELECT rowid, id, title, authors, abstract FROM papers WHERE id IN ('2022/010', '2026/2377')");
  records.set(ADA, { given: "Krijn", family: "Reijnders", works: [{ title: "Pairings on Kummer Lines" }] });
  const krijn = await orcidSignIn(t, ADA, "Krijn Reijnders");
  assert.deepEqual(links(t).map((l) => l.target), ["2022/010"]);
  assert.match(await t.text("/account/papers", krijn), /name="paper" value="2026\/2377"/);
  const r = await t.form("/account/papers", { action: "add", paper: "2026/2377" }, krijn);
  assert.equal(notice(r), "added");
  assert.deepEqual(links(t).map((l) => [l.target, l.position]), [["2022/010", 0], ["2026/2377", 1]]);
});
