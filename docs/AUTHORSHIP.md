# Authorship

Which accounts are authors of which papers (ePrint papers and original manuscripts). Code:
`worker/src/authors.ts` (links, requests, pages) and `worker/src/authormatch.ts` (matching ORCID
works to papers). Tables: the `authorship` section of `db/schema.sql`. Tests:
`worker/test/authors.test.ts`.

## What it is for, and what it is not

A link between an account and a paper is **a courtesy, not a proof of identity**. It is used for:

- the **Author badge** on that person's comments on the paper, and their name on the paper page
  linking to their public profile;
- later, **courtesy notices** to authors about discussion of their paper: closer to emailing the
  address an author put on the paper than to a confidential security disclosure. Nothing is
  embargoed, and nothing waits on an author's answer.

It must **not** be used for anything security-critical: granting access to data or controls,
deciding who receives confidential information, or vouching for someone outside the site. The
checks below make impersonation hard and visible, not impossible: an ORCID record can be made by
anyone, a publisher can carry a wrong iD, two researchers can share a name, and a maintainer can be
fooled. Mistakes are fixed after the fact (Report, removal), and every step is logged so they can be.

## How an account becomes an author

1. **ORCID** (`via = 'orcid-work'`). The account signed in with ORCID, the record lists the paper
   (by ePrint URL or title), the record's name matches one of the paper's authors in ePrint's
   metadata, and someone **vouches that the record is its owner's**:
   - a publisher or university put at least one of our papers on it under a matching name (the work's
     source is Crossref, DataCite or an institution's repository), or
   - a maintainer verified the record, on the person's request at `/authors/verify`.

   Once a record is vouched for, all its matching papers link, including those the person added by
   hand. Works the person added themselves, or picked through a search tool (Scopus, Crossref
   Metadata Search, Web of Science, The Lens…, listed in `authormatch.ts`), are their own claim and
   never vouch. Read at ORCID sign-in, when the person checks, and when a maintainer verifies.
2. **Manuscript iDs** (`via = 'manuscript-orcid'`). The uploader of an original manuscript gave an
   author's ORCID iD; whoever signs in with that iD is linked to that author, as on ePrint, if the
   iD's ORCID record goes by that author's name (so an uploader can't put their own iD on someone
   else's name).
3. **A maintainer** (`via = 'maintainer'`) approved a request for one paper, for papers that can't
   go on an ORCID record.

Nothing comes from PDFs: anyone can upload one. Names come only from ePrint's metadata.

Two rules apply to all of them: an author slot someone else is already linked as is only filled by a
maintainer, and a link a maintainer removed is only restored by a maintainer (a person's own removal
is undone only by their own check).

## Maintainers

`/review/authors` lists open requests with everything needed to check them: the account, every
sign-in with its name and **full email**, the person's note, the record's papers that would link,
and anyone already linked as that author. Maintainers verify or decline records, approve or decline
paper requests, remove links, and unverify records (links already made stay; remove them
separately). A new request emails the maintainer, at most every 15 minutes.

## The log

Every link, removal, request, decision, check and verification is a row in `author_log`, written in
the same D1 batch as the change: no link exists without the entry saying why. The log is
append-only. Each paper's `/<paper>/authors` page shows its links and removals publicly (how each
link was made, never notes or emails); everything else is for maintainers.
