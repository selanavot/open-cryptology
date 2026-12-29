#!/usr/bin/env node
// Tells the maintainer what check.mjs found, through one GitHub issue: opened (and assigned to them,
// so GitHub emails them) when something breaks, commented on when more breaks, closed when it all
// works again. While nothing changes, nothing is sent. Not through the site: it may be down.
//
//   GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/name node sitecheck/report.mjs <check.mjs's --out file>
import { readFileSync } from "node:fs";

const API = `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}/issues`;
const MARK = /<!-- site-check: ([\w ,-]*) -->/;
const gh = async (method, path, body) => {
  const r = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "open-cryptology-site-check/1.0" },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`GitHub answered ${r.status} to ${method} issues${path}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
};

const broken = JSON.parse(readFileSync(process.argv[2], "utf8"));
// Code marks, so nothing in an error message becomes a link or a mention.
const list = (items) => items.map((b) => [`- **${b.title}**`, ...b.why.map((w) => `  - \`${w.replace(/`/g, "'")}\``)].join("\n")).join("\n");
const mark = (keys) => `<!-- site-check: ${keys.join(", ")} -->`;

const open = (await gh("GET", `?state=open&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`)).find((i) => MARK.test(i.body ?? ""));
const told = open ? MARK.exec(open.body)[1].split(", ") : [];
const news = broken.filter((b) => !told.includes(b.key));

if (!open && broken.length) {
  const more = broken.length - 1;
  const run = process.env.GITHUB_RUN_ID ? `[This run](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID})` : "The check";
  const issue = await gh("POST", "", {
    title: `${process.env.PRETEND === "true" ? "Test, please ignore: " : ""}${broken[0].title}${more ? ` (and ${more} more)` : ""}`,
    body: `${list(broken)}\n\n${run} used the site in real browsers, twice, a few minutes apart, and this failed both times. This issue closes by itself when it works again.\n\n${mark(broken.map((b) => b.key))}`,
    assignees: [process.env.GITHUB_REPOSITORY.split("/")[0]],
  });
  console.log(`opened ${issue.html_url}`);
} else if (open && news.length) {
  await gh("POST", `/${open.number}/comments`, { body: `Now broken too:\n\n${list(news)}` });
  await gh("PATCH", `/${open.number}`, { body: open.body.replace(MARK, mark([...told, ...news.map((b) => b.key)])) });
  console.log(`added to ${open.html_url}`);
} else if (open && !broken.length) {
  await gh("PATCH", `/${open.number}`, { state: "closed", state_reason: "completed" });
  console.log(`closed ${open.html_url}`);
} else console.log(open ? `already told: ${open.html_url}` : "nothing to tell");
