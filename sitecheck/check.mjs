#!/usr/bin/env node
// Does the site work for a visitor? Uses it in Chromium (Chrome, Edge) and WebKit (Safari's engine):
// opens the home page, a paper and its PDF, searches, and presses each log-in button. What fails is
// tried again after a while; only what fails twice is broken. Run by .github/workflows/site-check.yml.
//
//   npm --prefix sitecheck ci && npx --prefix sitecheck playwright install chromium webkit
//   node sitecheck/check.mjs [--retry-after <seconds>] [--out <file.json>] [--pretend-login-broken]
//
// Exits 1 if something is broken. It stops at the providers' own log-in pages, so it can't tell that
// coming back from them works. The site counts it as one of our own tools (reqlog.ts, "site").
// --pretend-login-broken takes the providers out of our security policy, as on 2026-12-18, when the
// log-in buttons did nothing for three days: to see that it is noticed.
import { writeFileSync } from "node:fs";
import * as playwright from "playwright";

const SITE = "https://opencryptology.org";
const PAPER = "/2024/001";
const TIMEOUT = 15_000;
const args = process.argv.slice(2);
const option = (name, or) => (args.includes(name) ? args[args.indexOf(name) + 1] : or);
const RETRY_AFTER = Number(option("--retry-after", 180));
const PRETEND = args.includes("--pretend-login-broken");

const BROWSERS = { chromium: "Chrome", webkit: "Safari" };
const PROVIDERS = { github: ["GitHub", "github.com"], google: ["Google", "accounts.google.com"], orcid: ["ORCID", "orcid.org"] };

const must = (ok, why) => {
  if (!ok) throw new Error(why);
};
async function open(page, path) {
  const res = await page.goto(SITE + path, { waitUntil: "load" });
  must(res.status() === 200, `${path} answered ${res.status()}`);
}

/** What a visitor does. `broken` is what the maintainer reads when it fails. */
const STEPS = {
  home: {
    broken: "The home page doesn't open",
    async run(page) {
      await open(page, "/");
      await page.locator("a.site-name").waitFor();
      must(await page.evaluate(() => [...document.styleSheets].some((s) => s.href?.includes("/static/style.css"))), "the style sheet didn't load");
    },
  },
  paper: {
    broken: "Paper pages or their PDFs don't open",
    async run(page) {
      await open(page, PAPER);
      const pdf = await page.locator("a.btn-pdf").first().getAttribute("href");
      const got = await page.evaluate(async (href) => {
        const r = await fetch(href, { headers: { range: "bytes=0-1023" } });
        return { status: r.status, start: (await r.text()).slice(0, 5) };
      }, pdf);
      must(got.start === "%PDF-", `${pdf} answered ${got.status} and isn't a PDF`);
    },
  },
  search: {
    broken: "Search doesn't work",
    async run(page) {
      await open(page, "/");
      await page.locator(".nav-search summary").click();
      const box = page.locator('.nav-search input[name="q"]');
      await box.fill("lattice");
      await box.press("Enter");
      await page.waitForURL((u) => u.pathname === "/search");
      await page.locator(".result-row").first().waitFor();
    },
  },
  ...Object.fromEntries(
    Object.entries(PROVIDERS).map(([id, [name, host]]) => [
      `login-${id}`,
      {
        broken: `The ${name} log-in button doesn't reach ${name}`,
        async run(page) {
          await open(page, PAPER);
          await page.locator("a.nav-account").click();
          await page.locator(`#login-dialog form[action="/auth/${id}"] button`).click();
          await page.waitForURL((u) => u.hostname === host, { waitUntil: "commit" });
        },
      },
    ]),
  ),
};
// Found along the way: this browser has no extensions, so what it reports is ours.
const CLEAN = "Our own pages have something blocked or crashing";

/** Runs these steps in one browser. Returns what failed: Map of step to the reason. */
async function tryIn(browserName, steps) {
  const failed = new Map();
  const browser = await playwright[browserName].launch();
  try {
    const probe = await browser.newPage();
    const userAgent = `${await probe.evaluate(() => navigator.userAgent)} open-cryptology-browser-check/1.0`;
    await probe.close();
    const faults = new Set();
    await Promise.all(
      steps.filter((s) => STEPS[s]).map(async (step) => {
        const context = await browser.newContext({ userAgent, locale: "en-US", viewport: { width: 1280, height: 900 } });
        context.setDefaultTimeout(TIMEOUT);
        try {
          await context.exposeBinding("__blocked", ({ frame }, what) => {
            if (frame.url().startsWith(`${SITE}/`)) faults.add(what);
          });
          await context.addInitScript(() =>
            document.addEventListener("securitypolicyviolation", (e) => window.__blocked(`${location.pathname}: our security policy (${e.effectiveDirective}) blocked ${e.blockedURI.split("?")[0]}`)),
          );
          if (PRETEND)
            await context.route(`${SITE}${PAPER}`, async (route) => {
              const response = await route.fetch();
              const headers = response.headers();
              headers["content-security-policy"] = headers["content-security-policy"].replace(/form-action [^;]*/, "form-action 'self'");
              await route.fulfill({ response, headers });
            });
          const page = await context.newPage();
          page.on("pageerror", (e) => {
            if (page.url().startsWith(`${SITE}/`)) faults.add(`${new URL(page.url()).pathname}: ${e.message}`);
          });
          await STEPS[step].run(page);
        } catch (e) {
          failed.set(step, e.message.split("\n")[0].slice(0, 200));
        } finally {
          await context.close();
        }
      }),
    );
    if (faults.size) failed.set("clean", [...faults].sort().slice(0, 5).join("; ").slice(0, 600));
  } finally {
    await browser.close();
  }
  return failed;
}

const all = [...Object.keys(STEPS), "clean"];
const names = Object.keys(BROWSERS);
const first = await Promise.all(names.map((b) => tryIn(b, all)));
let twice = first;
if (first.some((f) => f.size)) {
  names.forEach((b, i) => first[i].forEach((why, step) => console.log(`failed once: ${step} in ${b}: ${why}`)));
  console.log(`trying again in ${RETRY_AFTER} s`);
  await new Promise((done) => setTimeout(done, RETRY_AFTER * 1000));
  // All the steps when "clean" failed: any of them can be the one that shows it.
  twice = await Promise.all(names.map((b, i) => (first[i].size ? tryIn(b, first[i].has("clean") ? all : [...first[i].keys()]) : new Map())));
}

/** [{ key, title, why }], one per step that failed both times in some browser. */
const broken = all.flatMap((step) => {
  const where = names.filter((_, i) => first[i].has(step) && twice[i].has(step));
  if (!where.length) return [];
  const title = `${STEPS[step]?.broken ?? CLEAN}${where.length === names.length ? "" : ` in ${where.map((b) => BROWSERS[b]).join(" and ")}`}`;
  return [{ key: step, title, why: [...new Set(where.map((b) => `${BROWSERS[b]}: ${twice[names.indexOf(b)].get(step)}`))] }];
});
for (const b of broken) console.log(`BROKEN: ${b.title}\n  ${b.why.join("\n  ")}`);
if (!broken.length) console.log(`works: ${Object.keys(STEPS).join(", ")} in ${Object.values(BROWSERS).join(" and ")}`);
const out = option("--out");
if (out) writeFileSync(out, JSON.stringify(broken));
process.exitCode = broken.length ? 1 : 0;
