// Matching an ORCID record's works to our papers, and its owner to a paper's author list. Pure
// functions (no D1, no fetch) so they can be tested and measured on real records
// (scripts/authorship-measure.mjs). Used by authors.ts.

/** What we keep of an ORCID record: the name and the public works. */
export interface OrcidRecord {
  orcid: string;
  given: string;
  family: string;
  credit: string; // the "published name", or ""
  others: string[]; // other names
  works: OrcidWork[];
}

export interface OrcidWork {
  putCode: string;
  title: string;
  url: string; // the work's URL, or ""
  ids: { type: string; value: string; url: string }[];
  journal: string;
  source: string; // who added it: the person's own name, or a service such as "Crossref"
  self: boolean; // added by the person themselves, directly or through a service acting for them
  client: string; // the service's ORCID client id, or ""
}

/** ORCID's search-and-link tools: the person picks works from a list, so a work they add is the
 *  person's own claim, like one typed in by hand. */
const SEARCH_TOOLS = new Set([
  "0000-0002-5982-8983", // Scopus - Elsevier
  "0000-0002-3054-1567", // Crossref Metadata Search
  "0000-0003-1377-5676", // ResearcherID
  "APP-1DSJAQCZ1PW1VN5X", // Web of Science Researcher Profile Sync
  "APP-OKON44OLRIOZU944", // Web of Science
  "APP-EN52WHSMFO6TZT6B", // The Lens
  "APP-CO5OJTH11SC6AXRX", // CIÊNCIAVITAE
  "APP-HCGH49OO61VH1II3", // BASE
]);

/** Whether someone other than the person put this work on their record: a publisher (through
 *  Crossref or DataCite) or a university's repository. */
export const vouched = (w: OrcidWork): boolean => !w.self && !!w.client && !SEARCH_TOOLS.has(w.client);

// ---------------------------------------------------------------------------------------------
// reading ORCID's public API (v3.0 JSON)

type J = Record<string, unknown>;
const obj = (x: unknown): J => (x && typeof x === "object" ? (x as J) : {});
const str = (x: unknown): string => (typeof x === "string" ? x : "");
const val = (x: unknown): string => str(obj(x).value);

/** The name parts of GET /v3.0/<iD>/person. */
export function parsePerson(j: unknown): Pick<OrcidRecord, "given" | "family" | "credit" | "others"> {
  const name = obj(obj(j).name);
  const others = obj(obj(j)["other-names"])["other-name"];
  return {
    given: val(name["given-names"]),
    family: val(name["family-name"]),
    credit: val(name["credit-name"]),
    others: Array.isArray(others) ? others.map((o) => str(obj(o).content)).filter(Boolean) : [],
  };
}

/** The works of GET /v3.0/<iD>/works: one per group (ORCID groups the same work from several
 *  sources); every source's title, URL and ids are kept, so any of them can match. */
export function parseWorks(j: unknown, max = 2000): OrcidWork[] {
  const groups = obj(j).group;
  if (!Array.isArray(groups)) return [];
  const out: OrcidWork[] = [];
  for (const g of groups) {
    const sums = obj(g)["work-summary"];
    if (!Array.isArray(sums)) continue;
    for (const s of sums) {
      const w = obj(s);
      const src = obj(w.source);
      const extIds = obj(w["external-ids"])["external-id"];
      out.push({
        putCode: String(w["put-code"] ?? ""),
        title: val(obj(w.title).title),
        url: val(w.url),
        ids: Array.isArray(extIds)
          ? extIds.map((e) => ({ type: str(obj(e)["external-id-type"]), value: str(obj(e)["external-id-value"]), url: val(obj(e)["external-id-url"]) }))
          : [],
        journal: val(w["journal-title"]),
        source: val(src["source-name"]),
        // "assertion-origin-orcid": a service added it on the person's say-so.
        self: !str(obj(src["source-client-id"]).path) || !!str(obj(src["assertion-origin-orcid"]).path),
        client: str(obj(src["source-client-id"]).path),
      });
      if (out.length >= max) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// titles

/** A title reduced to lowercase words: TeX commands, math delimiters, accents and punctuation
 *  dropped ("$\mathsf{LatticeFold}+$: Faster" -> "latticefold faster"). */
export function normTitle(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\\[a-zA-Z]+/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const words = (s: string) => normTitle(s).split(" ").filter(Boolean);

/** Whether two titles name the same paper: the same words, or (for titles of 5+ words) one is the
 *  other with a subtitle dropped, or they differ in at most one word in ten (a published version's
 *  small edits, "a" vs "the"). */
export function sameTitle(a: string, b: string): boolean {
  const x = normTitle(a);
  const y = normTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const wa = words(a);
  const wb = words(b);
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (short.length >= 5 && long.slice(0, short.length).join(" ") === short.join(" ") && /[:.?]/.test(a.length <= b.length ? b : a)) return true;
  if (short.length < 6) return false;
  const sa = new Set(wa);
  const sb = new Set(wb);
  let common = 0;
  for (const w of sa) if (sb.has(w)) common++;
  const union = sa.size + sb.size - common;
  return common / union >= 0.9;
}

/** Up to `n` distinctive words of a title, for a full-text query (longest first). */
export function titleKeywords(s: string, n = 6): string[] {
  const stop = new Set(["the", "and", "for", "from", "with", "via", "using", "into", "over", "under", "towards", "toward", "its", "their", "are", "new"]);
  return [...new Set(words(s).filter((w) => w.length >= 3 && !stop.has(w)))].sort((p, q) => q.length - p.length).slice(0, n);
}

// ---------------------------------------------------------------------------------------------
// ePrint ids in a work

/** The ePrint paper a work points at ("2025/542"), from its URL or ids, or null. */
export function eprintIdOf(w: OrcidWork): string | null {
  const hay = [w.url, ...w.ids.flatMap((i) => [i.value, i.url])].join(" ");
  const m = /eprint\.iacr\.org\/(?:eprint\/)?(\d{4})\/(\d{1,6})(?!\d)/i.exec(hay);
  if (!m) return null;
  return `${m[1]}/${String(Number(m[2])).padStart(3, "0")}`; // as canonicalId (db.ts)
}

// ---------------------------------------------------------------------------------------------
// names

const nameTokens = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s-]+/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);

/** The names an ORCID record goes by, each as [given tokens, family tokens]. */
export function recordNames(r: Pick<OrcidRecord, "given" | "family" | "credit" | "others">): [string[], string[]][] {
  const out: [string[], string[]][] = [];
  if (r.family) out.push([nameTokens(r.given), nameTokens(r.family)]);
  for (const n of [r.credit, ...r.others]) {
    const t = nameTokens(n);
    if (t.length >= 2) out.push([t.slice(0, -1), t.slice(-1)]);
  }
  return out.filter(([, f]) => f.length);
}

/** Whether an author's name as ePrint lists it is this person's: every family-name token appears
 *  in it, and so does a given name or its initial (either order, so "Chen Binyi" matches too). */
export function nameMatches(author: string, given: string[], family: string[]): boolean {
  const a = nameTokens(author);
  if (!family.every((f) => a.includes(f))) return false;
  const rest = a.filter((t) => !family.includes(t));
  if (!given.length) return rest.length === 0;
  return given.some((g) => rest.some((t) => t === g || (t.length === 1 && t === g[0]) || (g.length === 1 && t[0] === g)));
}

/** The positions in `authors` that this record's names match. */
export function matchingPositions(authors: string[], r: Pick<OrcidRecord, "given" | "family" | "credit" | "others">): number[] {
  const names = recordNames(r);
  const out: number[] = [];
  authors.forEach((a, i) => {
    if (names.some(([g, f]) => nameMatches(a, g, f))) out.push(i);
  });
  return out;
}

/** The record's main name, for display and logs. */
export const recordName = (r: Pick<OrcidRecord, "given" | "family" | "credit">): string => r.credit || `${r.given} ${r.family}`.trim();

// ---------------------------------------------------------------------------------------------
// one work against one paper

export interface PaperLite {
  id: string;
  title: string;
  authors: string[];
}

export interface WorkMatch {
  paper: string;
  rule: "eprint-id" | "title";
  position: number | null; // null when the name matches several authors
  work: OrcidWork;
}

/** Why a work that names a paper still didn't link, for the person and the log. */
export type Miss = { paper: string; reason: "name"; work: OrcidWork };

/** Match a work to a candidate paper: by ePrint id or title, then the record's name must match an
 *  author of the paper. */
export function matchWork(r: OrcidRecord, w: OrcidWork, p: PaperLite): WorkMatch | Miss | null {
  const rule = eprintIdOf(w) === p.id ? "eprint-id" : sameTitle(w.title, p.title) ? "title" : null;
  if (!rule) return null;
  const pos = matchingPositions(p.authors, r);
  if (!pos.length) return { paper: p.id, reason: "name", work: w };
  return { paper: p.id, rule, position: pos.length === 1 ? pos[0] : null, work: w };
}

export const isMiss = (m: WorkMatch | Miss): m is Miss => "reason" in m;

/** What the log keeps about a work (and the rule that matched it). */
export function workEvidence(r: OrcidRecord, w: OrcidWork, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orcid: r.orcid,
    orcid_name: recordName(r),
    put_code: w.putCode,
    title: w.title,
    url: w.url || undefined,
    ids: w.ids.length ? w.ids.map((i) => `${i.type}:${i.value}`) : undefined,
    journal: w.journal || undefined,
    added_by: w.self ? "self" : w.source,
    vouched: vouched(w) || undefined,
    ...extra,
  };
}
