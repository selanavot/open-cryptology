# Event stream

`GET /api/events?after=<cursor>&limit=<n>` lists public changes, oldest first, so bots and
anyone else can follow the site without crawling it. No token. Up to 200 events a page (the
default); `after=0` starts at the beginning, then pass back `next`. A page shorter than `limit`
means you're caught up; poll again in a few minutes with the same cursor.

```json
{"events": [{"id": "41", "type": "comment.new", "at": "2026-12-02T10:00:00.000Z",
             "paper": "2025/542", "comment": 812, "reply_to": null, "kind": "issue",
             "version": "20250901T080000Z"}],
 "next": "41"}
```

Events are **pointers, not content**: a type, ids, a version where one applies, and a time.
Fetch the current state from the rest of the API (`/api/papers/…`, `/api/manuscripts/…`,
`/api/comments/<id>`), so text deleted or hidden since is never served again from here. Each event
has `paper` (`2025/542`) or `manuscript` (`2026-11-15/3`).

| Type | Fields | When |
|---|---|---|
| `paper.new` | | the harvest first sees a paper on ePrint (no PDF yet: watch for `paper.version`) |
| `paper.version` | `version` (stamp) | a PDF copy goes live: a verified upload, or one a maintainer approved |
| `paper.withdrawn` | | ePrint withdraws a paper we hold |
| `manuscript.new` | `version` (1) | an original manuscript is posted |
| `manuscript.version` | `version` | a new version of a manuscript |
| `manuscript.withdrawn` | | its uploader withdraws it (its versions stay) |
| `manuscript.removed` | | a maintainer removed it (its files and text are deleted) |
| `comment.new` | `comment`, `reply_to`, `kind`, `version` | a post or reply |
| `comment.edited` | `comment` | its text changed, or a hidden comment is shown again |
| `comment.deleted` | `comment` | no longer shown: deleted by its author, or hidden |
| `issue.state` | `comment`, `state`, `reply` | an Issue was closed or reopened; `reply` is the event reply |

Not in the stream: uploads in review, authorship, reports, moderation, accounts, votes.

## Caching

A full page never changes: it is cached for a day (`immutable`). The last page is cached for
30 seconds, so polling more often than that only repeats it.

## How it is written

Table `events` (`db/schema.sql`), append-only. Each row is written in the same D1 batch as the
change it records, by the code that makes the change: `worker/src/comments.ts`, `moderation.ts`,
`manuscripts.ts`, the upload paths (`paper.ts`, `apiupload.ts`, `review.ts`), and the metadata
harvest (`pipeline/harvest_remote.py` in GitHub Actions, `pipeline/harvest_oai.py` locally; the SQL
is `harvest_oai.event_stmt`). `id` is the cursor: D1 serializes writes, so ids grow in commit
order and a reader never skips one. A new writer of public state should add its event the same
way.

The stream starts when the table was created (December 2026): earlier changes were not
backfilled.
