// References from ePrint papers, independent of Semantic Scholar's totals.
import { isOverloaded } from "./burst";
import { listCounts } from "./counts";
import { parseAuthors, type Env } from "./db";
import { html, type Html } from "./html";
import { hasTex } from "./layout";
import { pager, paperRow, pills, row, rows, shortAuthors } from "./ui";

const PER_PAGE = 20;
type Direction = "cited-by" | "references";
interface Match { id: string | null; title: string; authors: string; arxiv: string | null; by_id: number | null }
interface Links { tabs: Html; list?: Html; katex?: boolean }

// A new PDF invalidates its outgoing links even before the next indexing run.
const FROM = `FROM paper_references r
  JOIN reference_sources s ON s.paper_id = r.citing_id
  JOIN papers src ON src.id = r.citing_id AND lower(src.pdf_sha256) = s.pdf_sha256
  JOIN papers dest ON dest.id = r.cited_id
  WHERE src.withdrawn = 0 AND dest.withdrawn = 0 AND src.pdf_key IS NOT NULL`;
const incoming = `${FROM} AND r.cited_id = ?1`;
const outgoing = `${FROM} AND r.citing_id = ?1`;

// Cross-listed papers already contribute one native edge in both directions.
const external = `FROM arxiv_references a
  JOIN reference_sources s ON s.paper_id = a.citing_id
  JOIN papers src ON src.id = a.citing_id AND lower(src.pdf_sha256) = s.pdf_sha256
  WHERE a.citing_id = ?1 AND a.eprint_id IS NULL AND src.withdrawn = 0 AND src.pdf_key IS NOT NULL`;
const references = `SELECT dest.id, dest.title, dest.authors,
    (SELECT arxiv_id FROM arxiv_references WHERE citing_id = ?1 AND eprint_id = dest.id) AS arxiv,
    NULL AS by_id, dest.year AS year, dest.num AS num ${outgoing}
  UNION ALL
  SELECT NULL, a.title, a.authors, a.arxiv_id, a.by_id, NULL, NULL ${external}
  ORDER BY year DESC, num DESC, arxiv DESC`;

export async function paperLinks(env: Env, id: string, url: URL): Promise<Links | null> {
  const requested = url.searchParams.get("links");
  const view = requested === "cited-by" || requested === "references" ? requested : null;
  // One query in the overview's existing batch. Load related titles only on demand.
  let counts: { cited: number; refs: number } | null;
  try {
    counts = await env.DB.prepare(`SELECT
      (SELECT count(*) ${incoming}) AS cited, (SELECT count(*) ${outgoing}) + (SELECT count(*) ${external}) AS refs`)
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
  ]);
  if (!view) return { tabs };

  const cited = view === "cited-by";
  const pages = Math.max(1, Math.ceil((cited ? counts.cited : counts.refs) / PER_PAGE));
  const at = Math.min(pages, Math.max(1, Math.floor(Number(url.searchParams.get("links_page")) || 1)));
  const query = cited
    ? `SELECT src.id, src.title, src.authors, NULL AS arxiv, NULL AS by_id ${incoming}
       ORDER BY src.year DESC, src.num DESC`
    : references;
  const { results } = await env.DB.prepare(query + " LIMIT ?2 OFFSET ?3")
    .bind(id, PER_PAGE, (at - 1) * PER_PAGE).all<Match>();
  const counted = await listCounts(env, results.flatMap((r) => r.id ? [r.id] : []));
  const reverse = cited ? "references" : "cited-by";
  const items = results.map((r) => {
    const authors = parseAuthors(r.authors);
    const href = `https://arxiv.org/abs/${r.arxiv}`;
    const link = r.arxiv && html`<a href="${href}" target="_blank" rel="noopener">arXiv:${r.arxiv} ↗</a>`;
    if (!r.id) return row(
      html`<a class="result-title tex" href="${href}" target="_blank" rel="noopener">${r.title}</a>`,
      shortAuthors(authors),
      html`${link}<div class="small text-muted">${r.by_id ? "ID match" : "Title and author match"}</div>`,
    );
    return paperRow(
      { id: r.id, title: r.title, authors, counts: counted(r.id) },
      html`<a href="/${r.id}?links=${reverse}">${cited ? "References" : "Cited by"}</a>${link && html`<br>${link}`}`,
    );
  });
  const list = html`<section class="mt-3">
    <h5>${cited ? "Cited by on Open Cryptology" : "References"}</h5>
    <details class="small text-muted mb-2"><summary>How we match citations</summary>
      We look for identifiers or matching titles and authors in ePrint bibliographies.
      Cited by counts ePrint papers. References can also link to arXiv, with matched versions counted once.
      Matches can be incomplete or mistaken.
      Semantic Scholar counts citations separately.
    </details>
    ${items.length ? rows(items) : html`<p>No matches found yet.</p>`}
    ${pager({ prev: at > 1 ? href(view, at - 1) : null, next: at < pages ? href(view, at + 1) : null, at: { page: at, pages } })}
  </section>`;
  return { tabs, list, katex: hasTex(...results.map((r) => r.title)) };
}
