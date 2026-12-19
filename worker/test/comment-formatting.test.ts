// **bold**, *italics* and `code` in a comment show formatted; TeX and stray asterisks stay as written,
// and the body's text stays what was typed. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

const ID = "2025/778";
/** An HTML fragment's text, entities still escaped. */
const textOf = (h: string) => h.split(/<[^>]*>/).join("");

test("bold, italics and code are formatted, keeping the text as written", async () => {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const ada = await t.person({ name: "Ada Lovelace" });
  const text = [
    "A *vindicating release* and a **binding `F_Com`** step, see 2026/031 and `2026/032`.",
    "*Let $G^*$ be* fixed, at https://example.org/a*b*c.",
    "Plain: Z_q* and G* are groups, {0,1}* too, a * b * c, x**2 + y**3, $x^* + *y*$, \\(a * b *\\), `*not italic*`.",
  ].join("\n");
  const r = await t.form(`/${ID}/comments`, { title: "Formatting", body: text }, ada);
  const id = Number(/comment-(\d+)/.exec(r.headers.get("location")!)![1]);
  const page = await t.text(`/${ID}`);
  const b = new RegExp(`id="comment-${id}"[\\s\\S]*?<div class="cm-body tex">([\\s\\S]*?)</div>\\s*<div class="cm-actions">`).exec(page)![1];
  const shown = (tag: string) => [...b.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => textOf(m[1].split(/<span class="cm-mk">.*?<\/span>/).join("")));
  assert.deepEqual(shown("em"), ["vindicating release", "Let $G^*$ be"]);
  assert.deepEqual(shown("strong"), ["binding F_Com"]);
  assert.deepEqual(shown("code"), ["F_Com", "2026/032", "*not italic*"]);
  assert.match(b, /<a href="\/2026\/032">2026\/032<\/a>/);
  assert.match(b, /href="https:\/\/example\.org\/a\*b\*c"/);
  const textContent = textOf(b).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  assert.equal(textContent, text);
});
