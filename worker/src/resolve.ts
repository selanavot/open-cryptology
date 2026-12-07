// Resolving a free-text citation to ePrint papers (/api/resolve, handled in pages.ts).
//
// One FTS5 query (any distinctive word of the citation, over titles and authors) finds up to 200
// candidates; each is then scored here on how much of its title and author list the citation
// contains, its year, and how much of the citation it explains. Pure string code with no imports,
// so pipeline/resolve_bench.mjs runs this file directly under Node's type stripping: keep to
// erasable TypeScript. Calibrated with that benchmark (real reference lists, hand labels, and
// citations of papers that are not on ePrint); rerun it after changing anything here.

/** A candidate's score at or above this, with a clear lead over the next one, is a match. */
export const THRESHOLD = 0.65;
/** How far the best candidate must lead the second to be a match rather than "uncertain". */
export const MARGIN = 0.05;
/** How many candidates the database query returns; the best SHORTLIST of them by exact words get
 *  the full (typo-tolerant) scoring. */
export const POOL = 200;
export const SHORTLIST = 40;
/** Longest citation read; the rest is ignored. */
export const MAX_REF = 2000;

export interface Candidate {
  id: string;
  year: number;
  title: string;
  authors: string[];
}

export interface Scored extends Candidate {
  score: number;
  /** 0-1: how much of the candidate's title the citation contains (words, and words in order). */
  title_score: number;
  /** 0-1: how many of the candidate's authors the citation names. */
  author_score: number;
  /** 0-1: whether the citation's year fits the ePrint year (venue years trail the ePrint year). */
  year_score: number;
}

export type Status = "match" | "uncertain" | "no_match";

export interface Resolution {
  status: Status;
  match: string | null;
  note: string;
  candidates: Scored[];
}

/** What the scoring needs from a citation. */
export interface Ref {
  /** Folded word tokens, in order. */
  tokens: string[];
  tokenSet: Set<string>;
  /** In-order pairs of tokens, "a b". */
  pairs: Set<string>;
  /** All letters and digits run together: finds "InformationTheoretic" and "H ABÖCK" too. */
  joined: string;
  years: number[];
  /** Distinctive words: what the candidate query searches for. */
  words: string[];
  etAl: boolean;
  /** An ePrint id written in the citation ("Cryptology ePrint Archive, Report 2010/560"), or null. */
  eprintId: string | null;
  /** Answers of hasWord / hasPair: the 200 candidates' titles share most of their words. */
  memo: Map<string, boolean>;
}

// ---------------------------------------------------------------------------------------------
// text

const LETTERS: Record<string, string> = { æ: "ae", ø: "o", œ: "oe", ß: "ss", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };

/** Lowercase ASCII-ish: accents dropped, ligatures and math letters unfolded (𝔽 -> f, ﬁ -> fi). */
export function fold(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[æøœßłđðþı]/g, (c) => LETTERS[c] ?? c);
}

/** Word tokens of a title or citation: TeX commands dropped, letters and digits only. */
export function tokens(s: string): string[] {
  return fold(s.replace(/\\[a-zA-Z]+/g, " ")).match(/[a-z0-9]+/g) ?? [];
}

const STOP = new Set(
  `a an the and or of for in on to with from by via at as is are be its their into over under towards toward using use based
  new how what when why we our you your this that these those not no it vs versus than then also more less all any some
  one two three part i ii iii iv et al`.split(/\s+/),
);

/** Words that say where or how a paper appeared, not which paper it is. */
const VENUE = new Set(
  `proceedings proc conference conf international workshop symposium annual journal trans transactions lncs lecture notes
  computer science springer verlag heidelberg berlin cham ieee acm press crypto eurocrypt asiacrypt tcc pkc ches fse ccs sp
  usenix security ndss stoc focs soda icalp esorics acns sac ctrsa rsa cryptology eprint archive arch report paper technical
  tech arxiv org http https www doi pp pages page vol volume no editors eds ed advances cryptography cryptographic theory
  applications information cryptol iacr url available online accessed cited january february march april may june july
  august september october november december jan feb mar apr jun jul aug sep sept oct nov dec usa uk`.split(/\s+/),
);

const EPRINT_ID =
  /(?:(?:eprint\.iacr\.org|ia\.cr|opencryptology\.org)\/(?:eprint\/)?|(?:e-?print|report|paper)\D{0,40}?)((?:19|20)\d\d)\s*\/\s*(\d{1,5})(?!\d)/i;

const pad = (y: string, n: string) => `${y}/${String(Number(n)).padStart(3, "0")}`;

/** Read a citation. */
export function parseRef(input: string): Ref {
  const text = input.slice(0, MAX_REF).replace(/^\s*(?:\[[^\]]{1,30}\]|\d{1,3}\.)\s*/, ""); // drop "[LMSV11]" / "12."
  const m = EPRINT_ID.exec(text) ?? /^\s*((?:19|20)\d\d)\s*\/\s*(\d{1,5})\s*$/.exec(text);
  const toks = tokens(text);
  const pairs = new Set<string>();
  for (let i = 0; i + 1 < toks.length; i++) pairs.add(`${toks[i]} ${toks[i + 1]}`);
  // Years, but not arXiv ids ("1908.11358") or page ranges ("pages 1990-2001"; "2011-09" is a year).
  const years = [...text.matchAll(/(?<![\d/.]|\d{3}\s?[-–]\s?)((?:19[89]|20[0-4])\d)(?![\d/]|\.\d|\s?[-–]\s?\d{3})/g)].map((y) => Number(y[1]));
  const words = [...new Set(toks)].filter((w) => w.length >= 3 && !STOP.has(w) && !VENUE.has(w) && !/^\d+$/.test(w)).slice(0, 40);
  return {
    tokens: toks,
    tokenSet: new Set(toks),
    pairs,
    joined: toks.join(""),
    years,
    words,
    etAl: /\bet\.?\s*al\b/i.test(text),
    eprintId: m ? pad(m[1], m[2]) : null,
    memo: new Map(),
  };
}

/** The FTS5 query for candidates (title and author columns), or null if the citation has no usable words. */
export function ftsQuery(r: Ref): string | null {
  if (!r.words.length) return null;
  return `{title authors} : (${r.words.map((w) => `"${w}"`).join(" OR ")})`;
}

// ---------------------------------------------------------------------------------------------
// scoring

/** Levenshtein distance, stopping early once it exceeds `max`. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
}

/** One token of the citation is this word, or the word with one typo (words of 6+ letters). */
const near = (t: string, w: string): boolean => t === w || (w.length >= 6 && t.length >= 5 && within(w, t, 1));

/** Whether the citation contains this word: as a word, run into its neighbours ("InformationTheoretic",
 *  "H ABÖCK"), or with one typo. */
function hasWord(r: Ref, w: string): boolean {
  if (r.tokenSet.has(w)) return true;
  const key = `w ${w}`;
  let v = r.memo.get(key);
  if (v === undefined) {
    v = (w.length >= 5 && r.joined.includes(w)) || (w.length >= 6 && [...r.tokenSet].some((t) => near(t, w)));
    r.memo.set(key, v);
  }
  return v;
}

/** Whether the citation has these two words next to each other (allowing one typo in each). */
function hasPair(r: Ref, a: string, b: string): boolean {
  if (r.pairs.has(`${a} ${b}`)) return true;
  const key = `p ${a} ${b}`;
  let v = r.memo.get(key);
  if (v === undefined) {
    v = r.joined.includes(a + b);
    if (!v && (a.length >= 6 || b.length >= 6))
      for (let i = 0; i + 1 < r.tokens.length && !v; i++) v = near(r.tokens[i], a) && near(r.tokens[i + 1], b);
    r.memo.set(key, v);
  }
  return v;
}

/** How much of one title the citation contains: half its words, half its in-order word pairs (so a
 *  short title whose words are scattered through a longer cited title scores low). */
function titleMatch(r: Ref, title: string): number {
  const all = tokens(title);
  const content = all.filter((w) => !STOP.has(w));
  if (!content.length) return 0;
  const uni = content.filter((w) => hasWord(r, w)).length / content.length;
  if (all.length < 2) return uni * 0.8;
  let pairs = 0;
  for (let i = 0; i + 1 < all.length; i++) if (hasPair(r, all[i], all[i + 1])) pairs++;
  const bi = pairs / (all.length - 1);
  let t = (content.length <= 2 ? 0.8 : 1) * (0.5 * uni + 0.5 * bi);
  // The citation gives a long stretch of the title word for word (a title cited without its
  // ending, "Chain Reductions for Multi-Signatures" for "... and the HBMS Scheme").
  const run = longestRun(r, all);
  if (run >= 4 && run >= all.length / 2) t = Math.max(t, 0.5 + 0.5 * (run / all.length));
  return t;
}

/** The longest stretch of consecutive title words that the citation has consecutively. */
function longestRun(r: Ref, words: string[]): number {
  let best = 0;
  let cur = 1;
  for (let i = 0; i + 1 < words.length; i++) {
    cur = r.pairs.has(`${words[i]} ${words[i + 1]}`) ? cur + 1 : 1;
    best = Math.max(best, cur);
  }
  return best;
}

/** Title score: the whole title, or its main part before a colon or dash (citations often drop the
 *  subtitle), whichever the citation matches better. */
export function titleScore(r: Ref, title: string): number {
  let best = titleMatch(r, title);
  const cut = title.search(/:\s|\s[-–—]\s/);
  if (cut > 0) {
    const main = title.slice(0, cut);
    if (tokens(main).filter((w) => !STOP.has(w)).length >= 2) best = Math.max(best, titleMatch(r, main));
  }
  return best;
}

/** The token that identifies an author in a citation: the last word of the name as ePrint lists it
 *  ("Müller-Quade" -> "quade", "Gilles Van Assche" -> "assche"). */
function familyTokens(name: string): string[] {
  const t = tokens(name).filter((x) => x.length > 1);
  return t.length ? [t[t.length - 1]] : [];
}

function namesAuthor(r: Ref, name: string): boolean {
  const fam = familyTokens(name);
  if (!fam.length) return false;
  const f = fam[0];
  return hasWord(r, f); // also "H ABÖCK", "MüllerQuade", "Giacomell"
}

export function authorScore(r: Ref, authors: string[]): number {
  if (!authors.length) return 0;
  const hits = authors.map((a) => namesAuthor(r, a));
  const share = hits.filter(Boolean).length / authors.length;
  if (!hits[0]) return share;
  // A citation may name only the first authors ("et al.", or a shorter published author list).
  return Math.max(share, r.etAl ? 0.8 : 0.5 + 0.5 * share);
}

/** Year score. Citations name the venue's year, which is usually the ePrint year or one later; a
 *  journal version can be years later; citing a paper years before ePrint has it is rare. */
export function yearScore(r: Ref, year: number): number {
  if (!r.years.length) return 0.5;
  let best = 0;
  for (const y of r.years) {
    const d = y - year;
    const s = d >= -1 && d <= 1 ? 1 : d >= 2 && d <= 3 ? 0.7 : d >= 4 ? 0.4 : 0.1;
    best = Math.max(best, s);
  }
  return best;
}

const round = (x: number) => Math.round(x * 1000) / 1000;

/** Where the cited title starts: the first word of the citation that belongs to the candidate's
 *  title (authors come before it in every citation style), or -1. */
function titleStart(r: Ref, title: string): number {
  const words = new Set(tokens(title).filter((w) => !STOP.has(w) && w.length >= 3));
  return r.tokens.findIndex((t) => words.has(t));
}

/** Family names of the candidates' authors that the citation names before the title: the cited
 *  author list, as far as the candidates' authors tell. */
function citedNames(r: Ref, title: string, families: Set<string>): Set<string> {
  const start = titleStart(r, title);
  const out = new Set<string>();
  if (start <= 0) return out;
  for (const t of r.tokens.slice(0, start)) if (t.length >= 3 && families.has(t) && !STOP.has(t) && !VENUE.has(t)) out.add(t);
  return out;
}

/** Score one candidate. `cited`: the authors the citation names before this candidate's title
 *  (citedNames); `siblingNames`: how many of them the best-covering candidate with a similar title
 *  has; `t`: its title score, if already computed. */
export function scoreCandidate(r: Ref, c: Candidate, cited: Set<string> = new Set(), siblingNames = 0, t = c.title ? titleScore(r, c.title) : 0): Scored {
  let a = authorScore(r, c.authors);
  if (cited.size >= 2 && siblingNames > 0) {
    // A sibling paper by part of the same group: "Ananth, Jain, Sahai" is not Ananth-Jain when an
    // Ananth-Jain-Sahai paper exists too.
    const own = ownNames(c);
    const shared = [...cited].filter((x) => own.has(x)).length;
    if (shared < siblingNames) a *= (shared / cited.size) ** 2;
  }
  const y = yearScore(r, c.year);
  // How much of the citation's distinctive words this candidate explains: lets a bare author list
  // or a bare title stand on its own, and favours the candidate that leaves less unexplained.
  const own = new Set([...tokens(c.title), ...c.authors.flatMap(familyTokens)]);
  const cov = r.words.length ? r.words.filter((w) => own.has(w)).length / r.words.length : 0;
  let s = 0.4 * t + 0.3 * a + 0.1 * y + 0.2 * cov;
  if (a === 0 || t === 0) s *= 0.75; // nothing shared on one side: rarely the same paper, unless the query is only the other side
  // (the year still separates a bare author list's papers: "Gennaro, Goldfeder 2018")
  if (cov >= 0.9) s = Math.max(s, 0.5 + 0.35 * cov * Math.max(t, a) + 0.05 * y);
  if (c.id === r.eprintId) s = 1;
  return { ...c, score: round(s), title_score: round(t), author_score: round(a), year_score: y };
}

/** Every word of the candidate's author names: ePrint lists some names family-first ("Chen Binyi"). */
const ownNames = (c: Candidate) => new Set(c.authors.flatMap((n) => tokens(n)));

/** A match needs this much of the title (or an ePrint id in the citation); with less, the best
 *  candidate is only "uncertain": the same authors often have several papers in a year. */
export const MIN_TITLE = 0.6;

/** The candidates worth full scoring: the best by exact title words and family names (cheap), plus
 *  the paper whose id the citation gives. */
function shortlist(r: Ref, all: Candidate[]): Candidate[] {
  if (all.length <= SHORTLIST) return all;
  const quick = (c: Candidate) => {
    const words = tokens(c.title).filter((w) => !STOP.has(w));
    const t = words.length ? words.filter((w) => r.tokenSet.has(w)).length / words.length : 0;
    const fam = c.authors.flatMap(familyTokens);
    const a = fam.length ? fam.filter((f) => r.tokenSet.has(f)).length / fam.length : 0;
    return 0.6 * t + 0.4 * a;
  };
  const ranked = all.map((c) => ({ c, q: quick(c) })).sort((x, y) => y.q - x.q);
  const out = ranked.slice(0, SHORTLIST).map((x) => x.c);
  const given = all.find((c) => c.id === r.eprintId);
  if (given && !out.includes(given)) out.push(given);
  return out;
}

/** A narrow lead still counts when the first candidate's title is exact and the second's is not
 *  (a later paper by the same authors with a near-identical title). */
const exactOverNear = (first: Scored, second: Scored | undefined, lead: number): boolean =>
  !!second && lead >= MARGIN / 2 && first.title_score >= 0.95 && second.title_score <= first.title_score - 0.05;

/** Score the candidates and decide. */
export function decide(r: Ref, candidates: Candidate[], limit = 3): Resolution {
  const seen = new Set<string>();
  const all = candidates.filter((c) => !seen.has(c.id) && seen.add(c.id));
  const families = new Set(all.flatMap((c) => c.authors.flatMap(familyTokens)));
  const pool = shortlist(r, all);
  // The authors the citation names, as each candidate's title placement tells (see citedNames),
  // and how many of them the best-covering candidate with a similar title carries.
  const cited = pool.map((c) => citedNames(r, c.title, families));
  const titles = pool.map((c) => (c.title ? titleScore(r, c.title) : 0));
  let siblingNames = 0;
  pool.forEach((c, i) => {
    if (titles[i] < 0.3 || cited[i].size < 2) return;
    const own = ownNames(c);
    siblingNames = Math.max(siblingNames, [...cited[i]].filter((x) => own.has(x)).length);
  });
  const scored = pool
    .map((c, i) => scoreCandidate(r, c, cited[i], siblingNames, titles[i]))
    .sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1));
  const [first, second] = scored;
  const top = first?.score ?? 0;
  const lead = top - (second?.score ?? 0);
  // Cited years before ePrint has it: only a near-exact title and author list will do.
  const early = first ? first.year_score <= 0.1 && !(first.title_score >= 0.9 && first.author_score >= 0.75) : false;
  let status: Status = "no_match";
  let note = "No ePrint paper matches these authors, title and year: the paper is probably not on ePrint.";
  if (first && first.id === r.eprintId) {
    status = "match";
    note = "The citation gives this ePrint id.";
  } else if (top >= THRESHOLD && first.title_score >= MIN_TITLE && !early && (lead >= MARGIN || exactOverNear(first, second, lead))) {
    status = "match";
    note = "Authors, title and year match.";
  } else if (top >= THRESHOLD && lead < MARGIN) {
    status = "uncertain";
    note = "Several ePrint papers fit about equally well; compare the candidates' titles and years.";
  } else if (first && first.author_score >= 0.75 && first.year_score >= 0.7 && top >= 0.5 && lead >= MARGIN) {
    status = "uncertain";
    note = first.title_score < 0.2
      ? "The authors and year fit the first candidate, but the citation gives no title words it shares: check the title."
      : "The authors and year fit the first candidate but the title differs: it may be the ePrint version under another title.";
  } else if (top >= THRESHOLD) {
    status = "uncertain";
    note = "The first candidate fits partly; check its title, authors and year.";
  }
  return { status, match: status === "match" ? first.id : null, note, candidates: scored.slice(0, limit) };
}
