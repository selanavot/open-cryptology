import { parseAuthors, type Env } from "./db";
import { html, type Html } from "./html";
import { hasTex } from "./layout";
import { row, rows, shortAuthors } from "./ui";

interface Paper { id: string; title: string; authors: string; refs: string; citing: string }
type Rank = "best" | "shared" | "together";
const labels = { best: "Best match", shared: "Shared references", together: "Cited together" };
const EXAMPLES = 5;

function match(p: Paper, refs: Set<string>, citing: Set<string>, rank: Rank) {
  const outgoing: string[] = JSON.parse(p.refs);
  const incoming: string[] = JSON.parse(p.citing);
  const shared = outgoing.filter((i) => refs.has(i));
  const together = incoming.filter((i) => citing.has(i));
  const cites = refs.has(p.id), cited = citing.has(p.id);
  const a = shared.length ? shared.length / Math.sqrt(refs.size * outgoing.length) : 0;
  const b = together.length ? together.length / Math.sqrt(citing.size * incoming.length) : 0;
  const bonus = cites || cited ? 0.1 : 0;
  const score = rank === "shared" ? a : rank === "together" ? b : 0.45 * (a + b) + bonus;
  const direction = cites && cited ? "Citations in both directions" : cites ? "Cited by this paper" : cited ? "Cites this paper" : "";
  return { p, shared, together, a, b, bonus, score, direction, nr: outgoing.length, nc: incoming.length };
}
type Match = ReturnType<typeof match>;

function summary(m: Match): Html {
  const counts: string[] = [];
  if (m.shared.length) counts.push(`${m.shared.length} shared reference${m.shared.length === 1 ? "" : "s"}`);
  if (m.together.length) counts.push(`Cited together by ${m.together.length}`);
  return html`<strong>Similarity ${m.score.toFixed(3)}</strong> <span>${counts.join(" · ")}</span>`;
}

function evidence(label: string, ids: string[], titles: Map<string, string>): Html | null {
  if (!ids.length) return null;
  const shown = ids.slice(0, EXAMPLES).filter((i) => titles.has(i));
  if (!shown.length) return null;
  return html`<strong>${label} (${shown.length < ids.length ? `${shown.length} of ` : ""}${ids.length})</strong>
    <ul>${shown.map((i) => html`<li><a class="tex" href="/${i}">${titles.get(i)}</a></li>`)}</ul>`;
}

function calculation(m: Match, rank: Rank, nr: number, nc: number) {
  const term = (label: string, overlap: number, x: number, y: number, value: number) =>
    html`<div>${label} · ${x && y ? `${rank === "best" ? "0.45 × " : ""}${overlap} / √(${x} × ${y})` : "No matches"}
      <strong>${(value * (rank === "best" ? 0.45 : 1)).toFixed(3)}</strong></div>`;
  return html`<div class="related-math">
    ${rank !== "together" && term("Shared references", m.shared.length, nr, m.nr, m.a)}
    ${rank !== "shared" && term("Cited together", m.together.length, nc, m.nc, m.b)}
    ${rank === "best" && html`<div>Direct citation <strong>${m.bonus.toFixed(3)}</strong></div>`}
    <div>Similarity score <strong>${m.score.toFixed(3)}</strong></div>
  </div>`;
}

function options(rank: Rank, indirect: boolean) {
  return html`<form class="related-options small" method="get">
    <input type="hidden" name="links" value="related">
    <label>Rank by <select name="related_rank" class="form-select">
      ${Object.entries(labels).map(([key, label]) => html`<option value="${key}"${rank === key ? html` selected` : ""}>${label}</option>`)}
    </select></label>
    <label><input type="checkbox" name="indirect" value="1"${indirect ? html` checked` : ""}> No known direct citation</label>
    <button class="btn btn-sm btn-secondary" type="submit">Apply</button>
  </form>
  <details class="related-help small text-muted">
    <summary>How scores work</summary>
    <p>Best match gives 45% to shared references and 45% to papers that cite both works.
    A direct citation in either direction adds 0.10 once. Each of the other rankings uses just the selected overlap.</p>
    <p>We divide each shared count by the square root of the product of the two list sizes.
    Missing signals contribute zero. Scores range from 0 to 1 and measure citation overlap.
    We show up to ten matches with at least two shared links in total.</p>
    <p>Only matched ePrint bibliographies on Open Cryptology count. Some links may be missing or mistaken.
    The citation chart uses separate Semantic Scholar totals.</p>
  </details>`;
}

// The offline index supplies only IDs. Recompute from current edges so removed
// papers and superseded PDFs no longer contribute, even before the next refresh.
export async function relatedPapers(env: Env, id: string, url: URL | null, from: string) {
  const requested = url?.searchParams.get("related_rank");
  const rank = requested === "shared" || requested === "together" ? requested : "best";
  const indirect = url?.searchParams.get("indirect") === "1";
  const key = `$.${rank}${indirect ? "_indirect" : ""}`;
  const { results } = await env.DB.prepare(`WITH selected(id) AS (
      SELECT value FROM related_papers rp, json_each(rp.candidates, ?2)
      WHERE rp.paper_id = ?1 AND key < ?3
    )
    SELECT p.id, p.title, p.authors,
      (SELECT json_group_array(r.cited_id) ${from} AND r.citing_id = p.id) AS refs,
      (SELECT json_group_array(r.citing_id) ${from} AND r.cited_id = p.id) AS citing
    FROM papers p WHERE p.withdrawn = 0 AND p.id IN (
      SELECT id FROM selected UNION ALL SELECT ?1 WHERE EXISTS (SELECT 1 FROM selected)
    )`).bind(id, key, url ? 10 : 3).all<Paper>();
  const source = results.find((p) => p.id === id);
  const refs = new Set<string>(source ? JSON.parse(source.refs) : []);
  const citing = new Set<string>(source ? JSON.parse(source.citing) : []);
  const matches = results.filter((p) => p !== source)
    .map((p) => match(p, refs, citing, rank))
    .filter((m) => m.shared.length + m.together.length >= 2 && m.score > 0 && !(indirect && m.bonus))
    .sort((x, y) => y.score - x.score || x.p.id.localeCompare(y.p.id));
  const href = `/${id}?links=related`;
  const tex = matches.some((m) => hasTex(m.p.title));
  if (!url) {
    if (!matches.length) return {};
    const suggestions = html`<section class="related-preview">
      <div><h5>Related papers</h5><a class="small" href="${href}">View all →</a></div>
      ${matches.map((m) => html`<p><a class="result-title tex" href="/${m.p.id}">${m.p.title}</a>
        <a class="related-score" href="${href}#match-${m.p.id}">${summary(m)}</a></p>`)}
    </section>`;
    return { suggestions, katex: tex };
  }

  // Resolve the visible examples for every match together, capped at 100 IDs.
  const ids = new Set(matches.flatMap((m) => [...m.shared.slice(0, EXAMPLES), ...m.together.slice(0, EXAMPLES)]));
  const titles = new Map<string, string>();
  if (ids.size) {
    const papers = await env.DB.prepare(
      "SELECT id, title FROM papers WHERE withdrawn = 0 AND id IN (SELECT value FROM json_each(?1))",
    ).bind(JSON.stringify([...ids])).all<{ id: string; title: string }>();
    for (const p of papers.results) titles.set(p.id, p.title);
  }
  const items = matches.map((m) => row(
    html`<a class="result-title tex" href="/${m.p.id}">${m.p.title}</a>`,
    html`${shortAuthors(parseAuthors(m.p.authors))}
      ${m.direction && html`<div>${m.direction}</div>`}
      <details class="related-detail" id="match-${m.p.id}">
        <summary>${summary(m)}</summary>
        ${calculation(m, rank, refs.size, citing.size)}
        ${evidence("Both papers cite", m.shared, titles)}
        ${evidence("Papers that cite both", m.together, titles)}
      </details>`,
    html`<a href="/${m.p.id}">${m.p.id}</a>`,
  ));
  const list = html`<section class="related-list">${options(rank, indirect)}
    ${items.length ? rows(items) : html`<p>No related papers found for this selection.</p>`}
  </section>`;
  return { list, katex: tex || hasTex(...titles.values()) };
}
