# Notifications

The bell in the navbar, `/notifications`, and the Follow buttons on papers, manuscripts and
conversations. In the app only; there are no emails yet. Code: `worker/src/follows.ts` (what people
follow, the button), `notify.ts` (writes the notifications), `notifications.ts` (pages and routes),
`setupNotifications` in `app.js`. Tables: the `notifications` section of `db/schema.sql`. Tests:
`worker/test/notifications.test.ts`.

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
| A scan they asked for ended | the person |
| A maintainer decided their authorship request, or a manuscript named them | the person |

Nobody is notified of their own doing, and bots have no notifications. Votes, edits and deletions
notify nobody; a deleted or hidden comment takes its notifications with it (restoring a hidden one doesn't bring them
back). Uploads are anonymous, so someone who uploads a PDF to a paper they follow hears of it too. Everything
that happens in one conversation shows as one entry, and opening it marks all of it read. A bot's posts
on one paper on one day show as one entry too, as they come in bursts. Someone newly linked to a paper finds its earlier posts among
their notifications. A scan's result is read once the person is on the paper's page and it shows there.

## How it is written

`fanOut()` reads the event stream ([EVENTS.md](EVENTS.md)) and the authorship log from where it left
off (`meta`: `notify_event`, `notify_author`) and writes one row per person per thing. It runs in the
background after every request that changed something, and every hour for what the metadata harvest
adds. Each row has a key naming what happened, unique per person, so overlapping runs write nothing
twice. Rows are pointers: titles and names are read when shown.

Pages are cached for everyone, so they carry no one's state: the server renders each Follow button as
not followed, and `app.js` asks `/notifications/state` for the person's own. Without JavaScript the
buttons are plain forms.
