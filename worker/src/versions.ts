// Version history: every distinct PDF we hold for a paper (db `versions`), labelled by when the
// source captured it ("copy captured 2024-03-02"), not by ePrint revision numbers, which we don't
// know for copies from public mirrors. See docs/VERSIONS.md.

import type { Version } from "./db";
import { html, type Html } from "./html";
import { metaList } from "./layout";

const SOURCE_SHORT: Record<string, string> = {
  "github-mirror": "GitHub mirror",
  wayback: "Wayback Machine",
  upload: "verified upload",
  other: "public copy",
};

/** Where the mirror's PDFs came from; /eprint links these and llms.txt names them. */
export const PDF_SOURCES = {
  asia: "https://eprint.iacr.asia/",
  wayback: "https://web.archive.org/",
  // Oldest first: the original mirror, then the update of it that our copies were taken from.
  github: ["https://github.com/tuxxy/IACR-eprint-mirror", "https://github.com/arturo-kong/IACR-eprint-mirror"],
};

/** The page to credit for one copy: the mirror's repository, or the Wayback Machine's own page for
 *  that capture (source_url is its raw `id_` form). Uploads are anonymous and have none. */
export function sourceHref(v: Pick<Version, "source" | "source_url">): string | null {
  const u = v.source_url ?? "";
  if (v.source === "github-mirror") {
    const m = /^https:\/\/raw\.githubusercontent\.com\/([\w.-]+\/[\w.-]+)\//.exec(u);
    return m ? `https://github.com/${m[1]}` : null;
  }
  if (v.source === "wayback") {
    const m = /^(https:\/\/web\.archive\.org\/web\/\d+)(?:id_)?(\/https?:\/\/.+)$/.exec(u);
    return m ? `${m[1]}${m[2]}` : null;
  }
  return null;
}

export const versionPath = (id: string, v: Pick<Version, "stamp">): string => `/${id}/versions/${v.stamp}.pdf`;

export function fmtSize(n: number | null): string {
  if (!n) return "";
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

const day = (iso: string) => iso.slice(0, 10);

/** The paper page's Versions row, newest first; older copies fold away (metaList). */
export function versionsList(id: string, versions: Version[]): Html | "" {
  if (!versions.length) return "";
  return html`<dt id="versions">Versions</dt>
      <dd>${metaList(versions.map((v) => {
        const label = SOURCE_SHORT[v.source] ?? v.source;
        const href = sourceHref(v);
        const size = fmtSize(v.size);
        return html`<a href="${versionPath(id, v)}" rel="nofollow" title="Copy captured ${day(v.captured_at)}"><time datetime="${v.captured_at}">${day(v.captured_at)}</time></a>
          <small class="text-muted">${href ? html`<a href="${href}" rel="noopener nofollow">${label}</a>` : label}${size && ` · ${size}`}</small>`;
      }))}</dd>`;
}

export function versionJson(origin: string, id: string, v: Version, pdfKey: string | null) {
  return {
    url: `${origin}${versionPath(id, v)}`,
    captured_at: v.captured_at,
    label: `copy captured ${day(v.captured_at)}`,
    source: v.source,
    source_url: v.source_url,
    size: v.size,
    sha256: v.sha256,
    is_default_pdf: v.r2_key === pdfKey,
  };
}
