-- D1 (SQLite) schema. Source of truth for all metadata. Never commit data, only this schema.

CREATE TABLE IF NOT EXISTS papers (
  id              TEXT PRIMARY KEY,          -- 'YYYY/NNNN', e.g. '2024/123'
  year            INTEGER NOT NULL,
  num             INTEGER NOT NULL,
  title           TEXT NOT NULL,
  authors         TEXT NOT NULL,             -- JSON array of names
  abstract        TEXT,
  category        TEXT,                      -- from dc:subject
  license_url     TEXT,                      -- dc:rights, e.g. https://creativecommons.org/licenses/by/4.0/
  license_code    TEXT,                      -- normalized: 'CC BY', 'CC BY-NC', 'CC BY-NC-ND', 'CC BY-SA', 'CC BY-NC-SA', 'CC0', or NULL
  retro_license   INTEGER NOT NULL DEFAULT 0,-- 1 if posted before 2022 (license assigned retroactively by IACR)
  submitted       TEXT,                      -- first dc:date (ISO)
  updated         TEXT,                      -- OAI datestamp (ISO), last change on ePrint
  withdrawn       INTEGER NOT NULL DEFAULT 0,-- OAI deleted record
  -- mirrored PDF (NULL until ingested into R2)
  pdf_key         TEXT,                      -- R2 key, e.g. 'pdf/2024/123.pdf'
  pdf_sha256      TEXT,
  pdf_size        INTEGER,
  pdf_source      TEXT,                      -- 'github-mirror' | 'wayback' | 'upload' | 'other'
  pdf_source_date TEXT,                      -- when the source captured it (ISO)
  pdf_maybe_stale INTEGER NOT NULL DEFAULT 0 -- 1 if pdf_source_date < updated (a newer revision may exist)
);
CREATE INDEX IF NOT EXISTS papers_year ON papers(year, num);
CREATE INDEX IF NOT EXISTS papers_updated ON papers(updated);
-- Papers still missing a PDF. Its only user, /api/missing, is gone (2026-11); kept to avoid a migration.
CREATE INDEX IF NOT EXISTS papers_missing ON papers(year DESC, num DESC) WHERE pdf_key IS NULL AND withdrawn = 0;

-- Full-text search over metadata (external-content FTS5; rebuild after bulk loads with
-- INSERT INTO papers_fts(papers_fts) VALUES('rebuild');)
CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(
  id UNINDEXED, title, authors, abstract,
  content='papers', content_rowid='rowid', tokenize='porter unicode61'
);

-- Candidate places a paper's PDF can be fetched from (discovered via listing APIs, no downloads).
CREATE TABLE IF NOT EXISTS sources (
  paper_id    TEXT NOT NULL,
  kind        TEXT NOT NULL,                 -- 'github-mirror' | 'wayback' | 'arxiv' | 'oa'
  url         TEXT NOT NULL,
  captured_at TEXT,                          -- ISO; for wayback = capture timestamp
  size        INTEGER,
  PRIMARY KEY (paper_id, kind)
);

-- Crowdsourced uploads land in a quarantine R2 prefix until verified.
CREATE TABLE IF NOT EXISTS uploads (
  id          TEXT PRIMARY KEY,              -- random id
  paper_id    TEXT NOT NULL,
  r2_key      TEXT NOT NULL,                 -- 'quarantine/<id>.pdf'
  sha256      TEXT NOT NULL,
  size        INTEGER NOT NULL,
  uploader    TEXT,                          -- later: GitHub login
  created_at  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'accepted' | 'rejected' | 'held' (paper not listed yet: early.ts)
  checks      TEXT,                          -- JSON verification report
  ip_hash     TEXT                           -- salted hash of the uploader's IP (rate limiting)
);
CREATE INDEX IF NOT EXISTS uploads_paper ON uploads(paper_id, status);
CREATE INDEX IF NOT EXISTS uploads_created ON uploads(created_at);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);


-- ---------------------------------------------------------------------------------------------
-- Withdrawn papers and version history (2026-11). Appended as ALTER/CREATE so existing databases
-- can be migrated with exactly these statements (see docs/VERSIONS.md); on a fresh database they
-- simply run after the CREATE TABLEs above. (Re-running the whole file on an already migrated
-- database stops at the first ALTER with "duplicate column"; everything before it is idempotent.)

-- Day the paper was withdrawn on ePrint (YYYY-MM-DD), from the abstract page's history, else the
-- OAI datestamp of the deleted record. NULL for live papers.
ALTER TABLE papers ADD COLUMN withdrawn_on TEXT;
-- JSON array parallel to `authors` (affiliation or null per author), when known. OAI-PMH has no
-- affiliations, so this is only filled where an abstract page was parsed (withdrawn backfill).
ALTER TABLE papers ADD COLUMN affiliations TEXT;

-- Every distinct PDF we hold for a paper. papers.pdf_key is the latest one (the default PDF).
-- R2 keys: the first mirrored copy keeps its original key 'pdf/YYYY/NNNN.pdf'; further versions
-- live at 'pdf/YYYY/NNNN/<stamp>.pdf' where stamp = captured_at as YYYYMMDDThhmmssZ.
CREATE TABLE IF NOT EXISTS versions (
  id          INTEGER PRIMARY KEY,
  paper_id    TEXT NOT NULL,
  stamp       TEXT NOT NULL,                 -- captured_at as YYYYMMDDThhmmssZ (URL: /YYYY/NNNN/versions/<stamp>.pdf)
  r2_key      TEXT NOT NULL UNIQUE,
  sha256      TEXT,                          -- hex; NULL until hashed
  sha1        TEXT,                          -- base32 SHA-1 (same form as Wayback CDX digests), for dedup
  size        INTEGER,
  source      TEXT NOT NULL,                 -- 'github-mirror' | 'wayback' | 'upload'
  source_url  TEXT,
  captured_at TEXT NOT NULL,                 -- ISO; when the source captured this content
  added_at    TEXT NOT NULL,                 -- ISO; when it was added to the mirror
  UNIQUE (paper_id, stamp),
  UNIQUE (paper_id, sha256)
);
CREATE INDEX IF NOT EXISTS versions_paper ON versions(paper_id, captured_at);

-- ---------------------------------------------------------------------------------------------
-- ePrint's current PDF size (2026-11), from its RSS feed (<enclosure length>), recorded by the
-- harvest (pipeline/harvest_remote.py). OAI-PMH can't tell a new PDF from a metadata-only edit
-- (e.g. publication info); the size can: pdf_maybe_stale = (pdf_size != pdf_latest_size).
-- pdf_latest_at = the OAI datestamp (papers.updated) the size belongs to; a size recorded before
-- a later change (pdf_latest_at < updated) is not used.
ALTER TABLE papers ADD COLUMN pdf_latest_size INTEGER;
ALTER TABLE papers ADD COLUMN pdf_latest_at TEXT;

-- ---------------------------------------------------------------------------------------------
-- accounts (2026-11): sign-in with GitHub, Google or ORCID (worker/src/auth.ts, docs/ACCOUNTS.md).
-- Only CREATE ... IF NOT EXISTS, so this section can be run on its own on an existing database:
--   sed -n '/^-- accounts/,$p' db/schema.sql > /tmp/accounts.sql   (then wrangler d1 execute)
-- Owned by auth.ts; other features reference users.id only.

-- A person. Content points at users.id (internal; never shown on a page). A deleted account stays
-- as a tombstone. The name shown is custom_name, else the name from the person's ORCID, Google or
-- GitHub account (identities.name); names needn't be unique. The maintainer role isn't stored: it
-- follows MAINTAINER_ACCOUNT_IDS.
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,            -- random, lowercase base32
  custom_name   TEXT,                        -- the person's own name for themselves, or NULL
  created_at    TEXT NOT NULL,
  deleted_at    TEXT,                        -- set = tombstone
  merged_into   TEXT                         -- tombstone of a merge: its content is credited to this user
);

-- A verified log-in method (GitHub account, Google account, ORCID iD) belonging to one user.
-- A user can have several. Only ever added, or moved over when two accounts are merged.
CREATE TABLE IF NOT EXISTS identities (
  provider            TEXT NOT NULL,         -- 'github' | 'google' | 'orcid' (no CHECK, so more can be added)
  provider_user_id    TEXT NOT NULL,         -- GitHub numeric id / Google sub / ORCID iD (stable; never a login or email)
  user_id             TEXT NOT NULL,
  handle              TEXT NOT NULL,         -- GitHub login / Google email domain / ORCID iD; refreshed at each sign-in
  url                 TEXT NOT NULL,         -- https://github.com/<login> | https://orcid.org/<iD> | '' for Google
  name                TEXT,                  -- the person's name there; refreshed at each log-in
  avatar              TEXT,                  -- profile photo URL (GitHub, Google), or ''
  created_at          TEXT NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS identities_user ON identities(user_id);

-- Browser sessions. The cookie holds a random token; only its SHA-256 is stored.
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,              -- hex SHA-256 of the cookie token
  user_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL,                 -- sessions end 180 days after this at the latest
  expires_at  TEXT NOT NULL,                 -- sliding: pushed out when last_seen is refreshed
  last_seen   TEXT NOT NULL                  -- written at most once an hour
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- A merge offered on /account/merge: the signed-in user added a sign-in that belongs to another
-- account. Valid for 10 minutes; the browser holds the token in a cookie, D1 only its SHA-256.
CREATE TABLE IF NOT EXISTS pending_merges (
  id                TEXT PRIMARY KEY,        -- hex SHA-256 of the cookie token
  user_id           TEXT NOT NULL,           -- the signed-in account (kept)
  other_user_id     TEXT NOT NULL,           -- the account to merge in
  provider          TEXT NOT NULL,           -- the sign-in that was just used
  provider_user_id  TEXT NOT NULL,
  expires_at        TEXT NOT NULL
);

-- original manuscripts (2026-11): worker/src/manuscripts.ts. Only CREATE ... IF NOT EXISTS, so this
-- section can be run on its own:  sed -n '/^-- original manuscripts/,$p' db/schema.sql
-- Ids are the UTC date of first publication plus that day's number ('2026-11-15/3'); numbers are
-- never reused, so removed manuscripts keep their row.
CREATE TABLE IF NOT EXISTS manuscripts (
  id                TEXT PRIMARY KEY,        -- '2026-11-15/3'
  day               TEXT NOT NULL,           -- '2026-11-15' (UTC)
  num               INTEGER NOT NULL,        -- 1, 2, ... within the day
  uploader_id       TEXT NOT NULL,           -- users.id (shown as "uploaded by", never as an id)
  created_at        TEXT NOT NULL,
  withdrawn_at      TEXT,                    -- set by the uploader; versions stay readable
  withdrawn_reason  TEXT,
  removed_at        TEXT,                    -- set by a maintainer; content is deleted
  removed_by        TEXT,
  UNIQUE (day, num)
);
CREATE INDEX IF NOT EXISTS manuscripts_uploader ON manuscripts(uploader_id, created_at);
CREATE INDEX IF NOT EXISTS manuscripts_created ON manuscripts(created_at);

-- Every version of a manuscript (v1, v2, ...). PDFs live in R2 (file_key, under manuscripts/);
-- body is for Markdown manuscripts, which were tried and dropped for now: posts are PDFs only.
CREATE TABLE IF NOT EXISTS manuscript_versions (
  manuscript_id     TEXT NOT NULL,
  v                 INTEGER NOT NULL,
  title             TEXT NOT NULL,
  authors           TEXT NOT NULL,           -- JSON array, as they should be cited
  abstract          TEXT NOT NULL,
  format            TEXT NOT NULL,           -- 'md' | 'pdf'
  body              TEXT,                    -- the Markdown source (format 'md')
  file_key          TEXT,                    -- R2 key (format 'pdf')
  sha256            TEXT NOT NULL,
  size              INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (manuscript_id, v)
);

-- agent API (2026-11): worker/src/agentapi.ts. An agent asks to connect (OAuth device flow), the
-- person approves it with one click, and the agent receives a token. Only CREATE ... IF NOT EXISTS,
-- so this section can be run on its own:  sed -n '/^-- agent API/,$p' db/schema.sql
-- A token lets an agent post original manuscripts as one person. Only its SHA-256 is stored.
CREATE TABLE IF NOT EXISTS api_tokens (
  id            TEXT PRIMARY KEY,            -- random; also recorded on what the token posted
  hash          TEXT NOT NULL UNIQUE,        -- hex SHA-256 of the token
  user_id       TEXT NOT NULL,               -- users.id (moved to the kept account on a merge)
  scopes        TEXT NOT NULL,               -- space-separated; 'manuscripts' (post and read them)
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,               -- short-lived, like a browser login
  revoked_at    TEXT                         -- account deleted, a maintainer cut it off, or replaced
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens(user_id);

-- An agent asking to connect. The token is minted when the agent collects it after approval, so
-- no token secret is ever stored. Rows older than a day are deleted when new requests come in.
CREATE TABLE IF NOT EXISTS agent_connect (
  id            TEXT PRIMARY KEY,            -- hex SHA-256 of the agent's device_code
  user_code     TEXT NOT NULL UNIQUE,        -- 'WXYZ2345', shown as WXYZ-2345 and in the approve link
  ip_hash       TEXT NOT NULL,
  country       TEXT,                        -- where the request came from (CF-IPCountry), shown on the approve page
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | claimed
  user_id       TEXT,                        -- who approved or denied it
  token_id      TEXT                         -- the token handed out (replaced if the agent asks again)
);
CREATE INDEX IF NOT EXISTS agent_connect_ip ON agent_connect(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS agent_connect_created ON agent_connect(created_at);
-- Posting checks the site's daily total and finds the version it just stored by its file.
CREATE INDEX IF NOT EXISTS manuscript_versions_created ON manuscript_versions(created_at);
CREATE INDEX IF NOT EXISTS manuscript_versions_file ON manuscript_versions(file_key);

-- Which token (if any) posted each manuscript: for moderation only, never shown.
CREATE TABLE IF NOT EXISTS manuscript_tokens (
  manuscript_id TEXT PRIMARY KEY,
  token_id      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS manuscript_tokens_token ON manuscript_tokens(token_id);

-- comments (2026-11): worker/src/comments.ts. Only CREATE ... IF NOT EXISTS, so this section can be
-- run on its own:  sed -n '/^-- comments (2026-11)/,$p' db/schema.sql
-- One table for comments on ePrint papers and original manuscripts, with nested replies.
-- Rows are never deleted: deleting your own comment erases its text, a maintainer's hide keeps it.
CREATE TABLE IF NOT EXISTS comments (
  id            INTEGER PRIMARY KEY,
  target        TEXT NOT NULL,               -- '2024/123' (ePrint paper) or '2026-11-15/3' (manuscript)
  user_id       TEXT NOT NULL,               -- users.id (publicUsers follows merges)
  reply_to      INTEGER,                     -- the comment replied to, on the same target
  body          TEXT NOT NULL,               -- plain text with $TeX$; '' once its author deletes it
  state         TEXT NOT NULL DEFAULT 'visible', -- visible | deleted (by its author) | hidden (by a maintainer)
  moderated_by  TEXT,
  token_id      TEXT,                        -- api_tokens.id if an agent posted it: for moderation only, never shown
  created_at    TEXT NOT NULL,
  edited_at     TEXT                         -- last edit by its author (earlier text isn't kept)
);
CREATE INDEX IF NOT EXISTS comments_target ON comments(target, created_at);
CREATE INDEX IF NOT EXISTS comments_user ON comments(user_id, created_at);

-- comment types and votes (2026-11): worker/src/comments.ts. Run on an existing database with:
--   sed -n '/^-- comment types and votes/,$p' db/schema.sql
-- (the two ALTERs fail with "duplicate column" if run twice; the CREATEs are idempotent).
-- A top-level comment is a post with a title and an optional label (kind; 'comment' is none);
-- replies are always 'comment' and have no title.
ALTER TABLE comments ADD COLUMN kind TEXT NOT NULL DEFAULT 'comment';  -- 'comment' | 'issue' | 'question' | 'extension'
ALTER TABLE comments ADD COLUMN title TEXT;                            -- top-level posts

-- One vote per person per comment: 1 (up) or -1 (down). Pages show only the sum; who voted is
-- never shown. Only people vote (no agent API), and an account's votes go when it is deleted.
CREATE TABLE IF NOT EXISTS comment_votes (
  comment_id  INTEGER NOT NULL,
  user_id     TEXT NOT NULL,
  vote        INTEGER NOT NULL,              -- 1 | -1
  created_at  TEXT NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
CREATE INDEX IF NOT EXISTS comment_votes_user ON comment_votes(user_id, created_at);

-- Bot profiles: apply the following ALTER statements once before deploying bot account support.
-- NULL for people; a bot's public bio is plain text (possibly empty).
ALTER TABLE users ADD COLUMN bot_bio TEXT;
ALTER TABLE users ADD COLUMN bot_avatar BLOB; -- optional small JPEG supplied by the operator

-- issue severity (2026-11): worker/src/comments.ts, levels in worker/src/severity.ts. Run on an
-- existing database with:  sed -n '/^-- issue severity/,$p' db/schema.sql
-- (the ALTER fails with "duplicate column" if run twice). 'critical' | 'high' | 'medium' | 'low' on
-- top-level Issues, NULL otherwise (and on Issues from before severities). The levels are a list in
-- code, not a CHECK here, because the rubric will change.
ALTER TABLE comments ADD COLUMN severity TEXT;

-- manuscript author ids (2026-11): worker/src/manuscripts.ts. Run on an existing database with:
--   sed -n '/^-- manuscript author ids/,$p' db/schema.sql
-- (the ALTER fails with "duplicate column" if run twice; the CREATEs are idempotent).
-- The uploader may give each author an ORCID iD and an email (optional), so that people who sign
-- in with them can later be recognized as authors. Neither is verified when posted.
-- JSON array parallel to `authors`: an ORCID iD or null. NULL = none given. Shown on the page.
ALTER TABLE manuscript_versions ADD COLUMN author_orcids TEXT;
-- Authors' emails, per version. Personal data: never shown on a page or in the API; kept apart from
-- manuscript_versions so a SELECT * there can't carry them.
CREATE TABLE IF NOT EXISTS manuscript_author_emails (
  manuscript_id TEXT NOT NULL,
  v             INTEGER NOT NULL,
  position      INTEGER NOT NULL,            -- index into manuscript_versions.authors
  email         TEXT NOT NULL,               -- lowercased
  PRIMARY KEY (manuscript_id, v, position)
);
CREATE INDEX IF NOT EXISTS manuscript_author_emails_email ON manuscript_author_emails(email);

-- account emails (2026-11): worker/src/auth.ts. Run on an existing database with:
--   sed -n '/^-- account emails/,$p' db/schema.sql
-- (idempotent). The email each log-in method vouches for: Google's, GitHub's primary verified
-- email (scope user:email), or the ORCID record's public verified email. Refreshed at each sign-in.
-- Personal data: shown only to its owner on /account, and to maintainers reviewing the owner's
-- authorship requests (/review/authors); kept apart from identities so a
-- SELECT * there can't carry it. Keyed like identities, so it follows them through merges.
CREATE TABLE IF NOT EXISTS identity_emails (
  provider          TEXT NOT NULL,
  provider_user_id  TEXT NOT NULL,
  email             TEXT NOT NULL,           -- lowercased
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS identity_emails_email ON identity_emails(email);

-- moderation (2026-11): worker/src/moderation.ts. Run on an existing database with:
--   sed -n '/^-- moderation (2026-11)/,$p' db/schema.sql
-- (the ALTER at the end fails with "duplicate column" if run twice; the CREATEs are idempotent).

-- A report from a signed-in person about a comment, an original manuscript or an account. One open
-- report per person per thing. Closed when a maintainer acts on it or dismisses it; kept after.
CREATE TABLE IF NOT EXISTS reports (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL,                -- 'comment' | 'manuscript' | 'user'
  target       TEXT NOT NULL,                -- comments.id, manuscripts.id or users.id
  reporter_id  TEXT NOT NULL,                -- users.id
  reason       TEXT NOT NULL,                -- 'spam' | 'abuse' | 'other'
  note         TEXT,                         -- the reporter's words, optional
  snapshot     TEXT,                         -- what was reported, as it read then (survives edits and deletion)
  created_at   TEXT NOT NULL,
  closed_at    TEXT,
  closed_by    TEXT,                         -- the maintainer
  outcome      TEXT                          -- 'actioned' | 'dismissed'
);
CREATE UNIQUE INDEX IF NOT EXISTS reports_once ON reports(kind, target, reporter_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS reports_open ON reports(closed_at, created_at);
CREATE INDEX IF NOT EXISTS reports_reporter ON reports(reporter_id, created_at);

-- Every maintainer action: who did what to which thing, and whose it was. Never shown publicly.
CREATE TABLE IF NOT EXISTS mod_log (
  id       INTEGER PRIMARY KEY,
  at       TEXT NOT NULL,
  by       TEXT NOT NULL,                    -- the maintainer's users.id
  action   TEXT NOT NULL,                    -- hide | unhide | remove | suspend | unsuspend | reset_name | dismiss | clear_history
  kind     TEXT NOT NULL,                    -- 'comment' | 'manuscript' | 'user'
  target   TEXT NOT NULL,
  subject  TEXT,                             -- the account it concerns (author, uploader, the account itself)
  note     TEXT
);
CREATE INDEX IF NOT EXISTS mod_log_subject ON mod_log(subject, at);
CREATE INDEX IF NOT EXISTS mod_log_target ON mod_log(kind, target, at);

-- A comment's earlier text, saved each time its author edits it. Public (/comments/<id>/history);
-- deleted with the comment's text when its author deletes it, or by a maintainer (clear_history).
CREATE TABLE IF NOT EXISTS comment_revisions (
  comment_id  INTEGER NOT NULL,
  replaced_at TEXT NOT NULL,                 -- when this text was replaced by the next
  kind        TEXT NOT NULL,
  title       TEXT,
  severity    TEXT,
  body        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS comment_revisions_comment ON comment_revisions(comment_id, replaced_at);

-- Set while a maintainer has suspended the account: it can still sign in, read, delete its own
-- comments and delete itself, but not post, edit, vote, rename, merge or use agents.
ALTER TABLE users ADD COLUMN suspended_at TEXT;

-- authorship (2026-11): worker/src/authors.ts. Run on an existing database with:
--   sed -n '/^-- authorship (2026-11)/,$p' db/schema.sql
-- (idempotent). Which accounts are authors of which papers (ePrint papers and original manuscripts),
-- requests to the maintainers, and a log of everything that happened to either.

-- An account is an author of a paper. Rows are never deleted: removing a link sets removed_at, and
-- linking again clears it. user_id may be an account since merged into another (read through
-- users.merged_into) or deleted (then the link no longer shows).
CREATE TABLE IF NOT EXISTS paper_authors (
  target      TEXT NOT NULL,                 -- '2025/542' (ePrint) or '2026-11-15/3' (manuscript)
  user_id     TEXT NOT NULL,
  position    INTEGER,                       -- index into the paper's author list; NULL until known
  via         TEXT NOT NULL,                 -- 'uploader' | 'orcid-work' | 'orcid-name' | 'manuscript-orcid' | 'maintainer'
  orcid       TEXT,                          -- the iD that matched (orcid-work, manuscript-orcid)
  put_code    TEXT,                          -- the ORCID work that matched (orcid-work)
  created_at  TEXT NOT NULL,
  removed_at  TEXT,
  PRIMARY KEY (target, user_id)
);
CREATE INDEX IF NOT EXISTS paper_authors_user ON paper_authors(user_id);

-- A request to the maintainers: "I'm an author of this paper". One open request per person per paper.
-- (kind 'orcid', target 'orcid/<iD>', asked to verify an ORCID record: only in older rows.)
CREATE TABLE IF NOT EXISTS author_requests (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'paper', -- 'paper' | 'orcid'
  target      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  position    INTEGER,                       -- which author they say they are
  note        TEXT,                          -- their words (maintainers only)
  created_at  TEXT NOT NULL,
  decided_at  TEXT,
  decided_by  TEXT,                          -- the maintainer
  outcome     TEXT                           -- 'approved' | 'declined' | 'withdrawn'
);
CREATE UNIQUE INDEX IF NOT EXISTS author_requests_open ON author_requests(target, user_id) WHERE decided_at IS NULL;
CREATE INDEX IF NOT EXISTS author_requests_pending ON author_requests(decided_at, created_at);

-- ORCID records we've read, and who vouches that a record is its owner's (anyone can make an ORCID
-- record with any name and add any work to it): a publisher or university that put one of our papers
-- on it, found at each read. Papers link either way; the maintainer is emailed the links on a record
-- nobody vouches for. verified_at: a maintainer vouched for it (no longer done; older rows).
CREATE TABLE IF NOT EXISTS orcid_records (
  orcid        TEXT PRIMARY KEY,
  checked_at   TEXT,                         -- last read
  vouched_by   TEXT,                         -- JSON {paper, put_code, source}: the work that vouches, or NULL
  verified_at  TEXT,                         -- a maintainer verified it (NULL: never, or revoked)
  verified_by  TEXT
);

-- Every authorship event, append-only: written in the same batch as the change it records, never
-- updated or deleted. Public at /<paper>/authors (links and removals, without notes); all of it
-- for maintainers at /review/authors.
CREATE TABLE IF NOT EXISTS author_log (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  target    TEXT NOT NULL,                   -- a paper, or 'orcid/<iD>' for an ORCID record
  user_id   TEXT NOT NULL,                   -- whose authorship it is about
  by        TEXT,                            -- who acted: that person, a maintainer, NULL = the site
  event     TEXT NOT NULL,                   -- linked | removed | removed_self | position_set | requested | checked
                                             -- | withdrawn | approved | declined | check_no_match | orcid_work_gone
                                             -- | verified | unverified (an ORCID record)
  via       TEXT,                            -- 'orcid-work' | 'orcid-name' | 'manuscript-orcid' | 'maintainer'
  position  INTEGER,
  evidence  TEXT,                            -- JSON: what the decision rested on, as it was then
  note      TEXT                             -- the person's or the maintainer's words (maintainers only)
);
CREATE INDEX IF NOT EXISTS author_log_target ON author_log(target, at);
CREATE INDEX IF NOT EXISTS author_log_user ON author_log(user_id, at);
CREATE INDEX IF NOT EXISTS author_log_at ON author_log(at);

-- comment versions (2026-12): worker/src/comments.ts. Run on an existing database with:
--   sed -n '/^-- comment versions/,$p' db/schema.sql
-- (the ALTER fails with "duplicate column" if run twice; the UPDATEs only fill NULLs).
-- The version of the paper a comment is about: versions.stamp on an ePrint paper ('20250301T120000Z'),
-- manuscript_versions.v on a manuscript ('2'). NULL = unknown (shown without a version).
-- New comments get the version current when posted (on an ePrint paper: the PDF we serve, unless
-- it may be outdated); replies get their parent's; an agent may name an earlier one. Edits keep it.
ALTER TABLE comments ADD COLUMN version TEXT;
-- Existing comments, where it is unambiguous. ePrint: the PDF we serve now, if the paper isn't
-- flagged outdated and no copy we hold was captured or added after the comment (so the same copy
-- was the default then, and ePrint's own current PDF hasn't changed since).
UPDATE comments SET version = (
    SELECT v.stamp FROM versions v JOIN papers p ON p.id = v.paper_id
     WHERE v.paper_id = comments.target AND (v.r2_key = p.pdf_key OR lower(v.sha256) = lower(p.pdf_sha256))
     ORDER BY v.r2_key = p.pdf_key DESC LIMIT 1)
 WHERE version IS NULL
   AND target IN (SELECT id FROM papers WHERE pdf_key IS NOT NULL AND pdf_maybe_stale = 0)
   AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.paper_id = comments.target
                     AND (v.added_at > comments.created_at OR v.captured_at > comments.created_at));
-- Manuscripts: the newest version posted before the comment.
UPDATE comments SET version = (
    SELECT max(v) FROM manuscript_versions WHERE manuscript_id = comments.target AND created_at <= comments.created_at)
 WHERE version IS NULL AND target IN (SELECT id FROM manuscripts);

-- issue status (2026-12): worker/src/comments.ts. Run on an existing database with:
--   sed -n '/^-- issue status/,$p' db/schema.sql
-- (the ALTERs fail with "duplicate column" if run twice).
-- An Issue is open or closed (its poster or the paper's authors decide; maintainers too). Every change after it is
-- posted is also a reply in the Issue's thread: event says what changed ('state:closed' or
-- 'state:open'), the body is the optional note. Unused on comments and replies.
ALTER TABLE comments ADD COLUMN issue_state TEXT NOT NULL DEFAULT 'open'; -- 'open' | 'closed'
ALTER TABLE comments ADD COLUMN event TEXT;                              -- event replies: 'state:open' | 'state:closed'

-- events (2026-12): worker/src/events.ts, docs/EVENTS.md. Run on an existing database with:
--   sed -n '/^-- events (2026-12)/,$p' db/schema.sql
-- (idempotent). The public event stream (GET /api/events): one row per public change, appended in
-- the same batch as the change by the code that makes it (the Worker, and the metadata harvest in
-- GitHub Actions). Never updated or deleted. Pointers only: what changed and where, never content.
-- id is the cursor; AUTOINCREMENT so an id is never handed out twice.
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,                    -- ISO, when it happened
  type     TEXT NOT NULL,                    -- paper.new | paper.version | paper.withdrawn | manuscript.new | manuscript.version
                                             -- | manuscript.removed | comment.new | comment.edited | comment.deleted
                                             -- | issue.state
  target   TEXT,                             -- the paper ('2024/123') or manuscript ('2026-11-15/3')
  comment  INTEGER,                          -- comments.id, for comment.* and issue.*
  data     TEXT                              -- JSON object of further pointers: version, reply_to, kind, state, ...
);

-- approved bots (2026-12): worker/src/bots.ts, docs/ACCOUNTS.md. Run on an existing database with:
--   sed -n '/^-- approved bots/,$p' db/schema.sql
-- (the ALTER fails with "duplicate column" if run twice; the CREATEs are idempotent).
-- A maintainer approved this bot account (/account/bots): it may post more a day (comments.ts) and
-- be bound to a GitHub workflow. Maintainers only: never shown on a public page. NULL = not approved.
ALTER TABLE users ADD COLUMN bot_approved_at TEXT;
-- The GitHub Actions workflow an approved bot runs from: its OIDC token buys a 1-hour key
-- (POST /api/bots/token), so the operator stores no secret. One workflow per bot, one bot per workflow.
CREATE TABLE IF NOT EXISTS bot_workflows (
  bot_id         TEXT PRIMARY KEY,           -- users.id ('bot-<handle>')
  repository     TEXT NOT NULL,              -- 'owner/name', lowercased
  workflow       TEXT NOT NULL,              -- '.github/workflows/<file>.yml' in that repository
  ref            TEXT,                       -- 'refs/heads/main' etc., or NULL = any ref
  repository_id  TEXT,                       -- GitHub's id for the repository, pinned at the first token
  created_at     TEXT NOT NULL,
  created_by     TEXT NOT NULL               -- the maintainer
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_workflows_workflow ON bot_workflows(repository, workflow);

-- paper reads (2026-12): worker/src/popular.ts. Run on an existing database with:
--   sed -n '/^-- paper reads (2026-12)/,$p' db/schema.sql
-- (idempotent). No longer written: replaced by read_events (below), to drop once that is live.
-- One row per ePrint paper, day and address that read it.
CREATE TABLE IF NOT EXISTS paper_reads (
  paper_id  TEXT NOT NULL,                   -- '2024/123'
  day       TEXT NOT NULL,                   -- 'YYYY-MM-DD' (UTC)
  reader    TEXT NOT NULL,
  client    TEXT NOT NULL,                   -- 'person', or the agent (reqlog.ts clientOf): chatgpt, claude, ...
  PRIMARY KEY (paper_id, day, reader)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS paper_reads_day ON paper_reads(day, paper_id);

-- profiles (2026-12): worker/src/account.ts, docs/ACCOUNTS.md. Run on an existing database with:
--   sed -n '/^-- profiles (2026-12)/,$p' db/schema.sql
-- (the ALTERs fail with "duplicate column" if run twice). What a person sets on /account and their
-- public profile shows. bot_avatar (above) now holds anyone's uploaded photo, not only a bot's.
ALTER TABLE users ADD COLUMN status TEXT;    -- one line of plain text under the name, or NULL
ALTER TABLE users ADD COLUMN website TEXT;   -- an http(s) URL, or NULL
-- Which photo shows: 'upload' (bot_avatar), 'google', 'github' or 'none' (initials).
-- NULL = the uploaded one, else Google's, else GitHub's.
ALTER TABLE users ADD COLUMN photo TEXT;
ALTER TABLE users ADD COLUMN photo_at TEXT;  -- when bot_avatar was last set: busts caches of /u/<id>/avatar.jpg

-- paper reads by hour (2026-12): worker/src/popular.ts, worker/src/reads.ts. Run on an existing
-- database with:
--   sed -n '/^-- paper reads by hour (2026-12)/,$p' db/schema.sql
-- (idempotent). Replaces paper_reads (above), no longer written.
-- One row each time an address reads an ePrint paper's PDF or text, at most once per paper and
-- address in 24 hours (a person, or an AI assistant reading for one). reader is the IP address (an
-- IPv6 one by its /64). The cron deletes rows older than 35 days. Never shown; only counts are.
CREATE TABLE IF NOT EXISTS read_events (
  paper_id  TEXT NOT NULL,                   -- '2024/123'
  reader    TEXT NOT NULL,
  at        TEXT NOT NULL,                   -- ISO time (UTC)
  client    TEXT NOT NULL,                   -- 'person', or the agent (reqlog.ts clientOf): chatgpt, claude, ...
  PRIMARY KEY (paper_id, reader, at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS read_events_at ON read_events(at);
-- How many reads of a paper an hour had (read_events rows), counted by the cron every hour and kept
-- for good. Assistant addresses that read more than 20 papers in a day (UTC) are left out (bulk
-- downloads). Shown in 24-hour windows on paper pages, /popular, the homepage and the paper JSON.
CREATE TABLE IF NOT EXISTS paper_hourly_reads (
  paper_id  TEXT NOT NULL,                   -- '2024/123'
  hour      TEXT NOT NULL,                   -- 'YYYY-MM-DDTHH' (UTC)
  people    INTEGER NOT NULL,
  ai        INTEGER NOT NULL,                -- AI assistants reading for someone
  PRIMARY KEY (paper_id, hour)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS paper_hourly_reads_hour ON paper_hourly_reads(hour, paper_id);
-- Addresses of people who came by a link from another site or an AI answer that day
-- (worker/src/popular.ts): their PDF clicks on our pages count as reads for the rest of the day.
-- reader as in read_events. The cron deletes days before yesterday.
CREATE TABLE IF NOT EXISTS link_arrivals (
  day       TEXT NOT NULL,                   -- 'YYYY-MM-DD' (UTC)
  reader    TEXT NOT NULL,
  PRIMARY KEY (day, reader)
) WITHOUT ROWID;

-- bot grants (2026-12): worker/src/agentapi.ts, docs/ACCOUNTS.md "Run a bot from a server". Run on an
-- existing database with:
--   sed -n '/^-- bot grants (2026-12)/,$p' db/schema.sql
-- (the ALTERs fail with "duplicate column" if run twice; the CREATEs are idempotent).
-- A server that runs an approved bot asks to connect as it (POST /api/oauth/device with bot=<id>);
-- a maintainer approves on /connect; the server collects a refresh token that buys 1-hour keys
-- (POST /api/oauth/token, grant_type=refresh_token) until a maintainer disconnects it. One live grant
-- per bot. Only the refresh token's SHA-256 is stored.
ALTER TABLE agent_connect ADD COLUMN bot_id TEXT;   -- the bot it asks to connect as; NULL = the approver's own agent
ALTER TABLE api_tokens ADD COLUMN grant_id TEXT;    -- bot_grants.id of the grant that minted it, if any
CREATE TABLE IF NOT EXISTS bot_grants (
  id            TEXT PRIMARY KEY,
  hash          TEXT NOT NULL UNIQUE,        -- hex SHA-256 of the refresh token ('ocr_...')
  bot_id        TEXT NOT NULL,               -- users.id ('bot-<handle>')
  approved_by   TEXT NOT NULL,               -- the maintainer
  country       TEXT,                        -- where the connect request came from
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,                        -- last key it bought
  revoked_at    TEXT                         -- disconnected, replaced, key revoked or approval removed
);
CREATE INDEX IF NOT EXISTS bot_grants_bot ON bot_grants(bot_id);

-- bot scans (2026-12): worker/src/scans.ts, docs/ACCOUNTS.md "Report scans and take run requests".
-- Run on an existing database with:
--   sed -n '/^-- bot scans (2026-12)/,$p' db/schema.sql
-- (every statement is idempotent).
-- An approved bot's read of one copy of a paper: its latest run on that copy (a rerun overwrites it).
-- A person can ask for one (Run now on the paper's page): the row starts as 'requested', and the
-- bot, which asks for its requests (GET /api/scans/requests), moves it on.
CREATE TABLE IF NOT EXISTS scans (
  id            INTEGER PRIMARY KEY,
  bot_id        TEXT NOT NULL,               -- users.id ('bot-<handle>')
  target        TEXT NOT NULL,               -- '2024/123' (ePrint paper) or '2026-11-15/3' (manuscript)
  version       TEXT NOT NULL,               -- the copy it read: versions.stamp, or manuscript_versions.v
  state         TEXT NOT NULL,               -- requested | running | done | failed
  progress      TEXT,                        -- while running: one line from the bot
  report_url    TEXT,                        -- the bot's own page about this run
  posted        TEXT,                        -- JSON array of comments.id: what this run left, on any paper
  requested_by  TEXT,                        -- users.id of who asked; never shown, and never sent to anyone
  requested_at  TEXT,
  started_at    TEXT,                        -- when the bot began this run
  updated_at    TEXT NOT NULL,               -- the bot's last report, or the request
  finished_at   TEXT,                        -- when it ended (done or failed)
  UNIQUE (bot_id, target, version)
);
CREATE INDEX IF NOT EXISTS scans_target ON scans(target);
CREATE INDEX IF NOT EXISTS scans_requests ON scans(bot_id, state, requested_at);
CREATE INDEX IF NOT EXISTS scans_requester ON scans(requested_by, requested_at);
-- What a finished run says about the paper (2026-12, for AI Reviewer): one line for the row ("Scan complete (Carbon):
-- no high or critical issues; 7 medium or below in the full report"), its counts of findings by severity as JSON
-- ({"critical": 0, "high": 1, ...}) and the model that made it. Set by the bot's done report; a new run clears them.
ALTER TABLE scans ADD COLUMN summary TEXT;
ALTER TABLE scans ADD COLUMN found TEXT;
ALTER TABLE scans ADD COLUMN model TEXT;
-- Bots that take run requests: when each last asked for its requests. Run now shows for a week after.
CREATE TABLE IF NOT EXISTS scan_bots (
  bot_id        TEXT PRIMARY KEY,            -- users.id
  listening_at  TEXT NOT NULL
);

-- notifications (2026-12): worker/src/follows.ts and notify.ts, docs/NOTIFICATIONS.md. Run on an
-- existing database with:
--   sed -n '/^-- notifications (2026-12)/,$p' db/schema.sql
-- (every statement is idempotent).
-- What a person follows: a paper or manuscript (post = 0), or one conversation on it (post = its
-- top-level comment). state 1 = follows, 0 = chose not to; a conversation without a row goes with
-- its paper, and people follow the papers they are authors of without a row. Never shown to others.
CREATE TABLE IF NOT EXISTS follows (
  user_id  TEXT NOT NULL,                    -- users.id
  target   TEXT NOT NULL,                    -- '2024/123' (ePrint) or '2026-11-15/3' (manuscript)
  post     INTEGER NOT NULL DEFAULT 0,       -- comments.id of the conversation's first post; 0 = all of it
  state    INTEGER NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (user_id, target, post)
);
CREATE INDEX IF NOT EXISTS follows_target ON follows(target, post);
-- One row per person per thing that happened. key names what happened, so writing it twice does
-- nothing; rows with the same grp show as one ("posted 3 comments", or
-- what is new in one conversation). Pointers only: the text is
-- read when shown. Deleted with the comment, the manuscript or the account.
CREATE TABLE IF NOT EXISTS notifications (
  id       INTEGER PRIMARY KEY,
  user_id  TEXT NOT NULL,                    -- whose notification: users.id
  key      TEXT NOT NULL,                    -- 'c:<comment>' | 'e:<event>' | 'a:<author_log>' | 's:<scan>:...' | 'q:<review request>:...' | 'r:<review request>:...'
  grp      TEXT NOT NULL,
  kind     TEXT NOT NULL,                    -- post | reply | reply_you | mention | state | version | withdrawn | scan | ask | author
  target   TEXT NOT NULL,
  post     INTEGER,                          -- the conversation's first post
  comment  INTEGER,                          -- the comment it is about
  actor    TEXT,                             -- users.id of who did it; NULL = the site, or not known
  data     TEXT,                             -- JSON: what else the line says (an Issue's new state, ...)
  at       TEXT NOT NULL,
  read_at  TEXT,
  UNIQUE (user_id, key)
);
CREATE INDEX IF NOT EXISTS notifications_at ON notifications(user_id, at);
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications(user_id, grp) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS notifications_comment ON notifications(comment) WHERE comment IS NOT NULL;
-- How far notify.ts has read the event stream (from now on) and the authorship log (from its start,
-- so people who are already authors find what is on their papers; decisions are told from now on).
INSERT OR IGNORE INTO meta (key, value) SELECT 'notify_event', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM events;
INSERT OR IGNORE INTO meta (key, value) VALUES ('notify_author', '0');
INSERT OR IGNORE INTO meta (key, value) SELECT 'notify_decisions_after', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM author_log;
-- An account and the ones merged into it, looked up on every signed-in page view.
CREATE INDEX IF NOT EXISTS users_merged ON users(merged_into) WHERE merged_into IS NOT NULL;

-- comment search (2026-12): worker/src/commentsearch.ts. Run on an existing database with:
--   sed -n '/^-- comment search (2026-12)/,$p' db/schema.sql
-- (every statement can run twice). The titles and text of comments, for search: rowid = comments.id.
-- Its own copy of the text, kept in step by the triggers, so no code that writes a comment has to
-- remember it. Deleted and hidden comments stay in it (a deleted one with an empty body); search
-- reads comments.state. Each trigger is on one line: the tools that cut this file into statements
-- (scripts/dev-migrate.mjs, D1's exec) cut where a line ends with a semicolon.
CREATE VIRTUAL TABLE IF NOT EXISTS comments_fts USING fts5(title, body, tokenize='porter unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS comments_fts_insert AFTER INSERT ON comments BEGIN INSERT INTO comments_fts (rowid, title, body) VALUES (new.id, coalesce(new.title, ''), new.body); END;
CREATE TRIGGER IF NOT EXISTS comments_fts_update AFTER UPDATE OF title, body ON comments BEGIN DELETE FROM comments_fts WHERE rowid = old.id; INSERT INTO comments_fts (rowid, title, body) VALUES (new.id, coalesce(new.title, ''), new.body); END;
CREATE TRIGGER IF NOT EXISTS comments_fts_delete AFTER DELETE ON comments BEGIN DELETE FROM comments_fts WHERE rowid = old.id; END;
-- The comments from before the triggers.
INSERT INTO comments_fts (rowid, title, body) SELECT id, coalesce(title, ''), body FROM comments WHERE id NOT IN (SELECT rowid FROM comments_fts);

-- notification emails (2026-12): worker/src/notifymail.ts, docs/NOTIFICATIONS.md. Run once on an
-- existing database, before the code that needs it, with:
--   sed -n '/^-- notification emails (2026-12)/,$p' db/schema.sql
-- (the ALTERs fail with "duplicate column" if run twice).
-- When a notification was taken for an email: sent in one, or left out of it (too old, or of a kind
-- the person has turned off since). What was there before the emails never goes out.
ALTER TABLE notifications ADD COLUMN emailed_at TEXT;
UPDATE notifications SET emailed_at = at WHERE emailed_at IS NULL;
-- A person's choices (Settings, Notifications). email_skip is about all notifications, not only emails.
ALTER TABLE users ADD COLUMN email_off_at TEXT;    -- set while they want none
ALTER TABLE users ADD COLUMN email_every INTEGER;  -- minutes after an email before the next; NULL = a day, 0 = none
ALTER TABLE users ADD COLUMN email_skip TEXT;      -- kinds of notification they turned off, space-separated: you | papers | following | bots | asks
ALTER TABLE users ADD COLUMN email_to TEXT;        -- which of their log-in methods' emails; NULL = the first one's
ALTER TABLE users ADD COLUMN email_sent_at TEXT;   -- when their last email went out
ALTER TABLE users ADD COLUMN email_key TEXT;       -- in the links of their emails: turns the emails off, no log-in needed
CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users(email_key) WHERE email_key IS NOT NULL;

-- every notification is emailed (2026-12): the end of a scan too. Run on an existing database, before
-- the code that needs it, with:
--   sed -n '/^-- every notification is emailed (2026-12)/,$p' db/schema.sql
-- (every statement can run twice). The scans that ended before this never go out.
UPDATE notifications SET emailed_at = at WHERE kind = 'scan' AND emailed_at IS NULL;
CREATE INDEX IF NOT EXISTS notifications_pending ON notifications(user_id, at) WHERE read_at IS NULL AND emailed_at IS NULL;
DROP INDEX IF EXISTS notifications_to_email;

-- conference lists (2026-12): pipeline/venues.py fills it, bot profiles show it (worker/src/venues.ts).
-- Run on an existing database with:
--   sed -n '/^-- conference lists (2026-12)/,$p' db/schema.sql
-- (idempotent).
CREATE TABLE IF NOT EXISTS venue_papers (
  venue     TEXT NOT NULL,                   -- 'crypto-2025'
  doi       TEXT NOT NULL,                   -- the proceedings chapter's, lower case
  title     TEXT NOT NULL,                   -- as published
  authors   TEXT NOT NULL,                   -- JSON array of names, as published
  paper_id  TEXT,                            -- its ePrint paper, or NULL when none was found
  PRIMARY KEY (venue, doi)
);
CREATE INDEX IF NOT EXISTS venue_papers_paper ON venue_papers(paper_id);

-- browser reports (2026-12): what breaks in visitors' browsers (worker/src/browserreports.ts). Run on
-- an existing database, before the code that needs it, with:
--   sed -n '/^-- browser reports (2026-12)/,$p' db/schema.sql
-- (idempotent). A visitor's latest report of a problem; deleted after 30 days.
CREATE TABLE IF NOT EXISTS browser_reports (
  problem    TEXT NOT NULL,                  -- 'blocked form-action /auth/github' | 'script /static/app.js:7'
  visitor    TEXT NOT NULL,                  -- salted hash of the IP
  at         TEXT NOT NULL,
  page       TEXT NOT NULL,                  -- path only
  browser    TEXT NOT NULL,                  -- user-agent
  detail     TEXT NOT NULL,                  -- a script error's message, in this browser's words; else ''
  emailed_at TEXT,                           -- when the problem was logged as an error (until 2026-12-22: emailed)
  PRIMARY KEY (problem, visitor)
);
CREATE INDEX IF NOT EXISTS browser_reports_at ON browser_reports(at);

-- Semantic Scholar citation snapshots (pipeline/citations.py). On an existing database run:
--   sed -n '/^-- Semantic Scholar citation snapshots/,/^-- End citation snapshots/p' db/schema.sql
-- One observation per matched ePrint paper and UTC week, including unchanged counts and zeroes.
CREATE TABLE IF NOT EXISTS citation_snapshots (
  paper_id        TEXT NOT NULL,              -- papers.id
  week            TEXT NOT NULL,              -- Monday, YYYY-MM-DD
  s2_id           TEXT NOT NULL,              -- Semantic Scholar paperId at the time
  citation_count  INTEGER NOT NULL CHECK (citation_count >= 0),
  matched_by      TEXT NOT NULL CHECK (matched_by IN ('doi', 'title_author')),
  fetched_at      TEXT NOT NULL,              -- UTC, ISO 8601
  PRIMARY KEY (paper_id, week)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS citation_snapshots_week ON citation_snapshots(week);
-- End citation snapshots

-- Internal paper references (pipeline/references.py). On an existing database run:
--   sed -n '/^-- Internal paper references/,/^-- End arXiv references/p' db/schema.sql
-- Keep the source PDF identity once, including for bibliographies with no matches.
CREATE TABLE IF NOT EXISTS reference_sources (
  paper_id     TEXT PRIMARY KEY,
  pdf_sha256   TEXT NOT NULL,
  extracted_at TEXT NOT NULL,
  indexed_at   TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS paper_references (
  citing_id TEXT NOT NULL,
  cited_id  TEXT NOT NULL,
  CHECK (citing_id <> cited_id),
  PRIMARY KEY (citing_id, cited_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS paper_references_cited ON paper_references(cited_id, citing_id);
-- End paper references

-- arXiv references. An ePrint cross-listing shares the native row and its reverse link.
CREATE TABLE IF NOT EXISTS arxiv_references (
  citing_id TEXT NOT NULL,
  arxiv_id  TEXT NOT NULL,
  eprint_id TEXT,
  title     TEXT NOT NULL,
  authors   TEXT NOT NULL,
  by_id     INTEGER NOT NULL,
  PRIMARY KEY (citing_id, arxiv_id),
  UNIQUE (citing_id, eprint_id)
) WITHOUT ROWID;
-- End arXiv references

-- bot owners (2026-12): worker/src/bots.ts, docs/ACCOUNTS.md "Bot accounts". Run on an existing database,
-- before the code that needs it, with:
--   sed -n '/^-- bot owners (2026-12)/,$p' db/schema.sql
-- (the ALTERs fail with "duplicate column" if run twice; the CREATEs are idempotent).
ALTER TABLE users ADD COLUMN bot_owner TEXT;     -- a bot's: users.id of the account that runs it; NULL = only the maintainers
ALTER TABLE users ADD COLUMN bot_draft INTEGER;  -- not used any more (drafts were removed 2026-12-22): always NULL
ALTER TABLE users ADD COLUMN bot_limit INTEGER;  -- set = the account is an organization, which may own this many bots
-- The people an organization adds, who manage all of its bots, and the emailed one-use links that add them.
-- bot_id is the organization's users.id (a bot's own id is kept for people added to one bot: not used yet).
CREATE TABLE IF NOT EXISTS bot_admins (
  bot_id      TEXT NOT NULL,                 -- see above
  user_id     TEXT NOT NULL,                 -- users.id
  added_by    TEXT NOT NULL,                 -- who made the link
  created_at  TEXT NOT NULL,
  PRIMARY KEY (bot_id, user_id)
);
CREATE INDEX IF NOT EXISTS bot_admins_user ON bot_admins(user_id);
CREATE TABLE IF NOT EXISTS bot_invites (
  hash        TEXT PRIMARY KEY,              -- hex SHA-256 of the link's token
  bot_id      TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);
CREATE INDEX IF NOT EXISTS bot_invites_bot ON bot_invites(bot_id);
-- Who wrote a comment posted by hand as an organization or its bot (user_id is that account). Only maintainers see it.
ALTER TABLE comments ADD COLUMN posted_by TEXT;

-- invites by email (2026-12): worker/src/bots.ts. Run on an existing database, before the code that needs
-- it, with:
--   sed -n '/^-- invites by email (2026-12)/,$p' db/schema.sql
-- (fails with "duplicate column" if run twice).
ALTER TABLE bot_invites ADD COLUMN email TEXT;  -- who it was sent to, lower case: only an account with it can use the link. Cleared when used or cancelled

-- named bot keys (2026-12): worker/src/bots.ts. Run on an existing database, before the code that needs
-- it, with:
--   sed -n '/^-- named bot keys (2026-12)/,$p' db/schema.sql
-- (fails with "duplicate column" if run twice).
ALTER TABLE api_tokens ADD COLUMN name TEXT;  -- a bot's lasting key, as its manager named it; null for every other token

-- retired bots (2026-12): worker/src/bots.ts. Run on an existing database, before the code that needs
-- it, with:
--   sed -n '/^-- retired bots (2026-12)/,$p' db/schema.sql
-- (fails with "duplicate column" if run twice).
ALTER TABLE users ADD COLUMN bot_retired_at TEXT;  -- when those who manage the bot retired it: its page and comments stay, and it does nothing more

-- review requests (2026-12): worker/src/requests.ts. Run on an existing database, before the code that needs
-- it, with:
--   sed -n '/^-- review requests (2026-12)/,$p' db/schema.sql
-- (every statement is idempotent).
-- Who asked a bot that takes no runs itself to review a paper: one row per person, bot and paper. Who asked is
-- never shown, and never sent to anyone; the bot's people see how many.
CREATE TABLE IF NOT EXISTS review_requests (
  id            INTEGER PRIMARY KEY,
  bot_id        TEXT NOT NULL,               -- users.id ('bot-<handle>')
  target        TEXT NOT NULL,               -- '2024/123' (ePrint paper) or '2026-11-15/3' (manuscript)
  user_id       TEXT,                        -- users.id of who asked; null once that account is deleted
  requested_at  TEXT NOT NULL,
  closed        TEXT,                        -- null while open | done (the bot read it) | ignored (its people said so)
  closed_at     TEXT,
  UNIQUE (user_id, bot_id, target)
);
CREATE INDEX IF NOT EXISTS review_requests_open ON review_requests(bot_id, target) WHERE closed IS NULL;
