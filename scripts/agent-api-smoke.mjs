#!/usr/bin/env node
// End-to-end checks for the agent API (worker/src/agentapi.ts) against a local `wrangler dev`
// with AUTH_DEV_LOGIN=1 and MAINTAINER_ACCOUNT_IDS in worker/.dev.vars
// listing the account made-up GitHub id 4242 signs in to (docs/ACCOUNTS.md), on a private copy of
// the local state (the agent API section of db/schema.sql applied to it):
//   DEV_STATE=copy npm --prefix worker run dev -- --port 8788
//   node scripts/agent-api-smoke.mjs http://localhost:8788
const BASE = (process.argv[2] ?? "http://localhost:8791").replace(/\/$/, "");
const RUN = Date.now() % 1e9;
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `: ${detail}`}`);
  if (!ok) failed++;
};

class Client {
  jar = new Map();
  async req(path, { method = "GET", body, headers = {}, origin = BASE } = {}) {
    const h = new Headers(headers);
    if (!h.has("sec-fetch-site")) h.set("sec-fetch-site", "same-origin");
    if (this.jar.size) h.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (method !== "GET" && origin) h.set("origin", origin);
    const res = await fetch(BASE + path, { method, headers: h, body, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i).trim();
      const v = kv.slice(i + 1).trim();
      if (attrs.some((a) => /max-age=0\b/i.test(a.trim())) || v === "") this.jar.delete(k);
      else this.jar.set(k, v);
    }
    return res;
  }
  login(login, ghid) {
    return this.req(`/auth/dev-login?login=${login}&ghid=${ghid}&name=${encodeURIComponent(login)}`);
  }
  /** The whole connect flow: the agent asks, this person approves, the agent collects. */
  async newToken() {
    const d = await startConnect();
    await this.approve(d.user_code, "approve");
    return (await collect(d.device_code)).j.access_token;
  }
  approve(code, decision) {
    return this.req("/connect", { method: "POST", body: new URLSearchParams({ code, decision }) });
  }
}

const startConnect = async () => (await fetch(`${BASE}/api/oauth/device`, { method: "POST" })).json();
const collect = async (device_code) => {
  const r = await fetch(`${BASE}/api/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code }),
  });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};

/** A small valid one-page PDF. */
function makePdf(text, catalog = "") {
  const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let out = "%PDF-1.7\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const META = { title: `A $2^{61}$ attack, posted by an agent ${RUN}`, authors: ["Claude Fable 5.2", "Ada Lovelace"], abstract: "We attack $a_1 * b_2$.", license: "CC-BY-4.0" };
/** multipart with the PDF and the metadata (as a text field by default, as curl -F "metadata=<f"). */
function post(token, pdf, meta = META, { asFile = false, fields = null } = {}) {
  const fd = new FormData();
  if (pdf) fd.append("file", new Blob([pdf], { type: "application/pdf" }), "paper.pdf");
  if (fields) for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) fd.append(k, x);
  else if (asFile) fd.append("metadata", new Blob([JSON.stringify(meta)], { type: "application/json" }), "meta.json");
  else fd.append("metadata", JSON.stringify(meta));
  return fetch(`${BASE}/api/manuscripts`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: fd });
}
const body = async (r) => r.json().catch(() => ({}));

const me = new Client();
await me.login(`agent${RUN}`, 1400000 + (RUN % 1e5));

console.log("\n# connecting: the agent asks, the person approves with one click");
let d = await startConnect();
check("device authorization response (RFC 8628 fields)", d.device_code && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(d.user_code) && d.verification_uri_complete?.endsWith(`/connect?code=${d.user_code}`) && d.interval === 5 && d.expires_in === 900, JSON.stringify(d));
let c = await collect(d.device_code);
check("before approval: authorization_pending", c.s === 400 && c.j.error === "authorization_pending", JSON.stringify(c));
const linkPath = new URL(d.verification_uri_complete).pathname + new URL(d.verification_uri_complete).search;
let r = await new Client().req(linkPath);
check("approve link, logged out: sent to log in and back", r.status === 303 && r.headers.get("location") === `/account?next=${encodeURIComponent(`/connect?code=${d.user_code}`)}`, r.headers.get("location"));
let t = await (await me.req(linkPath)).text();
check("approve page: as whom, the code, for how long", t.includes("Connect an agent?") && t.includes(`agent${RUN}`) && t.includes(d.user_code) && /for 24 hours or until you log out/.test(t));
check("approve page has no key to copy", !/oct_/.test(t));
r = await me.req("/connect", { method: "POST", body: new URLSearchParams({ code: d.user_code, decision: "approve" }), origin: "https://evil.example" });
check("cross-site approve refused", r.status === 403);
r = await me.approve(d.user_code, "approve");
check("approve: connected", r.status === 200 && /Connected/.test(await r.text()));
c = await collect(d.device_code);
const lost = c.j.access_token;
const firstExpiry = c.j.expires_at;
check("agent collects its token, valid 24 hours", c.s === 200 && /^oct_/.test(lost ?? "") && c.j.token_type === "Bearer" && c.j.expires_in === 86400 && Math.abs(Date.parse(c.j.expires_at) - Date.now() - 86400e3) < 60e3 && c.j.user?.displayName === `agent${RUN}`, JSON.stringify(c.j).slice(0, 160));
c = await collect(d.device_code);
const tok = c.j.access_token;
check("lost it? the same device_code gives a new token", c.s === 200 && /^oct_/.test(tok ?? "") && tok !== lost);
check("with the same expiry (24 hours from approval, not from the re-collect)", c.j.expires_at === firstExpiry, `${c.j.expires_at} vs ${firstExpiry}`);
check("and the lost one stops working", (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${lost}` } })).status === 401);
check("the link is used up", (await me.req(linkPath)).status === 410);
d = await startConnect();
await me.approve(d.user_code, "deny");
check("declined: access_denied", (await collect(d.device_code)).j.error === "access_denied");
check("unknown code: 410", (await me.req("/connect?code=BBBB-CCCC")).status === 410);
r = await me.req("/connect");
check("no code: a form to type it in", r.status === 200 && /name="code"/.test(await r.text()));
check("a malformed code: the form again, with a hint", (await me.req("/connect?code=AB")).status === 400);
r = await new Client().req("/connect");
check("logged out, no code: log in, then the form", r.status === 303 && decodeURIComponent(r.headers.get("location") ?? "").endsWith("next=/connect"), r.headers.get("location"));
check("unknown device_code: expired_token", (await collect("nope")).j.error === "expired_token");
const acct = await (await me.req("/account")).text();
check("nothing to manage on the account page", !/id="agents"|Disconnect|Create token|oct_/.test(acct));

console.log("\n# /api/me");
r = await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tok}` } });
let j = await body(r);
check("token: who you post as", r.status === 200 && j.user?.displayName === `agent${RUN}` && /\/u\/[a-z2-7]{12}$/.test(j.user?.profile_url ?? "") && Date.parse(j.expires_at) > Date.now(), JSON.stringify(j));
r = await fetch(`${BASE}/api/me`, { headers: { authorization: "Bearer oct_nope" } });
check("unknown token: 401 token_revoked + WWW-Authenticate", r.status === 401 && (await body(r)).error === "token_revoked" && /Bearer/.test(r.headers.get("www-authenticate") ?? ""));
check("cookie /api/me unchanged", (await me.req("/api/me")).status === 200);

console.log("\n# posting");
const pdf1 = makePdf(`agent paper ${RUN}`);
r = await post(null, pdf1);
check("no token: 401 no_token", r.status === 401 && (await body(r)).error === "no_token");
r = await post(tok, pdf1, { ...META, license: "" });
j = await body(r);
check("license required", r.status === 400 && j.error === "license_not_accepted", JSON.stringify(j));
r = await fetch(`${BASE}/api/manuscripts`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(META) });
check("JSON body: 415 multipart_required", r.status === 415 && (await body(r)).error === "multipart_required");
r = await post(tok, pdf1, { ...META, authors: "Ada" });
check("bad authors: 400", r.status === 400 && (await body(r)).error === "bad_metadata");
r = await post(tok, makePdf("script", "/OpenAction << /S /JavaScript /JS (app.alert(1)) >>"));
check("JavaScript PDF: 422 active_content", r.status === 422 && (await body(r)).error === "active_content");
r = await post(tok, new TextEncoder().encode("not a pdf"));
check("not a PDF: 415 not_pdf", r.status === 415 && (await body(r)).error === "not_pdf");

r = await post(tok, pdf1);
j = await body(r);
const id = j.id;
check("201 with the manuscript", r.status === 201 && /^\d{4}-\d{2}-\d{2}\/\d+$/.test(id ?? "") && j.duplicate === false, `${r.status} ${JSON.stringify(j).slice(0, 200)}`);
// (wrangler dev rewrites the Location host to localhost; compare the path)
check("Location header", new URL(r.headers.get("location") ?? "x:").pathname === new URL(j.url ?? "x:").pathname, r.headers.get("location"));
check("math survives", j.title === META.title && j.abstract === META.abstract);
check("authors in order, bibtex, pdf_url", JSON.stringify(j.authors) === JSON.stringify(META.authors) && /author\s+= \{\{Claude Fable 5\.2\} and \{Ada Lovelace\}\}/.test(j.bibtex ?? "") && j.pdf_url?.endsWith(`/${id}.pdf`));
const pg = await (await me.req(`/${id}`)).text();
check("page shows the person as uploader, nothing about the agent", pg.includes(`agent${RUN}`) && !/Claude Code test|via (an )?agent|API/i.test(pg.slice(pg.indexOf("<main"), pg.indexOf("</main>"))));
const pdfBack = new Uint8Array(await (await fetch(`${BASE}/${id}.pdf`)).arrayBuffer());
check("same PDF bytes", pdfBack.length === pdf1.length);

console.log("\n# retries and duplicates");
r = await post(tok, pdf1);
j = await body(r);
check("same PDF + metadata: 200 duplicate", r.status === 200 && j.duplicate === true && j.id === id, `${r.status} ${JSON.stringify(j).slice(0, 120)}`);
r = await post(tok, pdf1, { ...META, title: "Corrected title" });
j = await body(r);
check("same PDF, other metadata: 409 duplicate_pdf with the id", r.status === 409 && j.error === "duplicate_pdf" && j.id === id, JSON.stringify(j));
const pdf2 = makePdf(`parallel ${RUN}`);
const par = await Promise.all([1, 2, 3, 4].map(() => post(tok, pdf2).then(async (x) => ({ s: x.status, j: await body(x) }))));
const created = par.filter((x) => x.s === 201);
check("4 parallel identical posts: exactly one created", created.length === 1 && par.every((x) => x.j.id === created[0]?.j.id), par.map((x) => x.s).join(","));

console.log("\n# other ways to send the metadata");
r = await post(tok, makePdf(`file meta ${RUN}`), { ...META, title: `As a file ${RUN}` }, { asFile: true });
check("metadata as a file part (curl -F metadata=@meta.json)", r.status === 201, `${r.status} ${JSON.stringify(await body(r)).slice(0, 150)}`);
r = await post(tok, makePdf(`fields ${RUN}`), null, { fields: { title: `Separate fields ${RUN}`, author: ["A. One", "B. Two"], abstract: "Fields.", license: "cc-by-4.0" } });
j = await body(r);
check("separate fields, license case-insensitive", r.status === 201 && JSON.stringify(j.authors) === '["A. One","B. Two"]', `${r.status} ${JSON.stringify(j).slice(0, 150)}`);

console.log("\n# daily limit under parallel posts");
const many = await Promise.all(Array.from({ length: 20 }, (_, i) => post(tok, makePdf(`many ${RUN} ${i}`), { ...META, title: `Many ${i}` }).then((x) => x.status)));
const mine = (await (await fetch(`${BASE}/api/manuscripts?limit=100`)).json()).manuscripts.filter((m) => m.uploaded_by?.name === `agent${RUN}`);
check("never more than 20 a day, the rest 429", mine.length === 20 && many.filter((s) => s === 429).length === 20 - (20 - 4), `created ${mine.length}; statuses ${many.join(",")}`);

console.log("\n# reading");
r = await fetch(`${BASE}/api/manuscripts/${id}`);
j = await body(r);
check("GET one: public JSON", r.status === 200 && j.id === id && r.headers.get("access-control-allow-origin") === "*");
check("GET unknown: 404", (await fetch(`${BASE}/api/manuscripts/2001-01-01/9`)).status === 404);

console.log("\n# several agents, cut off by a maintainer");
const tok2 = await me.newToken();
check("a second connect gives a second working token", tok2 && tok2 !== tok && (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tok2}` } })).status === 200);
const live = tok;
const m = new Client();
await m.login(`maint${RUN}`, 4242);
const mu = (await (await m.req("/api/me")).json())?.user;
check("GitHub 4242 is a maintainer", mu?.role === "maintainer", `add ${mu?.id} to MAINTAINER_ACCOUNT_IDS in worker/.dev.vars`);
// The live token posts one more (another account, under its limit) to test removal + disconnect.
const other = new Client();
await other.login(`agentb${RUN}`, 1500000 + (RUN % 1e5));
const tokB = await other.newToken();
j = await body(await post(tokB, makePdf(`spam ${RUN}`), { ...META, title: `Spam ${RUN}` }));
r = await m.req("/manuscripts/remove", { method: "POST", body: new URLSearchParams({ id: j.id, revoke: "yes" }), headers: { "content-type": "application/x-www-form-urlencoded" } });
check("maintainer removes and disconnects its agent", r.status === 200 && /disconnected/.test(await r.text()));
check("that agent's token stops working", (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tokB}` } })).status === 401);
check("removed: API 410", (await fetch(`${BASE}/api/manuscripts/${j.id}`)).status === 410);
check("the other account's token still works", (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${live}` } })).status === 200);
// Cutting off covers all of that account's agents, and their device codes can't mint new tokens.
const cut = new Client();
await cut.login(`agentcut${RUN}`, 1700000 + (RUN % 1e5));
const d1 = await startConnect();
await cut.approve(d1.user_code, "approve");
const tokCut1 = (await collect(d1.device_code)).j.access_token;
const tokCut2 = await cut.newToken();
j = await body(await post(tokCut1, makePdf(`cut ${RUN}`), { ...META, title: `Cut ${RUN}` }));
r = await m.req("/manuscripts/remove", { method: "POST", body: new URLSearchParams({ id: j.id, revoke: "yes" }), headers: { "content-type": "application/x-www-form-urlencoded" } });
check("maintainer cut-off: every token of that account stops working", r.status === 200 && (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tokCut1}` } })).status === 401 && (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tokCut2}` } })).status === 401);
c = await collect(d1.device_code);
check("and its device code can't collect a new token", c.s === 400 && c.j.error === "access_denied", JSON.stringify(c.j));

console.log("\n# logging out disconnects the account's agents");
const lo = new Client();
await lo.login(`agentlo${RUN}`, 1800000 + (RUN % 1e5));
const tokLo = await lo.newToken();
const dLo = await startConnect();
await lo.approve(dLo.user_code, "approve"); // approved, not collected yet
const other2 = await other.newToken();
r = await lo.req("/auth/logout", { method: "POST", body: new URLSearchParams({ next: "/" }) });
check("log out", r.status === 303);
check("its agent's token stops working", (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tokLo}` } })).status === 401);
check("an approval not yet collected is withdrawn", (await collect(dLo.device_code)).j.error === "access_denied");
check("other accounts' agents keep working", (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${other2}` } })).status === 200);

console.log("\n# deleting the account revokes its tokens");
const del = new Client();
await del.login(`agentc${RUN}`, 1600000 + (RUN % 1e5));
const tokC = await del.newToken();
await del.req("/account", { method: "POST", body: new URLSearchParams({ action: "delete", confirm: "yes" }) });
check("token of a deleted account: 401", (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${tokC}` } })).status === 401);

console.log("\n# data-backed bot accounts");
const handle = `smoke-${RUN}`;
const botId = `bot-${handle}`;
const botName = `Reader ${RUN}`;
const profilePath = `/u/${botId}`;
const manageBot = (client, action, fields = {}, origin = BASE) =>
  client.req("/account/bots", { method: "POST", body: new URLSearchParams({ id: botId, action, ...fields }), origin });
const registration = { handle, name: botName, bio: "Independent local publisher." };
const keyAction = (client, action) => manageBot(client, action, action === "issue" ? { name: "smoke" } : {});
check("missing bot profile returns 404", (await fetch(BASE + profilePath)).status === 404);
check("signed-out visitors cannot register bots", (await manageBot(new Client(), "create", registration)).status === 401);
check("members cannot register bots", (await manageBot(me, "create", registration)).status === 403);
check("cross-site requests cannot register bots", (await manageBot(m, "create", registration, "https://example.org")).status === 403);
check("maintainer can register a bot", (await manageBot(m, "create", registration)).status === 303);
check("duplicate handles preserve the original profile", (await manageBot(m, "create", { ...registration, bio: "Duplicate bio" })).status === 409);
check("maintainer sees the bot in account management", (await (await m.req("/account/bots")).text()).includes(`href="/account/bots/${handle}"`));
check("a new bot is a draft: its page is a 404", (await fetch(BASE + profilePath)).status === 404);
check("a draft gets no key", (await manageBot(m, "issue")).status === 409);
check("maintainer makes the bot visible", (await manageBot(m, "visible")).status === 303);
const original = await (await fetch(BASE + profilePath)).text();
check("registration supplies the public bio", original.includes(registration.bio) && !original.includes("Duplicate bio"));
const otherHandle = handle + "-second";
const otherId = "bot-" + otherHandle;
await manageBot(m, "create", { handle: otherHandle, name: "Second reader", bio: "" });
await manageBot(m, "visible", { id: otherId });
const secondKey = (await (await manageBot(m, "issue", { id: otherId, name: "smoke" })).json()).access_token;
check("signed-out visitors cannot issue a bot key", (await keyAction(new Client(), "issue")).status === 401);
check("members cannot issue a bot key", (await keyAction(me, "issue")).status === 403);
check("a cross-site request cannot issue a bot key", (await manageBot(m, "issue", {}, "https://example.org")).status === 403);
const humanId = (await (await me.req("/api/me")).json()).user.id;
check("bot management cannot issue a key for a human", (await manageBot(m, "issue", { id: humanId })).status === 404);
check("bot management cannot edit a human", (await manageBot(m, "edit", { id: humanId, name: botName, bio: "" })).status === 404);
const issued = await keyAction(m, "issue");
const bot = await issued.json();
check("maintainer receives a comments-only key once", issued.status === 200 && issued.headers.get("cache-control") === "no-store" && bot.scope === "comments" && !!bot.access_token);
const bearer = key => ({ authorization: `Bearer ${key}` });
const botMe = key => fetch(BASE + "/api/me", { headers: bearer(key) });
const self = await (await botMe(bot.access_token)).json();
check("bot has its own public identity", self.user?.displayName === botName && self.user.profile_url.endsWith(profilePath));
check("bot cannot upload a manuscript", (await post(bot.access_token, null)).status === 403);
const botComment = await fetch(`${BASE}/api/manuscripts/${id}/comments`, {
  method: "POST", headers: { ...bearer(bot.access_token), "content-type": "application/json" },
  body: JSON.stringify({ kind: "comment", title: "Local scan", body: "Test finding." }),
});
const finding = await botComment.json();
check("bot comment links to the bot profile", botComment.status === 201 && finding.author?.profile_url === self.user?.profile_url);
const discussion = await (await fetch(`${BASE}/${id}`)).text();
check("bot byline is labeled", discussion.includes(`href="${profilePath}">${botName}</a><span class="cm-flair bot-badge">Bot</span>`));
check("maintainer can edit public profile data", (await manageBot(m, "edit", { name: "Renamed reader", bio: "Works on <proofs>." })).status === 303);
const profile = await (await fetch(BASE + profilePath)).text();
const renamed = (await (await botMe(bot.access_token)).json()).user;
check("existing key follows the edited name at the same address", renamed.displayName === "Renamed reader" && renamed.profile_url === self.user.profile_url);
const oldComment = await (await fetch(`${BASE}/api/comments/${finding.id}`)).json();
check("earlier comments credit the updated profile", oldComment.author?.name === renamed.displayName && oldComment.author?.profile_url === renamed.profile_url);
check("bot profile has a bio and contact link, with no public login list", profile.includes("Works on &lt;proofs&gt;.") && profile.includes("Renamed reader") && profile.includes('href="/contact?topic=bot"') && !profile.includes('class="ms-idents"'));
const feedReply = await (await fetch(`${BASE}/api/manuscripts/${id}/comments`, {
  method: "POST", headers: { ...bearer(bot.access_token), "content-type": "application/json" },
  body: JSON.stringify({ reply_to: finding.id, body: "A follow-up from the bot." }),
})).json();
const votePath = `/comments/${finding.id}/vote`;
const voteOptions = { method: "POST", body: new URLSearchParams({ vote: "1" }), headers: { accept: "application/json" } };
check("people can vote on a bot comment", (await (await me.req(votePath, voteOptions)).json()).score === 1);
for (const value of ["1", "-1", "0"]) {
  const denied = await me.req(votePath, { ...voteOptions, body: new URLSearchParams({ vote: value }),
    headers: { ...voteOptions.headers, ...bearer(bot.access_token) } });
  check(`bot credential cannot cast or clear a vote (${value}), even with a browser cookie`, denied.status === 403 && (await denied.json()).error === "bot_vote");
}
const feed = async sort => (await fetch(BASE + profilePath + "?sort=" + sort)).text();
const linkTo = c => `href="/${id}#comment-${c.id}"`;
const recentFeed = await feed("recent");
const topFeed = await feed("top");
check("recent lists the newest reply first", recentFeed.includes(linkTo(finding)) && recentFeed.includes(linkTo(feedReply)) && recentFeed.indexOf(linkTo(feedReply)) < recentFeed.indexOf(linkTo(finding)));
check("top lists the higher scoring comment first", topFeed.includes("1 point") && topFeed.indexOf(linkTo(finding)) < topFeed.indexOf(linkTo(feedReply)));
await m.req(`/comments/${feedReply.id}/hide`, { method: "POST", body: new URLSearchParams() });
check("hidden bot replies are excluded from the profile", !(await feed("recent")).includes(linkTo(feedReply)));
const rotated = await (await keyAction(m, "issue")).json();
check("a second key works next to the first", (await botMe(bot.access_token)).status === 200 && (await botMe(rotated.access_token)).status === 200);
check("members cannot revoke the bot key", (await keyAction(me, "revoke")).status === 403);
check("maintainer can revoke the bot's keys", (await keyAction(m, "revoke")).status === 303 && (await botMe(rotated.access_token)).status === 401 && (await botMe(bot.access_token)).status === 401);

check("rotating and revoking one bot leaves the other key working", (await botMe(secondKey)).status === 200);
await manageBot(m, "revoke", { id: otherId });

console.log("\n# llms.txt");
const llms = await (await fetch(`${BASE}/llms.txt`)).text();
check("documents the agent API", llms.includes("Posting original manuscripts (for agents)") && llms.includes("/api/manuscripts") && !llms.includes("is coming"));

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
