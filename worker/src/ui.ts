// Shared page pieces, so a new page looks like the others without new CSS. A page picks its column
// with page({ width }) (layout.ts): "narrow" for text and forms, "list" for lists of papers or posts.
// Inside it: pageTitle, pills (filters), rows of papers (paperRow), and a pager under any list
// that can grow. The classes are in style.css under "shared page pieces".
import { html, raw, type Html, type Val } from "./html";

const fmtInt = (n: number): string => n.toLocaleString("en-US");

/** The page's h1, with an optional action (e.g. a button) on the right. */
export function pageTitle(title: Val, action: Val = ""): Html {
  const h = html`<h1 class="page-title">${title}</h1>`;
  return action ? html`<div class="page-head">${h}${action}</div>` : h;
}

export interface Pill {
  href: string;
  label: Val;
  count?: number;
  current?: boolean;
}

/** One-line filter links, the current one shaded (the year page's months, /missing's statuses). */
export function pills(label: string, items: Pill[]): Html {
  return html`<nav class="pills" aria-label="${label}">${items.map(
    (p) =>
      html`<a href="${p.href}"${p.current ? html` aria-current="page"` : ""}>${p.label}${p.count !== undefined ? html` <span>${fmtInt(p.count)}</span>` : ""}</a>`,
  )}</nav>`;
}

/** Authors for a one-line list: up to four, else the first three and "and N more". */
export function shortAuthors(authors: string[]): string {
  return authors.length > 4 ? `${authors.slice(0, 3).join(", ")} and ${authors.length - 3} more` : authors.join(", ");
}

/** A list row: title (and a line under it) on the left, small grey details on the right.
 *  `hidden` rows wait for a "Show more" (app.js); `corner` goes under the details (a comment count). */
export function row(main: Val, sub: Val, meta: Val, o: { hidden?: boolean; corner?: Val; cls?: string } = {}): Html {
  return html`<li${o.cls ? html` class="${o.cls}"` : ""}${o.hidden ? html` hidden` : ""}><div class="row-main">${main}${sub ? html`<div class="row-sub">${sub}</div>` : ""}</div><div class="row-meta">${meta}</div>${o.corner ?? ""}</li>\n`;
}

const BUBBLE = raw(
  `<svg class="cm-n-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2.5 2.5h11v8h-6l-3 3v-3h-2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`,
);

/** A paper's comment count in a list row's lower right (bubble and number, 0 included), linking
 *  to its discussion. `link: false` inside a row that is a link already. */
export function commentCount(id: string, comments: number | undefined, o: { link?: boolean } = {}): Html {
  const n = comments ?? 0;
  const title = `${fmtInt(n)} comment${n === 1 ? "" : "s"}`;
  return o.link === false
    ? html`<span class="cm-n" title="${title}">${BUBBLE}${fmtInt(n)}</span>`
    : html`<a class="cm-n" href="/${id}#comments" title="${title}">${BUBBLE}${fmtInt(n)}</a>`;
}

/** A row for an ePrint paper: title and authors, then its id and `status` (a link or text), and
 *  its comment count in the lower right. */
export function paperRow(p: { id: string; title: string | null; authors: string[]; withdrawn?: boolean; comments?: number }, status: Val): Html {
  return row(
    html`<a class="result-title tex" href="/${p.id}">${p.title || (p.withdrawn ? "Withdrawn paper" : "Untitled")}</a>`,
    p.authors.length ? shortAuthors(p.authors) : "",
    html`<a class="paperlink" href="/${p.id}">${p.id}</a> · ${status}${p.withdrawn ? " · withdrawn" : ""}`,
    { corner: commentCount(p.id, p.comments) },
  );
}

/** The list that holds rows. */
export const rows = (items: Val): Html => html`<ol class="rows">${items}</ol>`;

export interface PagerOpts {
  prev?: string | null;
  next?: string | null;
  /** Shown between the links as "page of pages" when the total is known. */
  at?: { page: number; pages: number };
  label?: string;
  prevText?: string;
  nextText?: string;
}

/** Previous / Next links under a list; nothing when there is only one page. */
export function pager(o: PagerOpts): Html | "" {
  if (!o.prev && !o.next) return "";
  return html`<nav class="pager" aria-label="${o.label ?? "Pages"}">${o.prev ? html`<a href="${o.prev}" rel="prev">${o.prevText ?? "Previous"}</a>` : html`<span></span>`}${
    o.at ? html`<span class="pager-at">${o.at.page} of ${o.at.pages}</span>` : ""
  }${o.next ? html`<a href="${o.next}" rel="next">${o.nextText ?? "Next"}</a>` : html`<span></span>`}</nav>`;
}

/** Links between the maintainers' review pages, at the top of each. */
export function reviewNav(openReports?: number): Html {
  return html`<p class="small"><a href="/review/reports">Reports${openReports !== undefined ? ` (${openReports} open)` : ""}</a> · <a href="/review">Uploads</a> · <a href="/review/authors">Authorship</a></p>`;
}
