import { type Env } from "./db";

// Belt-and-braces alarms for what runs outside the site and would stop in silence. The Worker cron
// emails the maintainer about each, at most once per `resendEvery`.
//
// The metadata harvest runs on GitHub Actions (.github/workflows/harvest.yml,
// pipeline/harvest_remote.py), which writes meta.harvest_last_ok after every successful run (every
// 8 h). Missing or older than STALE_AFTER is stale.
//
// The checks that look for trouble (TOOLS) are seen when they open the homepage: each names itself in
// its user-agent. Anyone could send that name; it only delays an alarm.

const HOUR = 3600_000;
const STALE_AFTER = 26 * HOUR;
const RESEND_EVERY = 24 * HOUR;

const TOOLS = [
  {
    ua: /^open-cryptology-site-check\//,
    seen: "site_check_seen",
    staleAfter: 12 * HOUR,
    subject: "The hourly site check has stopped",
    lines: (repo: string) => [
      "It uses the site in real browsers and tells you when something is broken. Until it runs again, nobody will.",
      "",
      `See why: ${repo}/actions/workflows/site-check.yml`,
      "GitHub turns scheduled workflows off after 60 days without repository activity.",
    ],
  },
  {
    ua: /^open-cryptology-health\//,
    seen: "health_check_seen",
    staleAfter: 50 * HOUR,
    subject: "The agent that watches the site has stopped",
    lines: () => [
      "It reads the logs every morning and writes to you only when something needs you, so its silence now means nothing.",
      "",
      'See why: https://claude.ai/code/routines ("Open Cryptology watcher")',
    ],
  },
];

/** Notes that one of TOOLS opened the homepage. `line` is the request's log line. */
export async function noteTool(env: Env, line: Record<string, unknown>, now = Date.now()): Promise<void> {
  if (line.client !== "site" || line.path !== "/") return;
  const tool = TOOLS.find((t) => t.ua.test(String(line.ua)));
  if (!tool) return;
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE meta.value < ?3")
    .bind(tool.seen, new Date(now).toISOString(), new Date(now - HOUR / 4).toISOString())
    .run();
}

/** Emails the maintainer unless `key` says it did within `resendEvery`. True if it sent one. */
async function emailOnce(env: Env, now: number, key: string, resendEvery: number, subject: string, lines: string[]): Promise<boolean> {
  const last = await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(key).first<string>("value");
  if (last && now - Date.parse(last) < resendEvery) return false;
  if (!env.MAILER || !env.CONTACT_TO || !env.CONTACT_FROM) {
    console.error(`${subject}, but MAILER/CONTACT_TO/CONTACT_FROM are not configured`);
    return false;
  }
  // Claim the slot atomically, so overlapping cron runs send one email between them.
  const claim = await env.DB.prepare(
    `INSERT INTO meta (key, value) VALUES (?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value IS ?3`,
  )
    .bind(key, new Date(now).toISOString(), last)
    .run();
  if (!claim.meta.changes) return false;
  try {
    await env.MAILER.send({
      from: { name: `${env.SITE_NAME} monitor`, email: env.CONTACT_FROM },
      to: env.CONTACT_TO,
      subject: `[${env.SITE_NAME}] ${subject}`,
      text: [...lines, "", `You'll get at most one of these emails every ${resendEvery / HOUR} hours.`].join("\n"),
    });
  } catch (e) {
    // Give the slot back so the next cron run tries again.
    await env.DB.prepare("UPDATE meta SET value = ?2 WHERE key = ?1").bind(key, last ?? "").run();
    throw e;
  }
  return true;
}

const repoUrl = (env: Env): string => env.REPO_URL.replace(/\/$/, "");

export async function checkHarvestStaleness(env: Env, now = Date.now()): Promise<Record<string, unknown>> {
  const rows = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN (?1, ?2)")
    .bind("harvest_last_ok", "harvest_last_run")
    .all<{ key: string; value: string }>();
  const meta = Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));
  const lastOk = meta.harvest_last_ok ? Date.parse(meta.harvest_last_ok) : NaN;
  if (Number.isFinite(lastOk) && now - lastOk <= STALE_AFTER) return { stale: false, lastOk: meta.harvest_last_ok };

  const age = Number.isFinite(lastOk) ? `${Math.round((now - lastOk) / HOUR)} hours ago` : "never recorded";
  const alerted = await emailOnce(env, now, "harvest_stale_alert_at", RESEND_EVERY, "Metadata harvest is stale", [
    `The last successful ePrint metadata harvest was ${age}` + (meta.harvest_last_ok ? ` (${meta.harvest_last_ok}).` : "."),
    "New and updated ePrint papers are not reaching the site.",
    "",
    `Last run: ${meta.harvest_last_run ?? "(none recorded)"}`,
    "",
    `Check the "Metadata harvest" workflow: ${repoUrl(env)}/actions/workflows/harvest.yml`,
    "Common causes: the CLOUDFLARE_API_TOKEN repository secret is missing or expired, ePrint is",
    "blocking the GitHub runners, or scheduled workflows were disabled (GitHub turns them off",
    "after 60 days without repository activity).",
  ]);
  return { stale: true, alerted };
}

/** Which of TOOLS haven't been seen for too long; emails about each, once a week. */
export async function checkTools(env: Env, now = Date.now()): Promise<string[]> {
  const stopped: string[] = [];
  for (const t of TOOLS) {
    // Never seen: counts from the first time we look.
    await env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?1, ?2)").bind(t.seen, new Date(now).toISOString()).run();
    const seen = (await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(t.seen).first<string>("value"))!;
    if (now - Date.parse(seen) <= t.staleAfter) continue;
    stopped.push(t.seen);
    const age = Math.round((now - Date.parse(seen)) / HOUR);
    await emailOnce(env, now, `${t.seen}_alert_at`, 7 * 24 * HOUR, t.subject, [`It last ran ${age} hours ago.`, ...t.lines(repoUrl(env))]);
  }
  return stopped;
}
