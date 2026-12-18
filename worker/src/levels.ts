// The severity levels of an Issue post, and nothing else: no imports, so any module can use them
// (comments.ts, commentinfo.ts, scans.ts, llms.txt) without pulling in the pages. The page that
// explains them, and what the levels are for, is in severity.ts.
export interface Level {
  key: string;
  label: string;
  /** The definition: on /severity, as the picker's and the chip's tooltip, and in llms.txt. */
  short: string;
  /** Shown on /severity after "For example:". */
  examples: string[];
}

/** Most severe first. */
export const SEVERITY = [
  {
    key: "critical",
    label: "Critical",
    short: "The main contribution does not stand, and no repair is known.",
    examples: [
      "an attack on the scheme as specified that the security theorem rules out;",
      "a counterexample to the main theorem;",
      "a central proof step that can’t be fixed without changing the construction or the assumptions.",
    ],
  },
  {
    key: "high",
    label: "High",
    short: "A main result fails as stated, and survives only weakened or significantly changed.",
    examples: [
      "a bound wrong enough that the parameters must be redone in a meaningful way;",
      "a proof that covers less than the claim;",
      "a theorem that holds only after the construction is changed.",
    ],
  },
  {
    key: "medium",
    label: "Medium",
    short: "A result fails as written but is easily repaired, or a side result fails.",
    examples: [
      "a missing hypothesis that holds in every intended use;",
      "a bound off by a constant factor that changes no conclusion and no parameter;",
      "a side theorem or application that doesn’t hold.",
    ],
  },
  {
    key: "low",
    label: "Low",
    short: "Every result holds, but a proof or the specification is wrong.",
    examples: [
      "a simulator that misses a corner case and can be patched;",
      "a false supporting lemma whose use can be avoided;",
      "an algorithm that is wrong as printed, when the intended version is clear.",
    ],
  },
] as const satisfies readonly Level[];

export type Severity = (typeof SEVERITY)[number]["key"];
export const SEVERITY_KEYS: readonly string[] = SEVERITY.map((l) => l.key);
export const severityLevel = (key: string | null | undefined): Level | undefined => SEVERITY.find((l) => l.key === key);

/** "critical", "high", "medium" or "low" (for messages and llms.txt). */
export const severityList = (): string => {
  const q = SEVERITY.map((l) => `"${l.key}"`);
  return `${q.slice(0, -1).join(", ")} or ${q[q.length - 1]}`;
};
