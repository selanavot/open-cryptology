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
So we don't review ORCID claims before they link: a name match is enough, and the maintainer hears
about the ones nobody else backs.

## How an account becomes an author

1. **ORCID** (`via = 'orcid-work'` or `'orcid-name'`). The account signed in with ORCID, and the
   record's name matches one of the paper's authors in ePrint's metadata. Papers the record lists
   (by ePrint URL or title) link on their own at sign-in and whenever the record is re-read
   (`orcid-work`); any other paper links when the person claims it, on its claim page or at
   `/account/papers` (`orcid-name`).

   Anyone can make an ORCID record with any name, so these are checked afterwards. A record is
   **vouched for** if a publisher or university put at least one of our papers on it under a matching
   name (the work's source is Crossref, DataCite or an institution's repository). Works the person
   added themselves, or picked through a search tool (Scopus, Crossref Metadata Search, Web of
   Science, The Lens…, listed in `authormatch.ts`), are their own claim and never vouch. Links on a
   record nobody vouches for are emailed to the maintainer, with where to remove each
   (`emailUnvouchedLinks`, every hour, when there are new ones).
2. **Manuscript iDs** (`via = 'manuscript-orcid'`). The uploader of an original manuscript gave an
   author's ORCID iD; whoever signs in with that iD is linked to that author, as on ePrint, if the
   iD's ORCID record goes by that author's name (so an uploader can't put their own iD on someone
   else's name).
3. **The uploader** (`via = 'uploader'`) of an original manuscript is always its author, from the
   moment it is posted, whoever the author list names: nothing to claim, and no way to take
   themselves off. If one listed name is the account's, that name links to their profile; otherwise
   they can say which author they are (on `/<id>/authors/claim`), or leave it. `linkUploaders`, every
   hour, links any that were missed.
4. **A maintainer** (`via = 'maintainer'`) approved a request for one paper: from someone without
   ORCID, whose ORCID name doesn't match, or who claims an author someone else is linked as.

Nothing comes from PDFs: anyone can upload one. Names come only from ePrint's metadata.

Two rules apply to all of them: an author slot someone else is already linked as is only filled by a
maintainer, and a link a maintainer removed is only restored by a maintainer (a person's own removal
is undone only by their own check).

## Maintainers

`/review/authors` lists open requests with everything needed to check them: the account, every
sign-in with its name and **full email**, the person's note, and anyone already linked as that
author. Maintainers approve or decline requests, and look up a paper to remove a link. A removed
link stays removed, but the person can still claim other papers under that name: suspend the account
(`/review/users/<id>`) to stop an impostor. A new request emails the maintainer, at most every 15
minutes.

## The log

Every link, removal, request, decision, check and verification is a row in `author_log`, written in
the same D1 batch as the change: no link exists without the entry saying why. The log is
append-only, and for maintainers only.
