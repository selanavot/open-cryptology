// The hourly job publishes the three lists together. Page views only read the selected
// list, never sort an entire release or fetch years of snapshots for each result.
import type { Env } from "./db";
import { isoDay } from "./reads";

export const RANK_LIMIT = 50;
const PREFIX = "citation_ranks:";
const MODES = ["trending", "cited", "year"] as const;
export type CitationMode = typeof MODES[number];

interface RankedPaper {
  id: string;
  points: [day: number, total: number][];
}

export interface CitationRanks {
  year: number;
  from: string;
  to: string;
  papers: RankedPaper[];
}

export async function citationRanks(env: Env, mode: CitationMode): Promise<CitationRanks | null> {
  const data = await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(PREFIX + mode).first<string>("value");
  return data ? JSON.parse(data) : null;
}

// 13 weekly observations span 12 intervals. Require both endpoints on the same
// Semantic Scholar record, even when the series is sparse or the match changed.
async function rank(env: Env, mode: CitationMode, week: string, year: number): Promise<CitationRanks> {
  const trend = mode === "trending";
  const score = trend ? "c.citation_count - b.citation_count" : "c.citation_count";
  const baseline = trend ? `CROSS JOIN citation_snapshots b
    ON b.paper_id = c.paper_id AND b.week = date(?1, '-84 days') AND b.s2_id = c.s2_id` : "";
  // Start with the indexed week, then look up the history of just the winners by primary key.
  const points = await env.DB.prepare(
    `WITH winners AS MATERIALIZED (
       SELECT c.paper_id, c.s2_id, ${score} AS score
       FROM citation_snapshots c ${baseline}
       CROSS JOIN papers p ON p.id = c.paper_id
       WHERE c.week = ?1 AND p.withdrawn = 0 AND ${score} > 0 ${mode === "year" ? "AND p.year = ?3" : ""}
       ORDER BY score DESC, c.paper_id LIMIT ?2
     )
     SELECT w.paper_id, unixepoch(s.week) / 86400, s.citation_count, substr(s.fetched_at, 1, 10)
     FROM winners w CROSS JOIN citation_snapshots s ON s.paper_id = w.paper_id AND s.s2_id = w.s2_id
     WHERE s.week <= ?1 ${trend ? "AND s.week >= date(?1, '-84 days')" : ""}
     ORDER BY w.score DESC, w.paper_id, s.week`,
  ).bind(week, RANK_LIMIT, ...(mode === "year" ? [year] : [])).raw<[string, number, number, string]>();
  const papers: RankedPaper[] = [];
  let from = "", to = "";
  for (const [id, index, total, date] of points) {
    if (papers.at(-1)?.id !== id) {
      papers.push({ id, points: [] });
      if (!from || date < from) from = date;
    }
    if (date > to) to = date;
    papers.at(-1)!.points.push([index, total]);
  }
  return { from, to, year, papers };
}

/** Rebuild on a new successful weekly run, and daily for backfills, withdrawals and New Year.
 *  One transactional publish keeps the previous rankings intact if any query fails. */
export async function refreshCitationRanks(env: Env, now = Date.now()): Promise<boolean> {
  const state = await env.DB.prepare(
    `SELECT max(week) AS week,
        (SELECT value FROM meta WHERE key = 'citations_last_run') AS sync,
        (SELECT value FROM meta WHERE key = ?1) AS saved FROM citation_snapshots`,
  ).bind(PREFIX + "version").first<{ week: string | null; sync: string | null; saved: string | null }>();
  if (!state?.week) return false;
  const version = JSON.stringify([isoDay(0, now), state.week, state.sync]);
  if (state.saved === version) return false;
  const save = (name: string, data: string) => env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)").bind(PREFIX + name, data);
  const writes = [save("version", version)];
  for (const mode of MODES) {
    const result = await rank(env, mode, state.week, new Date(now).getUTCFullYear());
    writes.push(save(mode, JSON.stringify(result)));
  }
  await env.DB.batch(writes);
  return true;
}
