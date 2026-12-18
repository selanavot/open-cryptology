-- Paper text database (binding TEXT, D1 database "open-cryptology-text-2"): the text of each paper's
-- default PDF, one row per PDF page, for full-text search and the .txt/.md text of a paper.
-- Kept apart from db/schema.sql's database because a D1 database runs one query at a time: a slow
-- full-text query must never hold up the site. Written by pipeline/extract_text.py (the scheduled
-- job) and, as soon as a PDF changes, by the open-cryptology-text Worker running the same code.
-- Apply by hand (wrangler d1 execute TEXT --remote --file ../db/text-schema.sql); every statement is
-- idempotent. scripts/deploy.sh doesn't watch this file.

-- One row per paper (or original manuscript: its latest version) whose default PDF has been extracted.
CREATE TABLE IF NOT EXISTS docs (
  paper_id     TEXT PRIMARY KEY,            -- 'YYYY/NNN', as papers.id; 'YYYY-MM-DD/N', as manuscripts.id
  pdf_sha256   TEXT NOT NULL,               -- the PDF the text came from (papers.pdf_sha256 at the time)
  extractor    TEXT NOT NULL,               -- e.g. 'pdftotext 24.02.0+tesseract 5.3.4/2': a change re-extracts every paper
  pages        INTEGER NOT NULL,            -- PDF pages
  chars        INTEGER NOT NULL,
  extracted_at TEXT NOT NULL                -- ISO
);

-- Page text. rowid = (9999 - year) * 1e9 + (99999 - num) * 1e4 + page (page from 1), so rowid order
-- is newest paper first, then pages in order; a paper is a rowid range and a year a wider one.
-- A manuscript has a made-up year from 3000 on, ten days to a year (textKey in worker/src/fulltext.ts).
-- Empty pages have no row.
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
  body, tokenize = 'porter unicode61 remove_diacritics 2'
);

-- One row per paper, for ranking: its title, authors, abstract (from papers, at extraction time) and
-- all its page text. Contentless (it stores only the index; the text is in pages_fts and papers).
-- rowid = the paper's page-0 rowid: (9999 - year) * 1e9 + (99999 - num) * 1e4.
CREATE VIRTUAL TABLE IF NOT EXISTS paper_fts USING fts5(
  title, authors, abstract, body,
  content = '', contentless_delete = 1, tokenize = 'porter unicode61 remove_diacritics 2'
);
