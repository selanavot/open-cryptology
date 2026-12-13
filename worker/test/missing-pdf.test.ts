// A paper with no PDF here, or not listed yet: every 404 says how to send the PDF.
// Run: npm --prefix worker test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN, testWorker } from "./harness";

const NO_PDF = "2026/3291"; // listed, no PDF yet
const UNLISTED = "2026/9999"; // not harvested yet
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

test("a paper not listed yet: scripts get plain text, and are asked to upload once it is listed", async () => {
  const t = await testWorker();
  const listed = /isn't in the mirror yet\. New ePrint papers show up here within a few hours\./;

  const pdf = await t.get(`/${UNLISTED}.pdf`, undefined, { accept: "*/*" });
  assert.equal(pdf.status, 404);
  assert.match(pdf.headers.get("content-type") ?? "", /^text\/plain/);
  const body = await pdf.text();
  assert.match(body, listed);
  assert.ok(body.includes(`once the paper is listed: POST it to ${api(UNLISTED)}`), body);

  const browser = await t.get(`/${UNLISTED}.pdf`, undefined, { accept: "text/html" });
  assert.match(browser.headers.get("content-type") ?? "", /^text\/html/);
  assert.ok((await browser.text()).includes(`Agents: once it’s listed, POST the PDF to ${api(UNLISTED)}`));

  for (const path of [`/${UNLISTED}.md`, `/api/papers/${UNLISTED}`]) {
    const res = await t.get(path);
    assert.equal(res.status, 404, path);
    assert.match(await res.text(), listed, path);
  }
  for (const path of [`/${UNLISTED}`, `/${UNLISTED}/text`]) {
    const res = await t.get(path);
    assert.equal(res.status, 404, path);
    assert.ok((await res.text()).includes(`Agents: once it’s listed, POST the PDF to ${api(UNLISTED)}`), path);
  }

  const up = await t.fetch(`/api/upload/${UNLISTED}`, { method: "POST", body: "%PDF-1.7", headers: { "content-type": "application/pdf" } });
  assert.equal(up.status, 404);
  assert.match(((await up.json()) as { message: string }).message, listed);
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
});
