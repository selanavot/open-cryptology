// Severity of an Issue post (comments.ts) and /severity, the page that explains the levels.
//
// This is a first version (November 2026), to be revised with cryptographers. The levels and their
// text all live here: the composer's picker, the chip on a posted Issue, the API's error message and
// llms.txt take them from SEVERITY (levels.ts, which imports nothing, so loading it can't run into
// the pages' import cycle). Levels are stored by key in comments.severity with no CHECK in
// the database, so renaming or adding one is a code change; removing one means mapping old rows.
import type { Env } from "./db";
import { html, type Html } from "./html";
import { page } from "./layout";
import { pageTitle } from "./ui";
import { SEVERITY } from "./levels";

export * from "./levels";

/** /severity: what the levels mean. Linked from the composer's picker and from each Issue's chip. */
export function severityPage(env: Env): Response {
  return page(env, {
    title: "Severity of issues",
    description: `How ${env.SITE_NAME} rates the issues readers raise on papers: Critical, High, Medium and Low. Far from final; tell us what you think.`,
    canonical: "https://opencryptology.org/severity",
    cache: "public, max-age=300", // short while the levels are still changing
    width: "narrow",
    body: severityBody(),
  });
}

export function severityBody(): Html {
  return html`${pageTitle("Severity of issues")}
  <p class="severity-draft">A first draft, far from final. <a href="/contact">Tell us</a> what you think.</p>

  <p>An Issue’s severity is determined by how it affects the paper’s contribution. In particular, it
  rates the paper as written, rather than exploitability and downstream impact.</p>

  ${SEVERITY.map(
    (l) => html`<div class="severity-level" id="${l.key}">
    <h4><span class="cm-flair cm-flair-issue cm-sev-${l.key}">${l.label}</span></h4>
    <p>${l.short} For example:</p>
    <ul>${l.examples.map((e) => html`<li>${e}</li>`)}</ul>
  </div>`,
  )}`;
}
