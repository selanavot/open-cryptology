// Fill a LOCAL D1 copy with a large made-up community, to see how pages and endpoints behave at
// scale: ~3,000 people and a few bots (with repeated names), ~6,000 author links, ~2,500
// manuscripts, ~50,000 comments (one very busy paper, a bot with ~15,000 posts, deep reply
// chains), ~150,000 votes, a comment with hundreds of edits, and open reports.
//
//   DEV_STATE=copy npm --prefix worker run dev   # once, in a worktree: makes a private copy
//   node scripts/seed-scale.mjs worker/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/<hash>.sqlite
//
// Only ever point it at a private local copy (the papers already there are used as targets):
// it writes made-up rows and doesn't remove them. Run it with the dev server stopped. It refuses
// to run twice on the same file. Prints the ids worth opening.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

const file = process.argv[2];
if (!file || !file.endsWith(".sqlite") || !file.includes(".wrangler")) {
  console.error("usage: node scripts/seed-scale.mjs <worker/.wrangler/state/.../<hash>.sqlite>  (a local D1 copy)");
  process.exit(2);
}
const db = new DatabaseSync(file);
if (db.prepare("SELECT 1 FROM users WHERE id = 'bot-hindsight-scale'").get()) {
  console.error("This copy is already seeded.");
  process.exit(1);
}

// Deterministic randomness, so two runs give the same data.
let seed = 42; // mulberry32
const rnd = () => {
  let t = (seed = (seed + 0x6d2b79f5) | 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const rid = (n = 12) => Array.from({ length: n }, () => B32[Math.floor(rnd() * 32)]).join("");
const T0 = Date.parse("2026-01-01T00:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const when = () => iso(T0 + Math.floor(rnd() * 330 * 86400_000));

const FIRST = ["Wei", "Alice", "Bob", "Maria", "Jonas", "Priya", "Chen", "Sara", "David", "Yuki", "Omar", "Elena", "Lukas", "Fatima", "Ivan", "Hana", "Pedro", "Aisha", "Tom", "Mei", "Nikolai", "Lea", "Arjun", "Sofia", "Kenji", "Ines", "Mateo", "Zoe", "Ravi", "Anna", "Jin", "Clara", "Ahmed", "Nora", "Paulo", "Emma", "Ming", "Julia", "Felix", "Rosa"];
const LAST = ["Zhang", "Wang", "Smith", "Müller", "Garcia", "Kim", "Nguyen", "Rossi", "Kowalski", "Sato", "Ivanova", "Dubois", "Cohen", "Silva", "Patel", "Li", "Schmidt", "Lopez", "Tanaka", "Haddad", "Novak", "Jensen", "Moreau", "Chen", "Yilmaz", "Costa", "Fischer", "Larsen", "Gupta", "Okafor"];
const DOMAINS = ["gmail.com", "gmail.com", "mit.edu", "ethz.ch", "tum.de", "berkeley.edu", "ens.fr", "kuleuven.be", "tsinghua.edu.cn", "weizmann.ac.il"];
const WORDS = "the proof of lemma bound reduction hybrid adversary simulator advantage negligible security game oracle query tight loose assumption lattice pairing hash commitment soundness zero knowledge protocol round transcript challenge response parameter error noise modulus".split(" ");
const sentence = (n) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
const sha = (s) => createHash("sha256").update(s).digest("hex");

const papers = db.prepare("SELECT id FROM papers WHERE withdrawn = 0 ORDER BY year DESC, num DESC").all().map((r) => r.id);
if (papers.length < 20000) console.error(`Only ${papers.length} papers in this copy: targets will repeat more.`);

db.exec("BEGIN");
const q = (sql) => db.prepare(sql);
const insUser = q("INSERT INTO users (id, custom_name, created_at, bot_bio) VALUES (?, ?, ?, ?)");
const insIdent = q("INSERT INTO identities (provider, provider_user_id, user_id, handle, url, name, avatar, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
const insAuthor = q("INSERT OR IGNORE INTO paper_authors (target, user_id, position, via, created_at) VALUES (?, ?, ?, 'maintainer', ?)");
const insMs = q("INSERT INTO manuscripts (id, day, num, uploader_id, created_at) VALUES (?, ?, ?, ?, ?)");
const insMsV = q("INSERT INTO manuscript_versions (manuscript_id, v, title, authors, abstract, format, file_key, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, 'pdf', ?, ?, 1000, ?)");
const insC = q("INSERT INTO comments (target, user_id, reply_to, body, state, created_at, kind, title, severity) VALUES (?, ?, ?, ?, 'visible', ?, ?, ?, ?)");
const insVote = q("INSERT OR IGNORE INTO comment_votes (comment_id, user_id, vote, created_at) VALUES (?, ?, ?, ?)");
const insRev = q("INSERT INTO comment_revisions (comment_id, replaced_at, kind, title, severity, body) VALUES (?, ?, 'comment', NULL, NULL, ?)");
const insReport = q("INSERT OR IGNORE INTO reports (kind, target, reporter_id, reason, note, snapshot, created_at) VALUES ('comment', ?, ?, 'spam', NULL, ?, ?)");

// People: names repeat on purpose (Wei Zhang, Alice Smith, ...).
const people = [];
for (let i = 0; i < 3000; i++) {
  const id = rid();
  const name = i < 40 ? "Wei Zhang" : `${pick(FIRST)} ${pick(LAST)}`;
  const t = when();
  insUser.run(id, rnd() < 0.08 ? `${name} (${pick(["PhD student", "Prof.", "she/her"])})` : null, t, null);
  const kind = rnd();
  if (kind < 0.5) {
    const orcid = `0000-000${int(1, 3)}-${String(int(1000, 9999))}-${String(int(1000, 9999))}`;
    insIdent.run("orcid", `${orcid}-${i}`, id, orcid, `https://orcid.org/${orcid}`, name, "", t);
  } else if (kind < 0.8) {
    insIdent.run("google", `g${i}${rid(6)}`, id, pick(DOMAINS), "", name, "", t);
  } else {
    const login = `${name.split(" ")[0].toLowerCase()}${rid(4)}`;
    insIdent.run("github", String(100000 + i), id, login, `https://github.com/${login}`, name, "", t);
  }
  people.push(id);
}
const bots = ["bot-hindsight-scale", "bot-checker", "bot-summaries", "bot-refs"];
for (const b of bots) insUser.run(b, b.replace("bot-", "").replace(/-scale$/, "").replace(/^./, (c) => c.toUpperCase()), when(), "A made-up bot.");
const hindsight = bots[0];

// Authors: most people link a few papers; one links 300.
const prolific = people[100];
for (const p of people.slice(0, 2400)) for (let k = int(1, 4); k > 0; k--) insAuthor.run(pick(papers), p, int(0, 4), when());
for (let k = 0; k < 300; k++) insAuthor.run(papers[k * 7], prolific, 0, when());

// Manuscripts: ~2,500 over the year.
const manuscripts = [];
const perDay = new Map();
for (let i = 0; i < 2500; i++) {
  const t = when();
  const day = t.slice(0, 10);
  const num = (perDay.get(day) ?? 0) + 1;
  perDay.set(day, num);
  const id = `${day}/${num}`;
  insMs.run(id, day, num, pick(people), t);
  for (let v = 1; v <= int(1, 3); v++) insMsV.run(id, v, `On ${sentence(4)}`, JSON.stringify([`${pick(FIRST)} ${pick(LAST)}`, `${pick(FIRST)} ${pick(LAST)}`]), sentence(60), `manuscripts/${id}/v${v}.pdf`, sha(id + v), t);
  manuscripts.push(id);
}

// Comments.
const commentIds = [];
function post(target, user, t, kind = pick(["comment", "comment", "issue"])) {
  const mention = rnd() < 0.1 ? ` cc @${pick(people)}` : "";
  const r = insC.run(target, user, null, `${sentence(int(8, 80))}${mention}`, t, kind, `On ${sentence(int(2, 8))}`, kind === "issue" ? pick(["critical", "high", "medium", "low"]) : null);
  commentIds.push(Number(r.lastInsertRowid));
  return Number(r.lastInsertRowid);
}
function reply(target, user, to, t) {
  const r = insC.run(target, user, to, sentence(int(5, 60)), t, "comment", null, null);
  commentIds.push(Number(r.lastInsertRowid));
  return Number(r.lastInsertRowid);
}
// One very busy paper: 300 posts, 1,700 replies, one 40-deep chain.
const hot = papers[5];
const hotPosts = [];
let ms = T0;
for (let i = 0; i < 300; i++) hotPosts.push(post(hot, pick(people), iso((ms += 3_600_000))));
let chain = hotPosts[0];
for (let i = 0; i < 40; i++) chain = reply(hot, pick(people), chain, iso((ms += 60_000)));
for (let i = 0; i < 1660; i++) reply(hot, pick(people), pick(hotPosts), iso((ms += 600_000)));
// 20 busy papers with 200 comments each.
const busy = papers.slice(10, 30);
for (const p of busy) {
  const posts = Array.from({ length: 60 }, () => post(p, pick(people), when()));
  for (let i = 0; i < 140; i++) reply(p, pick(people), pick(posts), when());
}
// A bot posting an Issue on 15,000 papers.
for (let i = 0; i < 15000; i++) post(papers[(i * 13) % papers.length], hindsight, when(), "issue");
// Everything else, spread over papers and manuscripts.
const spread = [...papers.slice(0, 8000), ...manuscripts];
const recent = [];
while (commentIds.length < 50000) {
  const target = pick(spread);
  const t = when();
  if (recent.length && rnd() < 0.4) {
    const [tg, id] = pick(recent);
    reply(tg, pick(people), id, t);
  } else {
    const id = post(target, rnd() < 0.05 ? pick(bots.slice(1)) : pick(people), t);
    recent.push([target, id]);
    if (recent.length > 500) recent.shift();
  }
}

// Votes, edits, reports.
for (let i = 0; i < 150000; i++) insVote.run(pick(commentIds), pick(people), rnd() < 0.85 ? 1 : -1, when());
const edited = hotPosts[1];
for (let i = 0; i < 400; i++) insRev.run(edited, iso(T0 + i * 60_000), sentence(30));
db.prepare("UPDATE comments SET edited_at = ? WHERE id = ?").run(iso(T0 + 400 * 60_000), edited);
const commentText = q("SELECT title, body FROM comments WHERE id = ?");
for (let i = 0; i < 300; i++) {
  const id = pick(commentIds);
  const { title, body } = commentText.get(id);
  insReport.run(String(id), pick(people), JSON.stringify({ title, body }), when());
}
db.exec("COMMIT");

const n = (t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n;
console.log(JSON.stringify({
  users: n("users"), comments: n("comments"), votes: n("comment_votes"), manuscripts: n("manuscripts"), paper_authors: n("paper_authors"),
  open: { hot_paper: `/${hot}`, busy_paper: `/${busy[0]}`, bot: `/u/${hindsight}`, prolific: `/u/${prolific}`, edited: `/comments/${edited}/history`, wei: "/search?q=wei+zhang" },
}, null, 2));
