import { type Env } from "./db";

// Belt-and-braces alarm for the metadata harvest. The harvest runs on GitHub Actions
// (.github/workflows/harvest.yml, pipeline/harvest_remote.py), which writes meta.harvest_last_ok
// after every successful run (every 8 h). If that is missing or older than STALE_AFTER, the
// Worker cron emails the maintainer, at most once per RESEND_EVERY. While the harvest is not yet
// stale, a run that failed (and recorded its error in meta.harvest_last_run) gets one email of its
// own; once it is stale, the staleness email covers further failures.

const STALE_AFTER = 26 * 3600_000;
const RESEND_EVERY = 24 * 3600_000;
const LAST_ALERT_KEY = "harvest_stale_alert_at";
/** The `at` of the last failed run we emailed about. */
const FAILED_ALERT_KEY = "harvest_failed_alert_for";

export async function checkHarvestStaleness(env: Env): Promise<Record<string, unknown>> {
  const rows = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN (?1, ?2, ?3, ?4)")
    .bind("harvest_last_ok", "harvest_last_run", LAST_ALERT_KEY, FAILED_ALERT_KEY)
    .all<{ key: string; value: string }>();
  const meta = Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));
  const now = Date.now();
  const lastOk = meta.harvest_last_ok ? Date.parse(meta.harvest_last_ok) : NaN;
  if (Number.isFinite(lastOk) && now - lastOk <= STALE_AFTER) {
    return { stale: false, lastOk: meta.harvest_last_ok, ...(await alertFailedRun(env, meta)) };
  }

  const lastAlert = meta[LAST_ALERT_KEY] ?? null;
  if (lastAlert && now - Date.parse(lastAlert) < RESEND_EVERY) return { stale: true, alerted: false, lastAlert };
  if (!env.MAILER || !env.CONTACT_TO || !env.CONTACT_FROM) {
    console.error("metadata harvest is stale but MAILER/CONTACT_TO/CONTACT_FROM are not configured");
    return { stale: true, alerted: false, reason: "mail not configured" };
  }
  // Claim the slot atomically, so overlapping cron runs send one email between them.
  const claim = await env.DB.prepare(
    `INSERT INTO meta (key, value) VALUES (?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value IS ?3`,
  )
    .bind(LAST_ALERT_KEY, new Date(now).toISOString(), lastAlert)
    .run();
  if (!claim.meta.changes) return { stale: true, alerted: false };

  const age = Number.isFinite(lastOk) ? `${Math.round((now - lastOk) / 3600_000)} hours ago` : "never recorded";
  const repo = env.REPO_URL.replace(/\/$/, "");
  try {
    await env.MAILER.send({
      from: { name: `${env.SITE_NAME} monitor`, email: env.CONTACT_FROM },
      to: env.CONTACT_TO,
      subject: `[${env.SITE_NAME}] Metadata harvest is stale`,
      text: [
        `The last successful ePrint metadata harvest was ${age}` +
          (meta.harvest_last_ok ? ` (${meta.harvest_last_ok}).` : "."),
        "New and updated ePrint papers are not reaching the site.",
        "",
        `Last run: ${meta.harvest_last_run ?? "(none recorded)"}`,
        "",
        `Check the "Metadata harvest" workflow: ${repo}/actions/workflows/harvest.yml`,
        "Common causes: the CLOUDFLARE_API_TOKEN repository secret is missing or expired, ePrint is",
        "blocking the GitHub runners, or scheduled workflows were disabled (GitHub turns them off",
        "after 60 days without repository activity).",
        "",
        `You'll get at most one of these emails every ${RESEND_EVERY / 3600_000} hours.`,
      ].join("\n"),
    });
  } catch (e) {
    // Give the slot back so the next cron run tries again.
    await env.DB.prepare("UPDATE meta SET value = ?2 WHERE key = ?1").bind(LAST_ALERT_KEY, lastAlert ?? "").run();
    throw e;
  }
  return { stale: true, alerted: true };
}

/** One email per failed harvest run (identified by its `at`). */
async function alertFailedRun(env: Env, meta: Record<string, string>): Promise<Record<string, unknown>> {
  let run: { at?: string; status?: string };
  try {
    run = JSON.parse(meta.harvest_last_run ?? "{}");
  } catch {
    return {};
  }
  if (!run.at || !String(run.status ?? "").startsWith("error")) return {};
  const done = meta[FAILED_ALERT_KEY] ?? null;
  if (done === run.at) return { failed: run.at, alerted: false };
  if (!env.MAILER || !env.CONTACT_TO || !env.CONTACT_FROM) {
    console.error("metadata harvest failed but MAILER/CONTACT_TO/CONTACT_FROM are not configured");
    return { failed: run.at, alerted: false, reason: "mail not configured" };
  }
  const claim = await env.DB.prepare(
    `INSERT INTO meta (key, value) VALUES (?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value IS ?3`,
  )
    .bind(FAILED_ALERT_KEY, run.at, done)
    .run();
  if (!claim.meta.changes) return { failed: run.at, alerted: false };

  const repo = env.REPO_URL.replace(/\/$/, "");
  try {
    await env.MAILER.send({
      from: { name: `${env.SITE_NAME} monitor`, email: env.CONTACT_FROM },
      to: env.CONTACT_TO,
      subject: `[${env.SITE_NAME}] Metadata harvest failed`,
      text: [
        `The ePrint metadata harvest that started at ${run.at} failed:`,
        "",
        String(run.status),
        "",
        `Last successful harvest: ${meta.harvest_last_ok ?? "(none recorded)"}.`,
        "The next scheduled run (every 8 hours) re-reads the last 30 days, so one failure loses nothing.",
        "",
        `Runs: ${repo}/actions/workflows/harvest.yml`,
      ].join("\n"),
    });
  } catch (e) {
    await env.DB.prepare("UPDATE meta SET value = ?2 WHERE key = ?1").bind(FAILED_ALERT_KEY, done ?? "").run();
    throw e;
  }
  return { failed: run.at, alerted: true };
}
