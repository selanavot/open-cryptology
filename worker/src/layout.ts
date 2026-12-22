import { TURNSTILE_JS, turnstileOn } from "./turnstile";
import type { Env } from "./db";
import { html, raw, type Html, type Val } from "./html";
import { loginDialog } from "./login";
import { pageTitle } from "./ui";

const KATEX = "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.19.1";
const KATEX_SRI = {
  css: "sha384-WwGtaC6ywCHxA5cstpj/3+xIZvTez8dq2IcBQaXRkenHZ7FVVq1ZROtURwfbtTlG",
  js: "sha384-a1WQdjRj162i159OYq041X6I4K8NenkrI09LlPmiHg0YOb7CR+wJOraXwK9abpnE",
  autoRender: "sha384-bjyGPfbij8/NDKJhSGZNP/khQVgtHUE5exjm4Ydllo42FwIgYsdLO2lXGmRBf5Mz",
};
/** A hash of app.js, style.css and the icons every page links by it. When one changes,
 *  test/asset-version.test.ts fails and prints the new value to put here. A pre-built page made
 *  under another value is made again (prebuilt.ts). */
export const ASSET_VER = "008865f870";

export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": [
    "default-src 'none'",
    "script-src 'self' https://cdnjs.cloudflare.com https://challenges.cloudflare.com https://static.cloudflareinsights.com",
    "frame-src https://challenges.cloudflare.com",
    // KaTeX writes inline style attributes.
    "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    "font-src https://cdnjs.cloudflare.com",
    // Profile photos of signed-in people come straight from GitHub and Google.
    "img-src 'self' data: https://avatars.githubusercontent.com https://*.googleusercontent.com",
    "connect-src 'self' https://challenges.cloudflare.com https://cloudflareinsights.com",
    // The log-in buttons are forms that POST to /auth/<provider>, which redirects to the provider;
    // Chrome and Safari apply form-action to that redirect too, so each provider's host is here.
    "form-action 'self' https://github.com https://accounts.google.com https://orcid.org",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    // What the policy blocks in visitors' browsers: browserreports.ts.
    "report-uri /api/browser-report",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "cross-origin-opener-policy": "same-origin",
};

/** Whether a piece of text likely needs KaTeX (so plain pages skip the CDN entirely). */
export const hasTex = (...texts: (string | null | undefined)[]): boolean =>
  texts.some((t) => !!t && /\$|\\\(|\\\[/.test(t));

export interface PageOpts {
  title: string;
  description?: string;
  body: Html;
  status?: number;
  cache?: string; // Cache-Control
  katex?: boolean;
  /** Pages with a Preview tab: when `katex` is off, app.js loads KaTeX on the first preview. (Every
   *  page can, once logging in is set up, for the titles in the bell's panel.) */
  texPreview?: boolean;
  /** Link shown in the "unofficial mirror" strip; defaults to the ePrint homepage. */
  original?: string;
  originalLabel?: string;
  /** Absolute URL; also og:url. Pages without one get no Open Graph tags. */
  canonical?: string;
  /** Absolute URL of the social preview image. */
  ogImage?: string;
  ogType?: "website" | "article";
  /** Extra <head> markup (e.g. Scholar meta tags, JSON-LD). */
  head?: Html;
  noindex?: boolean;
  query?: string;
  headers?: Record<string, string>;
  /** The content column: "narrow" for text and forms, "list" for lists; the full box without one. */
  width?: "narrow" | "list";
}

export function page(env: Env, o: PageOpts): Response {
  const site = env.SITE_NAME;
  const login = !!(env.GITHUB_CLIENT_ID || env.GOOGLE_CLIENT_ID || env.ORCID_CLIENT_ID || env.AUTH_DEV_LOGIN === "1");
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${o.title === site || o.title.startsWith(`${site}:`) ? o.title : `${o.title} · ${site}`}</title>
${o.description && html`<meta name="description" content="${o.description}">`}
${o.canonical && html`<link rel="canonical" href="${o.canonical}">`}
${o.noindex && html`<meta name="robots" content="noindex">`}
${o.canonical && !o.noindex &&
html`<meta property="og:site_name" content="${site}">
<meta property="og:type" content="${o.ogType ?? "website"}">
<meta property="og:title" content="${o.title}">
${o.description && html`<meta property="og:description" content="${o.description}">`}
<meta property="og:url" content="${o.canonical}">
${o.ogImage && html`<meta property="og:image" content="${o.ogImage}">
<meta property="og:image:width" content="1280">
<meta property="og:image:height" content="640">
<meta property="og:image:alt" content="Open Cryptology: discussion, original manuscripts, and a searchable ePrint mirror">`}
<meta name="twitter:card" content="${o.ogImage ? "summary_large_image" : "summary"}">`}
${o.head}
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#FFC72C">
<link rel="icon" href="/favicon.svg?v=${ASSET_VER}" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ASSET_VER}">
<link rel="stylesheet" href="/static/style.css?v=${ASSET_VER}">
${o.katex &&
html`<link rel="stylesheet" href="${KATEX}/katex.min.css" integrity="${KATEX_SRI.css}" crossorigin="anonymous" referrerpolicy="no-referrer">
<script defer src="${KATEX}/katex.min.js" integrity="${KATEX_SRI.js}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script defer src="${KATEX}/contrib/auto-render.min.js" integrity="${KATEX_SRI.autoRender}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>`}
${!o.katex && (o.texPreview || login) && // a preview, or a title in the bell's panel
html`<template id="katex-assets"><link rel="stylesheet" href="${KATEX}/katex.min.css" integrity="${KATEX_SRI.css}" crossorigin="anonymous" referrerpolicy="no-referrer">
<script src="${KATEX}/katex.min.js" integrity="${KATEX_SRI.js}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="${KATEX}/contrib/auto-render.min.js" integrity="${KATEX_SRI.autoRender}" crossorigin="anonymous" referrerpolicy="no-referrer"></script></template>`}
<script defer src="/static/errors.js?v=${ASSET_VER}"></script>
<script defer src="/static/app.js?v=${ASSET_VER}"></script>
${/^[0-9a-f]{32}$/.test(env.CF_BEACON_TOKEN ?? "") && raw(`<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "${env.CF_BEACON_TOKEN}"}'></script>`)}
${turnstileOn(env) && html`<script src="${TURNSTILE_JS}" async defer></script>`}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header id="topNavbar">
  <nav class="navbar" aria-label="Main">
    <div class="container nav-inner">
      <input type="checkbox" id="nav-toggle" class="nav-toggle" aria-label="Show menu">
      <label for="nav-toggle" class="nav-burger" aria-hidden="true"><span></span><span></span><span></span></label>
      <a class="site-name" href="/"><img class="site-logo" src="/static/logo.svg?v=${ASSET_VER}" alt="" width="40" height="40">${site}</a>
      <ul class="nav-links">
        <li><a href="/manuscripts">Manuscripts</a></li>
        <li><a href="/eprint">ePrint papers</a></li>
        <li><a href="/submit">Submit</a></li>
        ${login && html`<li class="nav-login"><a href="/account">Log in</a></li>`}
      </ul>
      ${login && html`<details class="nav-bell" hidden>
        <summary aria-label="Notifications">${bellIcon()}<span class="bell-count"></span></summary>
        <div class="nt-panel"></div>
      </details>
      <a href="/account" class="nav-account">Log in</a>`}
      <details class="nav-search">
        <summary title="Search" aria-label="Search">${searchIcon()}</summary>
        <form class="nav-search-dd" action="/search" method="get" role="search">
          <div class="input-group">
            <input type="search" name="q" value="${o.query ?? ""}" class="form-control" placeholder="Search papers, manuscripts and people, or go to 2024/123" aria-label="Search papers, manuscripts and people" autocomplete="off">
            <button class="btn btn-secondary" type="submit">Search</button>
          </div>
        </form>
      </details>
    </div>
  </nav>
</header>
<main id="main" class="container eprintContent">
${o.width ? html`<div class="page-${o.width}">${o.body}</div>` : o.body}
</main>
${footer(env)}
${login && loginDialog(env)}
</body>
</html>`;
  return new Response(doc.value, {
    status: o.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": o.cache ?? "public, max-age=300",
      ...SECURITY_HEADERS,
      ...o.headers,
    },
  });
}

function footer(env: Env): Html {
  return html`<footer class="container site-footer">
  <nav aria-label="Footer">
    <a href="/llms.txt">For AI agents (llms.txt)</a> ·
    <a href="/contact">Contact</a> ·
    <a href="${env.REPO_URL}">Source on GitHub</a> ·
    <a href="/privacy">Privacy</a> ·
    <a href="/terms">Terms</a> ·
    <a href="${env.ISSUES_URL}">Report an issue</a>
  </nav>
</footer>`;
}

/** The navbar's bell (our own drawing). Pages are cached for everyone, so it is hidden until app.js sees who is logged in. */
function bellIcon(): Html {
  return html`<svg viewBox="0 0 24 24" width="25" height="25" aria-hidden="true" focusable="false"><path d="M12 3.2a6 6 0 0 0-6 6c0 5-2.2 6.6-2.2 7.6h16.4c0-1-2.2-2.6-2.2-7.6a6 6 0 0 0-6-6zM9.8 19.6a2.3 2.3 0 0 0 4.4 0" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function searchIcon(): Html {
  // Hand-drawn magnifier (our own); inherits the navbar text colour.
  return html`<svg class="search-icon" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
  <circle cx="10" cy="10" r="6.5" fill="none" stroke="currentColor" stroke-width="2.4"/>
  <path d="M15 15l6 6" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>
</svg>`;
}

/** Small inline icons used on buttons (our own drawings). */
export const icons = {
  // a bell with a gear in its corner
  notifySettings: html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 9.2a6 6 0 0 0-12 0c0 5-2.2 6.6-2.2 7.6h6.4M9.4 20.6a2.6 2.6 0 0 0 1.6 1"/><circle cx="17.4" cy="17.2" r="2.9"/></g><circle cx="17.4" cy="17.2" r="4.7" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="1.85 1.84"/></svg>`,
  pdf: html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 1h5.5L13 4.5V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M9 1v4h4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 9h5M5.5 11.5h3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
  copy: html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="5" y="5" width="9" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3.5 11H3a1 1 0 0 1-1-1V2.5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1V3" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`,
};

const chevron = html`<svg class="cite-chev" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** The side column's BibTeX toggle, among its last links: "BibTeX" opens the entry in a panel on
 *  the next line (CSS only, `.cite[open] ~ .cite-panel`), so it is in the HTML and works without JS.
 *  `between` goes after the toggle on the same row (e.g. the ePrint link). One span per line, so a
 *  wrapped line keeps a hanging indent; the text (and what Copy copies) is unchanged. */
export function citeControl(bib: string, between: Html | "" = ""): Html {
  return html`<span class="cite-links"><details class="cite" id="cite"><summary>BibTeX${chevron}</summary></details>
      ${between}</span>
      <div class="cite-panel">
        <button type="button" class="cite-copy" data-copy="bibtex" aria-label="Copy BibTeX to clipboard">${icons.copy}<span>Copy</span></button>
        <pre id="bibtex">${bib.split("\n").map((l) => html`<span>${l}\n</span>`)}</pre>
      </div>`;
}

/** "Versions", on one line of a paper's or manuscript's side column: past two, the newest stays and
 *  the rest open on the next line (CSS only, as BibTeX does). */
export function versionsLine(items: Html[]): Html | "" {
  if (!items.length) return "";
  const shown = items.length > 2 ? items.slice(0, 1) : items;
  const rest = items.slice(shown.length);
  return html`<div class="meta-versions" id="versions"><strong>Version${items.length > 1 ? "s" : ""}</strong>${shown}${rest.length
    ? html`<details><summary>${rest.length} earlier${chevron}</summary></details><div class="versions-rest">${rest}</div>`
    : ""}</div>`;
}

/** ePrint-style card: centred h3 header with the gradient underline, then content. */
export function card(title: Val, content: Val, cls = "", id = "", beside: Val = ""): Html {
  return html`<section class="eprintCard ${cls}"${id ? html` id="${id}"` : ""}>
  <div class="eprintCardHeader${beside ? " with-beside" : ""}"><h3>${title}</h3>${beside}</div>
  <div class="eprintCardContent">${content}</div>
</section>`;
}

const CATEGORY_SLUGS: Record<string, string> = {
  Applications: "applications",
  "Cryptographic protocols": "protocols",
  Foundations: "foundations",
  Implementation: "implementation",
  "Secret-key cryptography": "secretkey",
  "Public-key cryptography": "publickey",
  "Attacks and cryptanalysis": "attacks",
};
/** Category label -> ePrint-like badge (warm tints instead of ePrint's). */
export function categoryBadge(cat: string | null | undefined): Html | "" {
  if (!cat) return "";
  const slug = CATEGORY_SLUGS[cat] ?? "uncategorized";
  return html`<small class="badge category category-${slug}">${cat}</small>`;
}

/** Simple message page (errors, notices). */
export function messagePage(
  env: Env,
  status: number,
  title: string,
  body: Val,
  extra: Partial<PageOpts> = {},
): Response {
  return page(env, {
    title,
    status,
    cache: status >= 500 ? "no-store" : "public, max-age=60",
    noindex: status >= 400,
    width: "narrow",
    body: html`${pageTitle(title)}${body}`,
    ...extra,
  });
}
