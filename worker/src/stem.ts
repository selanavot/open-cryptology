// The Porter stemmer, as SQLite's FTS5 "porter" tokenizer applies it (Martin Porter's reference
// version: "bli" -> "ble", "logi" -> "log"), so the Worker can tell which query words the index
// holds under a very common stem (common.ts). Words under 3 or over 64 characters, or with
// anything but a-z, stay as they are, as in FTS5. Checked against SQLite's own stems of the corpus
// vocabulary by scripts/common-stems.py.

const isCons = (w: string, i: number): boolean => {
  const c = w[i];
  if (c === "a" || c === "e" || c === "i" || c === "o" || c === "u") return false;
  if (c === "y") return i === 0 ? true : !isCons(w, i - 1);
  return true;
};

/** m: the number of VC sequences in w[0, end). */
function measure(w: string, end: number): number {
  let m = 0;
  let i = 0;
  while (i < end && isCons(w, i)) i++;
  while (i < end) {
    while (i < end && !isCons(w, i)) i++;
    if (i >= end) break;
    m++;
    while (i < end && isCons(w, i)) i++;
  }
  return m;
}

const hasVowel = (w: string, end: number): boolean => {
  for (let i = 0; i < end; i++) if (!isCons(w, i)) return true;
  return false;
};

const doubleCons = (w: string, end: number): boolean =>
  end >= 2 && w[end - 1] === w[end - 2] && isCons(w, end - 1);

/** *o: the stem w[0, end) ends consonant-vowel-consonant, the last not w, x or y. */
const cvc = (w: string, end: number): boolean => {
  if (end < 3 || !isCons(w, end - 1) || isCons(w, end - 2) || !isCons(w, end - 3)) return false;
  const c = w[end - 1];
  return c !== "w" && c !== "x" && c !== "y";
};

/** Replace suffix `s` by `r` when the stem before it has measure > m. Returns null when `s` doesn't end w. */
function swap(w: string, s: string, r: string, m: number): string | null {
  if (!w.endsWith(s)) return null;
  const end = w.length - s.length;
  return measure(w, end) > m ? w.slice(0, end) + r : w;
}

function rules(w: string, list: Array<[string, string]>, m: number): string {
  for (const [s, r] of list) {
    const out = swap(w, s, r, m);
    if (out !== null) return out;
  }
  return w;
}

const STEP2: Array<[string, string]> = [
  ["ational", "ate"], ["tional", "tion"], ["enci", "ence"], ["anci", "ance"], ["izer", "ize"],
  ["bli", "ble"], ["alli", "al"], ["entli", "ent"], ["eli", "e"], ["ousli", "ous"],
  ["ization", "ize"], ["ation", "ate"], ["ator", "ate"], ["alism", "al"], ["iveness", "ive"],
  ["fulness", "ful"], ["ousness", "ous"], ["aliti", "al"], ["iviti", "ive"], ["biliti", "ble"],
  ["logi", "log"],
];
const STEP3: Array<[string, string]> = [
  ["icate", "ic"], ["ative", ""], ["alize", "al"], ["iciti", "ic"], ["ical", "ic"], ["ful", ""], ["ness", ""],
];
const STEP4 = [
  "al", "ance", "ence", "er", "ic", "able", "ible", "ant", "ement", "ment", "ent", "ion", "ou",
  "ism", "ate", "iti", "ous", "ive", "ize",
];

export function porter(word: string): string {
  let w = word;
  if (w.length < 3 || w.length > 64 || !/^[a-z]+$/.test(w)) return w;

  // Step 1a
  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ies")) w = w.slice(0, -2);
  else if (!w.endsWith("ss") && w.endsWith("s")) w = w.slice(0, -1);

  // Step 1b
  let more = false;
  if (w.endsWith("eed")) {
    if (measure(w, w.length - 3) > 0) w = w.slice(0, -1);
  } else if (w.endsWith("ed") && hasVowel(w, w.length - 2)) {
    w = w.slice(0, -2);
    more = true;
  } else if (w.endsWith("ing") && hasVowel(w, w.length - 3)) {
    w = w.slice(0, -3);
    more = true;
  }
  if (more) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w += "e";
    else if (doubleCons(w, w.length) && !/[lsz]$/.test(w)) w = w.slice(0, -1);
    else if (measure(w, w.length) === 1 && cvc(w, w.length)) w += "e";
  }

  // Step 1c
  if (w.endsWith("y") && hasVowel(w, w.length - 1)) w = w.slice(0, -1) + "i";

  // Steps 2 and 3
  w = rules(w, STEP2, 0);
  w = rules(w, STEP3, 0);

  // Step 4: the longest matching suffix only
  let suffix = "";
  for (const s of STEP4) if (w.endsWith(s) && s.length > suffix.length) suffix = s;
  if (suffix) {
    const end = w.length - suffix.length;
    if (measure(w, end) > 1 && (suffix !== "ion" || /[st]$/.test(w.slice(0, end)))) w = w.slice(0, end);
  }

  // Step 5a
  if (w.endsWith("e")) {
    const end = w.length - 1;
    const m = measure(w, end);
    if (m > 1 || (m === 1 && !cvc(w, end))) w = w.slice(0, end);
  }
  // Step 5b
  if (w.endsWith("ll") && measure(w, w.length) > 1) w = w.slice(0, -1);
  return w;
}
