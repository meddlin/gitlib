// The daily re-match (E5 step 3): stored SBOMs that are at a watched copy's default-branch tip or a tag now are matched
// again against the runner's newest OSV snapshots, so advisories published since show up on old commits without
// rescanning them. SBOMs only at commits no ref points at any more are left as they were.
//
// Each SBOM is re-matched about once a day: a pass is due once any of them was last tried more than a day ago, and it
// takes every one last tried more than `REMATCH_BATCH_MS` ago, so the runs gather into one batch a day.

import { randomBytes } from "node:crypto";
import { GitLibError } from "@gitlib/core";
import type { Actor, AppsecDatabase, RecordedRun, RecordingOutcome } from "../db/database.js";
import { rematchStoredSboms, type RematchSummary } from "../dependencies/matching.js";
import { copyLineages, readerOf, watchedCopies } from "../identities/read.js";
import type { ScanRunner } from "../scan-runner/client.js";
import { latestMatchAttempts, recordedRun, sbomsOfCommits, type ScanTrigger } from "./attempts.js";
import type { IssueSyncSummary } from "../issues/sorting.js";
import { imageSbomsAtCurrentRefs } from "../images/scan.js";
import { MATCH_JOB_ACTOR, refTargets, SCAN_LEASE_TTL_MS, sortIssuesAfterPass } from "./scan.js";

export const REMATCH_ACTOR: Actor = "job:rematch";
export const REMATCH_PASS_SOURCE = "gitlib re-match (SBOMs at current tips and tags)";
/** The lease subject that keeps two re-match passes (the schedule and the CLI) from running at once. */
export const REMATCH_LEASE = "rematch";

/** An SBOM is due for a re-match once its last match was tried this long ago. */
export const REMATCH_INTERVAL_MS = 24 * 60 * 60_000;
/** A pass that runs takes every SBOM last tried at least this long ago, so a day's re-matches run together. */
export const REMATCH_BATCH_MS = 18 * 60 * 60_000;

/** The run was refused because another re-match holds the lease. */
export class RematchBusyError extends GitLibError {}

/** Every stored SBOM at a watched copy's default-branch tip or a tag now, and of the base images they name, by content hash. */
export function sbomsAtCurrentRefs(db: AppsecDatabase): string[] {
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const commits = [...watchedCopies(read).keys()].filter((copy) => lineages.has(copy)).flatMap((copy) => refTargets(read, copy).map((target) => target.commit));
  return [...new Set([...[...sbomsOfCommits(db, commits).values()].map((observation) => observation.sbom), ...imageSbomsAtCurrentRefs(db)])].sort();
}

/** The SBOMs at current refs whose newest match attempt started more than `olderThanMs` ago, or never. */
export function staleSboms(db: AppsecDatabase, olderThanMs: number, sboms: readonly string[] = sbomsAtCurrentRefs(db)): string[] {
  const cutoff = db.now().getTime() - olderThanMs;
  const attempts = latestMatchAttempts(db, sboms);
  return sboms.filter((sbom) => {
    const attempt = attempts.get(sbom);
    return !attempt || Date.parse(attempt.startedAt) <= cutoff;
  });
}

export interface RematchPassOptions {
  trigger: ScanTrigger;
  /** `stale` (the schedule): SBOMs last tried more than REMATCH_BATCH_MS ago. `all`: every SBOM at a current ref. */
  scope?: "stale" | "all";
  signal?: AbortSignal;
}

export interface RematchPassSummary extends RematchSummary {
  passId: number;
  outcome: RecordingOutcome;
  /** The SBOMs the pass set out to match. */
  sboms: string[];
  /** What sorting the occurrences into issues at the end did (its own recording), or why it failed. */
  issues: IssueSyncSummary | { error: string };
}

/**
 * One re-match pass, recorded as a job: re-matches the SBOMs at current tips and tags (each its own `match` run, with
 * the snapshot it used), going on past a job that fails and stopping when the runner cannot be reached. Throws
 * `RematchBusyError` while another re-match runs.
 */
export async function runRematchPass(ctx: { db: AppsecDatabase; runner: ScanRunner }, options: RematchPassOptions): Promise<RematchPassSummary> {
  const { db } = ctx;
  const holder = `${REMATCH_ACTOR}:${process.pid}:${randomBytes(4).toString("hex")}`;
  const lease = db.acquireLease(REMATCH_LEASE, holder, SCAN_LEASE_TTL_MS);
  if (!lease.acquired) throw new RematchBusyError(`A re-match is already running (started ${lease.heldBy.takenAt}).`);
  const heartbeat = setInterval(() => {
    try {
      db.renewLease(REMATCH_LEASE, holder, SCAN_LEASE_TTL_MS);
    } catch {
      // Appsec switched off: the pass stops at its next write.
    }
  }, SCAN_LEASE_TTL_MS / 3);
  heartbeat.unref();

  try {
    const current = sbomsAtCurrentRefs(db);
    const sboms = options.scope === "all" ? current : staleSboms(db, REMATCH_BATCH_MS, current);
    const actor = options.trigger === "schedule" ? REMATCH_ACTOR : (`user:${options.trigger}` as Actor);
    const start = db.start({ kind: "job", actor, source: REMATCH_PASS_SOURCE, detail: { trigger: options.trigger, sboms: sboms.length } });
    let summary: RematchSummary;
    try {
      summary = await rematchStoredSboms(db, ctx.runner, {
        sboms,
        actor: options.trigger === "schedule" ? MATCH_JOB_ACTOR : actor,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      try {
        db.finish(start, "failed", { detail: { trigger: options.trigger, error: error instanceof Error ? error.message : String(error) } });
      } catch {
        // Appsec switched off meanwhile.
      }
      throw error;
    }
    const issues = sortIssuesAfterPass(ctx, "rematch");
    const outcome: RecordingOutcome =
      summary.failed.length === 0 ? "ok" : summary.runs.length > 0 ? "partial" : sboms.length === 0 ? "ok" : "failed";
    db.finish(start, outcome, {
      detail: {
        trigger: options.trigger,
        sboms: sboms.length,
        matched: summary.runs.length,
        failed: summary.failed.slice(0, 20),
        notAttempted: summary.notAttempted.length,
      },
    });
    return { ...summary, passId: start.id, outcome, sboms, issues };
  } finally {
    clearInterval(heartbeat);
    try {
      db.releaseLease(REMATCH_LEASE, holder);
    } catch {
      // The lease lapses on its own.
    }
  }
}

/** The newest re-match pass (finished or not), from its recordings. */
export function lastRematchPass(db: AppsecDatabase): RecordedRun | null {
  return newestJob(db, REMATCH_PASS_SOURCE, null);
}

/** Newest job run with `source`, optionally only those started by `trigger`. */
export function newestJob(db: AppsecDatabase, source: string, trigger: ScanTrigger | null, options: { finished?: boolean } = {}): RecordedRun | null {
  const run = db.read((conn) =>
    conn
      .prepare(
        `SELECT id FROM recording_runs
         WHERE kind = 'job' AND source = ? ${trigger === null ? "" : "AND json_extract(detail, '$.trigger') = ?"} ${options.finished ? "AND outcome IS NOT NULL" : ""}
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(...(trigger === null ? [source] : [source, trigger])) as { id: number } | undefined,
  );
  return run ? recordedRun(db, Number(run.id)) : null;
}
