// The scan schedule, modelled on core's DependabotScheduler: a timer looks at the clock every minute, and whether
// anything is due is read from what is recorded, so a restart or a second process (the CLI) cannot make work run twice
// or be skipped. It keeps nothing of its own but the back-off after a failure.
//
// What is due, in order:
// 1. a scan pass over every watched copy, every SCAN_INTERVAL_MS since the last scheduled pass that ran to its end;
// 2. otherwise a scan pass over copies watched since then that were never scanned, so a repo added to the watched list
//    is scanned within a minute instead of at the next pass;
// 3. otherwise a re-match of the SBOMs at current tips and tags whose last match was tried more than a day ago.
//
// The first tick after it starts also sorts into issues any occurrence that is not sorted yet (after an upgrade, say);
// every scan and re-match pass does the same at its end.
//
// With the appsec switch off a tick does nothing at all: it does not open appsec.db or reach the runner.

import { isGitLibError } from "@gitlib/core";
import { syncIssues } from "../issues/sorting.js";
import type { AppsecDatabase, RecordedRun } from "../db/database.js";
import { isLocalCopyKey, type LocalCopyKey } from "../identities/keys.js";
import { readerOf, watchedCopies } from "../identities/read.js";
import { attemptedCopies, recordedRun } from "./attempts.js";
import { REMATCH_INTERVAL_MS, RematchBusyError, runRematchPass, staleSboms } from "./rematch.js";
import { runScanPass, SCAN_PASS_SOURCE, type ScanContext, type ScanPassSummary } from "./scan.js";

/** A scheduled scan pass runs this long after the last one that ran to its end. */
export const SCAN_INTERVAL_MS = 6 * 60 * 60_000;
/** After a pass or re-match failed (the runner not answering), the schedule waits this long before trying again. */
export const SCAN_FAILURE_BACKOFF_MS = 30 * 60_000;
/** How often a started scheduler looks at the clock. */
export const SCAN_TICK_MS = 60_000;

/** What the scheduler needs from the app it runs in. */
export interface ScanSchedulerHost {
  /** The appsec switch, read at every tick. */
  enabled(): boolean;
  /** Whether appsec.db exists. Before it does nothing is watched, and the schedule must not be what creates it. */
  hasDatabase(): boolean;
  /** Opens what one tick's work needs. Called only while appsec is on. */
  context(): ScanContext;
  /** The identity sync a scheduled pass runs first. Default: the pass's own (`syncIdentities`). */
  sync?: (ctx: ScanContext, copies: readonly LocalCopyKey[] | undefined) => Promise<unknown>;
}

export type ScanTickOutcome =
  /** Appsec is off. */
  | "off"
  /** Nothing is due. */
  | "idle"
  /** The last tick's work is still running, or another process holds the re-match. */
  | "busy"
  /** Something is due but the last attempt failed a moment ago. */
  | "backoff"
  | "scanned"
  | "rematched"
  | "failed";

export interface ScanSchedulerState {
  lastAttemptAt: string | null;
  /** Why the last scheduled attempt failed, until one succeeds. */
  lastError: string | null;
  /** What the scheduler is doing now, or null. */
  running: "scan" | "rematch" | null;
}

/**
 * The newest scheduled pass over every watched copy that ran to its end without stopping early: what the interval
 * counts from. A pass over newly watched copies only does not count.
 */
export function lastCompletedScheduledPass(db: AppsecDatabase): RecordedRun | null {
  const id = db.read(
    (conn) =>
      conn
        .prepare(
          `SELECT id FROM recording_runs
           WHERE kind = 'job' AND source = ? AND json_extract(detail, '$.trigger') = 'schedule'
             AND json_extract(detail, '$.copies') IS NULL
             AND outcome IN ('ok', 'partial') AND json_extract(outcome_detail, '$.stopped') IS NULL
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(SCAN_PASS_SOURCE) as { id: number } | undefined,
  )?.id;
  return id === undefined ? null : recordedRun(db, Number(id));
}

/**
 * Which scan pass is due at `now`, if any: every watched copy (`copies` undefined) when the interval has passed since
 * the last completed scheduled pass, else the watched copies never scanned (minus `exclude`).
 */
export function scanDue(db: AppsecDatabase, now: Date, exclude: ReadonlySet<string> = new Set()): { copies: LocalCopyKey[] | undefined } | null {
  const watched = [...watchedCopies(readerOf(db)).keys()].filter(isLocalCopyKey);
  if (watched.length === 0) return null;
  const last = lastCompletedScheduledPass(db);
  if (!last || now.getTime() - Date.parse(last.startedAt) >= SCAN_INTERVAL_MS) return { copies: undefined };
  const attempted = attemptedCopies(db, watched);
  const fresh = watched.filter((copy) => !attempted.has(copy) && !exclude.has(copy));
  return fresh.length > 0 ? { copies: fresh } : null;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class ScanScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private retryAt = 0;
  private readonly status: ScanSchedulerState = { lastAttemptAt: null, lastError: null, running: null };
  /** New copies a pass was already started for, so one that stays unscanned (busy, say) waits for the next pass. */
  private readonly triedNew = new Set<string>();
  /** Whether this scheduler has sorted unsorted occurrences into issues since it started. */
  private sortedIssues = false;

  constructor(private readonly host: ScanSchedulerHost) {}

  get state(): ScanSchedulerState {
    return { ...this.status };
  }

  get started(): boolean {
    return this.timer !== undefined;
  }

  /** Looks at the clock now and every `intervalMs` after. The timer never keeps the process alive. */
  start(intervalMs = SCAN_TICK_MS): void {
    if (this.timer) return;
    const tick = () => void this.tick().catch((error: unknown) => console.warn("Scheduled appsec scan failed:", error));
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One look at the clock. Never throws for an expected failure; it is kept in `state` instead. */
  async tick(at?: Date): Promise<ScanTickOutcome> {
    if (!this.host.enabled()) return "off";
    if (this.status.running) return "busy";
    if (!this.host.hasDatabase()) return "idle";
    const ctx = this.host.context();
    const now = at ?? ctx.db.now();
    if (!this.sortedIssues) {
      this.sortedIssues = true;
      try {
        syncIssues(ctx.db, { trigger: "schedule" });
      } catch (error) {
        if (!isGitLibError(error)) console.warn("Sorting findings into issues failed:", message(error));
      }
    }

    const scan = scanDue(ctx.db, now, this.triedNew);
    const rematch = scan ? [] : staleSboms(ctx.db, REMATCH_INTERVAL_MS);
    if (!scan && rematch.length === 0) return "idle";
    if (now.getTime() < this.retryAt) return "backoff";

    this.status.running = scan ? "scan" : "rematch";
    this.status.lastAttemptAt = now.toISOString();
    try {
      if (scan) {
        for (const copy of scan.copies ?? []) this.triedNew.add(copy);
        const sync = this.host.sync;
        const summary: ScanPassSummary = await runScanPass(ctx, {
          trigger: "schedule",
          ...(scan.copies ? { copies: scan.copies } : {}),
          ...(sync ? { sync: (copies: readonly LocalCopyKey[] | undefined) => sync(ctx, copies) } : {}),
        });
        if (summary.stopped !== null) return this.failed(now, summary.stopped);
        this.status.lastError = null;
        return "scanned";
      }
      const summary = await runRematchPass(ctx, { trigger: "schedule", scope: "stale" });
      if (summary.notAttempted.length > 0) return this.failed(now, summary.failed.at(-1)?.error ?? "The scan runner stopped answering.");
      this.status.lastError = null;
      return "rematched";
    } catch (error) {
      if (error instanceof RematchBusyError) return "busy";
      // A bug is rethrown; anything the user can act on is a GitLibError with a message fit to show.
      if (!isGitLibError(error)) throw error;
      return this.failed(now, message(error));
    } finally {
      this.status.running = null;
    }
  }

  private failed(now: Date, reason: string): ScanTickOutcome {
    this.status.lastError = reason;
    this.retryAt = now.getTime() + SCAN_FAILURE_BACKOFF_MS;
    return "failed";
  }
}
