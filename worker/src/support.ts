import type { Env } from "./db";
import { html } from "./html";
import { page } from "./layout";
import { pageTitle } from "./ui";

/** /support: what hosting costs and where to chip in. Donations never unlock anything. */
export function supportPage(env: Env): Response {
  return page(env, {
    title: "Support hosting",
    description: `Help cover ${env.SITE_NAME}'s hosting costs.`,
    canonical: "https://opencryptology.org/support",
    cache: "public, max-age=3600",
    width: "narrow",
    body: html`${pageTitle("Support hosting")}
<p>${env.SITE_NAME} costs about $7 a month to run. If it's useful to you, you can help cover that
on GitHub Sponsors.</p>
<p><a class="btn btn-outline-dark" href="${env.SPONSOR_URL}">Sponsor on GitHub</a></p>`,
  });
}
