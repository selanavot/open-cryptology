// Version history: every distinct PDF we hold for a paper (db `versions`), labelled by when the
// source captured it ("copy captured 2024-03-02"), not by ePrint revision numbers, which we don't
// know for copies from public mirrors. See docs/VERSIONS.md.

import type { Version } from "./db";
import { html, type Html } from "./html";
import { versionsLine } from "./layout";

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

export const versionPath = (id: string, v: Pick<Version, "stamp">): string => `/${id}/versions/${v.stamp}.pdf`;

export function fmtSize(n: number | null): string {
  if (!n) return "";
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

const day = (iso: string) => iso.slice(0, 10);

/** The paper page's Versions line, newest first (see versionsLine). A date is when our copy was
 *  captured; its tooltip says so, with where it came from and its size. */
export function versionsList(id: string, versions: Version[]): Html | "" {
  return versionsLine(versions.map((v) => {
    const about = [`Copy captured ${day(v.captured_at)}`, SOURCE_SHORT[v.source] ?? v.source, fmtSize(v.size)].filter(Boolean).join(" · ");
    return html`<a href="${versionPath(id, v)}" rel="nofollow" title="${about}"><time datetime="${v.captured_at}">${day(v.captured_at)}</time></a>`;
  }));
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
