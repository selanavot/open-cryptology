/* WARNING: Script requires that SQLITE_DBCONFIG_DEFENSIVE be disabled */
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE papers (
  id       TEXT PRIMARY KEY,   -- 'YYYY/NNNN'; e.g. '2024/123'
  title    TEXT NOT NULL,      /* a block comment; with 'quotes' */
  abstract TEXT,
  n        INTEGER,
  x        REAL,
  b        BLOB
);
INSERT INTO papers VALUES('2024/001','It''s; a "lattice" -- title',unistr('line one\u000aline two\u0009tab; END;'),9007199254740993,0.1,x'00ff10');
INSERT INTO papers VALUES('2024/002','Ünïcödé 格 🔐 sieving',NULL,-5,2.0,NULL);
INSERT INTO papers VALUES('2024/003','CREATE TRIGGER t BEGIN SELECT 1; END;','',0,1.0e+300,x'00000000');
PRAGMA writable_schema=ON;
INSERT INTO sqlite_schema(type,name,tbl_name,rootpage,sql)VALUES('table','papers_fts','papers_fts',0,'CREATE VIRTUAL TABLE papers_fts USING fts5(id UNINDEXED, title, abstract, content=''papers'', content_rowid=''rowid'', tokenize=''porter unicode61'')');
CREATE TABLE IF NOT EXISTS 'papers_fts_data'(id INTEGER PRIMARY KEY, block BLOB);
INSERT INTO papers_fts_data VALUES(1,x'03000f06');
INSERT INTO papers_fts_data VALUES(10,x'000000000101010001010101');
INSERT INTO papers_fts_data VALUES(137438953473,x'000000cb023031030601010701016101060101040105626567696e03060101050105637265617403060101020103656e640106010207020601010801026974010601010201066c617474696301060101050203696e6501080102020401026f6e010601020301017301060101030205656c6563740306010106020369657602060101040101740306010104020261620106010206020369746c0106010106020672696767657203060101030202776f01060102050106756e69636f6402060101020103e6a0bc02060101030408080c0c0f090d0b09080c0a08090a0d090d');
CREATE TABLE IF NOT EXISTS 'papers_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
INSERT INTO papers_fts_idx VALUES(1,x'',2);
CREATE TABLE IF NOT EXISTS 'papers_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);
INSERT INTO papers_fts_docsize VALUES(1,x'000506');
INSERT INTO papers_fts_docsize VALUES(2,x'000300');
INSERT INTO papers_fts_docsize VALUES(3,x'000700');
CREATE TABLE IF NOT EXISTS 'papers_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;
INSERT INTO papers_fts_config VALUES('version',4);
CREATE TABLE comments (id INTEGER PRIMARY KEY, paper_id TEXT NOT NULL REFERENCES papers(id), title TEXT, body TEXT NOT NULL);
INSERT INTO comments VALUES(7,'2024/001',NULL,unistr('A comment; with ''quotes'' and /* no comment */ on lattice\u000d\u000a-- second line'));
INSERT INTO comments VALUES(9,'2024/002','Sieving','About the sieve.');
CREATE TABLE reads (paper_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (paper_id, day)) WITHOUT ROWID;
INSERT INTO reads VALUES('2024/001','2026-12-01',3);
INSERT INTO reads VALUES('2024/002','2026-12-01',1);
INSERT INTO sqlite_schema(type,name,tbl_name,rootpage,sql)VALUES('table','comments_fts','comments_fts',0,'CREATE VIRTUAL TABLE comments_fts USING fts5(title, body, tokenize=''porter unicode61 remove_diacritics 2'')');
CREATE TABLE IF NOT EXISTS 'comments_fts_data'(id INTEGER PRIMARY KEY, block BLOB);
INSERT INTO comments_fts_data VALUES(1,x'02010e');
INSERT INTO comments_fts_data VALUES(10,x'000000000103030003010101020101030101');
INSERT INTO comments_fts_data VALUES(137438953473,x'000000140a30706c616365686f6c64070601010204');
INSERT INTO comments_fts_data VALUES(274877906945,x'0000007d023061070601010202026e6407060101060107636f6d6d656e7407080101030701066c6174746963070601010a0203696e65070601010c01026e6f070601010701026f6e07060101090109706c616365686f6c640701010471756f74070601010501067365636f6e64070601010b01047769746807060101040408090f0d0a09090d0b0d');
INSERT INTO comments_fts_data VALUES(412316860417,x'00000026063061626f7574090601010201047369657609080201010401037468650906010103040c0c');
CREATE TABLE IF NOT EXISTS 'comments_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
INSERT INTO comments_fts_idx VALUES(1,x'',2);
INSERT INTO comments_fts_idx VALUES(2,x'',2);
INSERT INTO comments_fts_idx VALUES(3,x'',2);
CREATE TABLE IF NOT EXISTS 'comments_fts_content'(id INTEGER PRIMARY KEY, c0, c1);
INSERT INTO comments_fts_content VALUES(7,'',unistr('A comment; with ''quotes'' and /* no comment */ on lattice\u000d\u000a-- second line'));
INSERT INTO comments_fts_content VALUES(9,'Sieving','About the sieve.');
CREATE TABLE IF NOT EXISTS 'comments_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);
INSERT INTO comments_fts_docsize VALUES(7,x'000b');
INSERT INTO comments_fts_docsize VALUES(9,x'0103');
CREATE TABLE IF NOT EXISTS 'comments_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;
INSERT INTO comments_fts_config VALUES('version',4);
CREATE VIEW paper_titles AS SELECT id, title FROM papers;
CREATE TRIGGER comments_fts_insert AFTER INSERT ON comments BEGIN INSERT INTO comments_fts (rowid, title, body) VALUES (new.id, coalesce(new.title, ''), new.body); END;
CREATE TRIGGER comments_fts_update AFTER UPDATE OF title, body ON comments BEGIN DELETE FROM comments_fts WHERE rowid = old.id; INSERT INTO comments_fts (rowid, title, body) VALUES (new.id, coalesce(new.title, ''), new.body); END;
CREATE INDEX comments_paper ON comments(paper_id);
PRAGMA writable_schema=OFF;
COMMIT;
