// The body of a paper's page and of an original manuscript's: one layout, so the two can't drift
// apart. What names the record goes above the abstract (folded to its first lines, app.js), its
// files and links in the side column, and the bot scans and discussion under both, full width.
import { citationBlock, type Citations } from "./citations";
import { commentsSection, type Thread } from "./comments";
import { followButton } from "./follows";
import { html, type Html, type Val } from "./html";
import { icons } from "./layout";
import { readsBlock } from "./reads";
import { scansSection, type Scans } from "./scans";

export interface RecordBody {
  id: string;
  url: URL;
  /** Above the abstract: number, title, authors and any notices. */
  head: Val;
  abstract: string | null;
  /** The selected citation list replaces just the abstract. */
  paperLinks?: { tabs: Html; list?: Html; suggestions?: Html } | null;
  pdfHref: string | null;
  /** The side column, under PDF and Follow: a note, the versions, the reads chart, small links. */
  note?: Val;
  versions: Val;
  reads: Parameters<typeof readsBlock>[0] | null | undefined;
  citations?: Citations | null;
  links: Val;
  /** A second line of links (a manuscript's uploader's). */
  more?: Val;
  scans: Scans;
  thread: Thread;
}

export function recordBody(r: RecordBody): Html {
  return html`<div class="paper-row">
  <div class="paper-main">
    ${r.head}
    ${r.paperLinks?.tabs}
    ${r.paperLinks?.list ?? html`<h5 class="mt-3">Abstract</h5>
    <div class="paper-abstract cm-body tex">${r.abstract || "No abstract available."}</div>`}
  </div>
  <div id="metadata" class="paper-meta">
    <div class="meta-top">
      ${r.pdfHref && html`<a class="btn btn-pdf" href="${r.pdfHref}">${icons.pdf}PDF</a>`}
      ${followButton(r.id, 0, { style: "button" })}
    </div>
    ${r.note}
    ${r.versions}
    ${r.citations?.total ? citationBlock(r.citations, r.reads) : r.reads && readsBlock(r.reads)}
    <div class="meta-links">
      ${r.links}
    </div>
    ${r.more}
    ${r.paperLinks && !!r.citations?.total && html`<p class="small text-muted mt-2 citation-note">Cited by counts matches on Open Cryptology. The chart uses Semantic Scholar.</p>`}
    ${r.paperLinks?.suggestions}
  </div>
</div>
${scansSection(r.scans, r.url)}
${commentsSection(r.thread, r.url)}`;
}
