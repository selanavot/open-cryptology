# Notifications

The bell in the navbar, `/notifications`, and the Follow buttons on papers, manuscripts and
conversations, and emails. Code: `worker/src/follows.ts` (what people follow, the button),
`notify.ts` (writes the notifications), `notifications.ts` (pages and routes), `notifymail.ts` (the
email), `setupNotifications` in `app.js`. Tables: the `notifications` and `notification emails`
sections of `db/schema.sql`. Tests: `worker/test/notifications.test.ts`, `notifymail.test.ts`.

## Following

- A person can follow a paper or manuscript, or one conversation on it (a top-level comment and its
  replies). A conversation goes with its paper unless they chose for that one.
- Without asking, people follow the papers they are authors of ([AUTHORSHIP.md](AUTHORSHIP.md)), the
  manuscripts they uploaded, and the conversations they write in. They can unfollow any of them.
- Who follows what is private, and so is how many people follow a paper.

## Who hears of what

| What happened | Who |
|---|---|
| A new post on a paper | its followers |
| A reply; an Issue closed or reopened | the conversation's followers, and whoever was answered |
| An @mention | the person, even in a conversation they unfollowed |
| A new version, a PDF added, a withdrawal | the paper's followers, but not its authors |
| A scan or review they asked for ended | the person |
| A paper's first open request for a review by a bot that takes no requests itself | its organization, and everyone in it |
| A maintainer decided their authorship request, or a manuscript named them | the person |

Nobody is notified of their own doing, and bots have no notifications. Votes, edits and deletions
notify nobody; a deleted or hidden comment takes its notifications with it (restoring a hidden one doesn't bring them
back). Uploads are anonymous, so someone who uploads a PDF to a paper they follow hears of it too. Everything
that happens in one conversation shows as one entry, and opening it marks all of it read. A bot's posts
on one paper on one day show as one entry too, as they come in bursts. Someone newly linked to a paper finds its earlier posts among
their notifications. A notification is read when the person opens it, and also once they have seen what it is about on
the paper's page: a comment when its first line has been on screen, a scan's result or a new version
when the page shows it.

What to hear about is a switch each in the settings (`/account/notifications`): what is said to the
person, their papers, what they follow, whether to include what bots do, and, for people who manage
bots, review requests for them. One that is off makes no
notification at all, so the bell and the emails always show the same (`wants()` in `notify.ts`; kept
in `users.email_skip`). How their scan or authorship request ended they always hear. Turned on again,
it starts from then.

## Emails

- Something new is emailed within minutes (it waits five, so a burst is one email and what the person
  is looking at is read first). After an email the person gets no other for a while: a day, unless
  they choose right away, an hour or a week on `/account/notifications`. When that is over, an email goes only if
  something is still unread; after that, the next new thing is emailed within minutes again.
- It is as plain as an email gets (links and line breaks, no styling). It opens by saying what it
  is ("New for you on Open Cryptology:"), then has one entry each: what happened, which is the link
  ("Bob posted a comment: “Title”", "Eve replied in “Title”"), the paper ("Your paper" when it is
  theirs), and how much else is new in that conversation. Not the comments' text. What is said to
  the person (a mention, a reply to them) comes first and makes the subject. Under a rule: why they
  get it, a link to all notifications, and one to turn the emails off or change them.
- Everyone with an email on a log-in method gets them until they turn them off: on `/account/notifications`, or with
  the link in the email, which needs no log-in. Mail apps' own unsubscribe button works too
  (RFC 8058). Without an address, `/account/notifications`, `/notifications` and the bell's panel offer to connect
  Google, and the bell has a red dot until its panel has been opened once.
- They go to the address of the person's log-in method. Only an account whose log-in methods have
  different addresses gets to pick one (the first method's until then).
- Every notification is emailed; the only choices about emails are on or off, and how often. Earlier
  posts that fill a new author's bell are not: only what happens from then on is news.
- Links go to `/notifications/<id>`, which marks the entry read. Each carries the person's key
  (`users.email_key`), so they also lead on when signed out, marking nothing. The key does only that
  and the on/off switch. Opening the switch's link changes nothing until its button is pressed, as
  some mail systems open every link.

`sendDue()` runs every five minutes (its own cron). Notifications are taken (`emailed_at`) before the
email is sent, so none goes out twice; after a passing failure they are given back, and after three
in a row the run stops. Nothing older than eight days is emailed. Cloudflare stops sending to
addresses that bounce or report us as spam. The sender is `NOTIFY_FROM` in `wrangler.jsonc`: without
it nothing is sent, so removing it and deploying stops all emails.

## How it is written

`fanOut()` reads the event stream ([EVENTS.md](EVENTS.md)) and the authorship log from where it left
off (`meta`: `notify_event`, `notify_author`) and writes one row per person per thing. It runs in the
background after every request that changed something, and every hour for what the metadata harvest
adds. Each row has a key naming what happened, unique per person, so overlapping runs write nothing
twice. Rows are pointers: titles and names are read when shown.

Pages are cached for everyone, so they carry no one's state: the server renders each Follow button as
not followed, and `app.js` asks `/notifications/state` for the person's own. Without JavaScript the
buttons are plain forms.
