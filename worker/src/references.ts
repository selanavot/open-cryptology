// Links between ePrint papers, independent of Semantic Scholar's totals.
import { relatedPapers } from "./related";
import { isOverloaded } from "./burst";
import { listCounts } from "./counts";
import { parseAuthors, type Env } from "./db";
import { html, type Html } from "./html";
import { hasTex } from "./layout";
import { pager, paperRow, pills, rows } from "./ui";

const PER_PAGE = 20;
type Direction = "cited-by" | "references" | "related";
interface Match { id: string; title: string; authors: string }
interface Links { tabs: Html; list?: Html; suggestions?: Html; katex?: boolean }

// A new PDF invalidates its outgoing links even before the next indexing run.
const FROM = `FROM paper_references r
  JOIN reference_sources s ON s.paper_id = r.citing_id
  JOIN papers src ON src.id = r.citing_id AND lower(src.pdf_sha256) = s.pdf_sha256
  JOIN papers dest ON dest.id = r.cited_id
  WHERE src.withdrawn = 0 AND dest.withdrawn = 0 AND src.pdf_key IS NOT NULL`;
const incoming = `${FROM} AND r.cited_id = ?1`;
const outgoing = `${FROM} AND r.citing_id = ?1`;

export async function paperLinks(env: Env, id: string, url: URL): Promise<Links | null> {
  const requested = url.searchParams.get("links");
  const view = requested === "cited-by" || requested === "references" || requested === "related" ? requested : null;
  // Count both directions in the overview's existing batch.
  let counts: { cited: number; refs: number } | null;
  try {
    counts = await env.DB.prepare(`SELECT
      (SELECT count(*) ${incoming}) AS cited, (SELECT count(*) ${outgoing}) AS refs`)
      .bind(id).first();
  } catch (e) {
    if (isOverloaded(e)) throw e;
    console.error("paper references", e instanceof Error ? e.message : e);
    return null;
  }
  if (!counts || !(counts.cited || counts.refs)) return null;
  const href = (dir: Direction, n = 1) => `/${id}?links=${dir}${n > 1 ? `&links_page=${n}` : ""}`;
  const tabs = pills("Paper sections", [
    { label: "Overview", href: `/${id}`, current: !view },
    { label: "Cited by", count: counts.cited, href: href("cited-by"), current: view === "cited-by" },
    { label: "References", count: counts.refs, href: href("references"), current: view === "references" },
    { label: "Related papers", href: href("related"), current: view === "related" },
  ]);
  if (!view || view === "related") {
    try {
      const related = await relatedPapers(env, id, view ? url : null, FROM);
      return { tabs, ...related };
    } catch (e) {
      if (isOverloaded(e)) throw e;
      console.error("related papers", e instanceof Error ? e.message : e);
      return view ? { tabs, list: html`<p class="mt-3">Related papers are temporarily unavailable.</p>` } : { tabs };
    }
  }

  const cited = view === "cited-by";
  const pages = Math.max(1, Math.ceil((cited ? counts.cited : counts.refs) / PER_PAGE));
  const at = Math.min(pages, Math.max(1, Math.floor(Number(url.searchParams.get("links_page")) || 1)));
  const p = cited ? "src" : "dest";
  const { results } = await env.DB.prepare(
    `SELECT ${p}.id, ${p}.title, ${p}.authors ${cited ? incoming : outgoing}
       ORDER BY ${p}.year DESC, ${p}.num DESC LIMIT ?2 OFFSET ?3`,
  ).bind(id, PER_PAGE, (at - 1) * PER_PAGE).all<Match>();
  const counted = await listCounts(env, results.map((r) => r.id));
  const reverse = cited ? "references" : "cited-by";
  const items = results.map((r) => paperRow(
    { id: r.id, title: r.title, authors: parseAuthors(r.authors), counts: counted(r.id) },
    html`<a href="/${r.id}?links=${reverse}">${cited ? "References" : "Cited by"}</a>`,
  ));
  const list = html`<section class="mt-3">
    <h5>${cited ? "Cited by" : "References"} on Open Cryptology</h5>
    <details class="small text-muted mb-2"><summary>How we match citations</summary>
      We look for ePrint links or titles and authors in extracted bibliographies.
      Matches can be incomplete or mistaken. Only ePrint papers here are counted.
      Semantic Scholar counts citations separately.
    </details>
    ${items.length ? rows(items) : html`<p>No matches found yet.</p>`}
    ${pager({ prev: at > 1 ? href(view, at - 1) : null, next: at < pages ? href(view, at + 1) : null, at: { page: at, pages } })}
  </section>`;
  return { tabs, list, katex: hasTex(...results.map((r) => r.title)) };
}
