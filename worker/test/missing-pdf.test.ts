// A paper with no PDF here, or not listed yet: every 404 says how to send the PDF.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker } from "./harness";

const Y = new Date().getUTCFullYear();
const NO_PDF = "2026/3291"; // listed, no PDF yet
const LISTED = `${Y}/100`; // the newest paper we list this year
const UNLISTED = `${Y}/107`; // a new paper, not harvested yet
const api = (id: string) => `${ORIGIN}/api/upload/${id}`;

test("a paper without a PDF: the .pdf 404 asks for an upload in the form the client reads", async () => {
  const t = await testWorker();
  t.paper(NO_PDF, ["Ada"]);

  const plain = await t.get(`/${NO_PDF}.pdf`, undefined, { accept: "*/*" });
  assert.equal(plain.status, 404);
  assert.match(plain.headers.get("content-type") ?? "", /^text\/plain/);
  const body = await plain.text();
  assert.match(body, /If you have the PDF, please upload it/);
  assert.ok(body.includes(`POST it to ${api(NO_PDF)}`), body);

  const j = await t.get(`/${NO_PDF}.pdf`, undefined, { accept: "application/json" });
  assert.equal(j.status, 404);
  const data = (await j.json()) as { error: string; api_upload_url: string; message: string };
  assert.equal(data.error, "no_pdf_yet");
  assert.equal(data.api_upload_url, api(NO_PDF));

  const page = await t.get(`/${NO_PDF}.pdf`, undefined, { accept: "text/html,*/*" });
  assert.equal(page.status, 404);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  assert.ok((await page.text()).includes(`Agents: POST the PDF to ${api(NO_PDF)}`));
});

test("a paper without a PDF: its text and JSON say the same", async () => {
  const t = await testWorker();
  t.paper(NO_PDF, ["Ada"]);

  const md = await t.get(`/${NO_PDF}.md`);
  assert.equal(md.status, 404);
  assert.ok((await md.text()).includes(`POST it to ${api(NO_PDF)}`));

  const textPage = await t.get(`/${NO_PDF}/text`);
  assert.equal(textPage.status, 404);
  assert.ok((await textPage.text()).includes(`Agents: POST the PDF to ${api(NO_PDF)}`));

  const paper = (await (await t.get(`/api/papers/${NO_PDF}`)).json()) as { pdf: null; api_upload_url: string; missing_pdf: string };
  assert.equal(paper.pdf, null);
  assert.ok(paper.missing_pdf.includes(`POST it to ${api(NO_PDF)}`), paper.missing_pdf);
});

test("a new paper not listed yet: scripts get plain text, and are asked to upload it now", async () => {
  const t = await testWorker();
  t.paper(LISTED, ["Ada"]);
  const soon = /isn't in the mirror yet\. New ePrint papers show up here within a few hours\./;

  const pdf = await t.get(`/${UNLISTED}.pdf`, undefined, { accept: "*/*" });
  assert.equal(pdf.status, 404);
  assert.match(pdf.headers.get("content-type") ?? "", /^text\/plain/);
  const body = await pdf.text();
  assert.match(body, soon);
  assert.ok(body.includes(`please upload it now, and it goes live once the paper is listed: POST it to ${api(UNLISTED)}`), body);

  const browser = await t.get(`/${UNLISTED}.pdf`, undefined, { accept: "text/html" });
  assert.match(browser.headers.get("content-type") ?? "", /^text\/html/);
  assert.ok((await browser.text()).includes(`Agents: POST the PDF to ${api(UNLISTED)}`));

  for (const path of [`/${UNLISTED}.md`, `/api/papers/${UNLISTED}`]) {
    const res = await t.get(path);
    assert.equal(res.status, 404, path);
    assert.match(await res.text(), soon, path);
  }
  for (const path of [`/${UNLISTED}`, `/${UNLISTED}/text`]) {
    const res = await t.get(path);
    assert.equal(res.status, 404, path);
    assert.ok((await res.text()).includes(`Agents: POST the PDF to ${api(UNLISTED)}`), path);
  }
});

test("a number that can't be a new paper: no upload ask", async () => {
  const t = await testWorker();
  t.paper(LISTED, ["Ada"]);
  for (const id of [`${Y}/9999`, "2019/500"]) {
    const pdf = await t.get(`/${id}.pdf`, undefined, { accept: "*/*" });
    assert.equal(pdf.status, 404, id);
    const body = await pdf.text();
    assert.ok(body.includes(`ePrint ${id} isn't in the mirror.`), body);
    assert.ok(!body.includes("/api/upload/"), body);
    for (const path of [`/${id}`, `/${id}/text`]) assert.ok(!(await t.text(path)).includes("Agents:"), path);
    const j = (await (await t.get(`/api/papers/${id}`)).json()) as { api_upload_url?: string };
    assert.equal(j.api_upload_url, undefined, id);
  }
});

test("guessed paths redirect, keeping the fragment", async () => {
  const t = await testWorker();
  const to = async (path: string) => (await t.get(path)).headers.get("location");
  assert.equal(await to("/paper/2025/415"), "/2025/415");
  assert.equal(await to("/eprint/2026/3085/pdf"), "/2026/3085.pdf");
  assert.equal(await to("/2026/3085.txt?page=2"), "/2026/3085.md?page=2");
  assert.equal(await to("/2025/415/upload"), "/2025/415#upload");
  assert.equal(await to("/archive/versions/2025/415"), "/2025/415/versions");
  assert.equal(await to("/2025/415/versions"), "/2025/415#versions");
  assert.equal(await to("/2025/2003/versions/20260428T172000Z.pdf)."), "/2025/2003/versions/20260428T172000Z.pdf");
  assert.equal(await to("/2026/3145.pdf%7D%7BThe"), "/2026/3145.pdf");
  assert.equal(await to("/2025/415),?page=2"), "/2025/415?page=2");
  assert.equal(await to("/2017/190%5C"), "/2017/190");
  assert.equal(await to("/2026/625/text%5C"), "/2026/625/text");
});

test("a version we don't hold (an old link) opens the paper's versions", async () => {
  const t = await testWorker();
  t.paper("2017/345", ["Ada"]);
  const r = await t.get("/2017/345/versions/20250429T105051Z.pdf");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/2017/345#versions");
});
