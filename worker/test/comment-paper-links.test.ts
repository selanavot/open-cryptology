// ePrint ids in a comment ("2024/123") link to the paper; ids in URLs, dates, numbers and $TeX$
// stay text. Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { testWorker } from "./harness";

const ID = "2025/777";
const idFrom = (r: Response) => Number(/comment-(\d+)/.exec(r.headers.get("location") ?? "")![1]);
function body(page: string, id: number): string {
  return new RegExp(`id="comment-${id}"[\\s\\S]*?<div class="cm-body tex">([\\s\\S]*?)</div>\\s*<div class="cm-actions">`).exec(page)![1];
}

test("ePrint ids link to the paper; others stay text", async () => {
  const t = await testWorker();
  t.paper(ID, ["Ada"]);
  const ada = await t.person({ name: "Ada Lovelace" });
  const text = [
    "Section 4 of 2026/031 (Ada) improves this paper; see also 1996/002, 2024/1623.",
    "Later: 2026/12345 agrees.",
    "Not ids: https://example.org/2024/123 x2024/123 2024/123/4 1995/123 2048/4096 2024/12 12024/123 $2024/123$ 2024/123x.",
  ].join("\n");
  const id = idFrom(await t.form(`/${ID}/comments`, { title: "Links", body: text }, ada));
  const b = body(await t.text(`/${ID}`), id);
  const linked = [...b.matchAll(/<a href="\/([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(linked, [
    ["2026/031", "2026/031"],
    ["1996/002", "1996/002"],
    ["2024/1623", "2024/1623"],
    ["2026/12345", "2026/12345"],
  ]);
  assert.match(b, /\$2024\/123\$/);
  const j = (await (await t.get(`/api/comments/${id}`)).json()) as { body: string };
  assert.equal(j.body, text);
});
