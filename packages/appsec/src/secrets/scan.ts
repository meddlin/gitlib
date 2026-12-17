// Secret scans (E8 step 2): Gitleaks over a watched copy's history, through the scan runner, as part of each scan pass
// and under the copy's lease (scanning/scan.ts calls `scanCopySecrets` after the copy's SBOMs).
//
// - **What is scanned:** the first time a lineage is scanned, the whole history behind its default-branch tip and tags;
//   after that, only commits between those and the commits scanned before (`secret_scan_heads`): "the new commits
//   between scanned tips". A commit whose history was scanned through one clone is not scanned again through another
//   of the same lineage.
// - **What is recorded:** each scan is a `secret_scan` job recording (start row, then an outcome row). An `ok` outcome
//   is written with the findings not recorded before (`secret_findings`), one head per commit included, and their
//   occurrences sorted into issues, all in one transaction. A failed scan records only why; the next pass tries again
//   (a scheduled pass waits a day after the scanner failed on the copy, as for SBOMs). A copy that can't be scanned for
//   secrets (no key, a runner built before secret scanning) gets a one-shot `skipped` recording with the reason,
//   written again only when the reason changes.
// - **What is never recorded:** a secret's value or the code around it. The runner sends hashes and places only, and
//   nothing here copies any other text from it but the rule's name and description.

import { randomBytes } from "node:crypto";
import type { Actor, AppsecDatabase, RecordingOutcome } from "../db/database.js";
import { AppsecDisabledError } from "../db/database.js";
import { copyLineages, readerOf } from "../identities/read.js";
import type { WatchedRepo } from "../identities/watch.js";
import { sortOccurrences } from "../issues/sorting.js";
import { ScanJobFailedError, ScanRunnerRejectedError } from "../scan-runner/client.js";
import { MAX_SECRET_REVISIONS, type SecretsResult } from "../scan-runner/contract.js";
import { runScanJob } from "../scan-runner/run.js";
import { RUNNER_WITHOUT_SECRETS } from "../scan-runner/status.js";
import type { ScanFailure, ScanTrigger } from "../scanning/attempts.js";
import type { RefTarget, ScanContext } from "../scanning/scan.js";
import { secretOccurrence, secretRules, sortableSecret, writeSecretFindings } from "./findings.js";
import { AppsecSecretKeyError, secretKeyForScan } from "./key.js";
import { SECRET_SCAN_HEADS, SECRET_SCAN_KIND } from "./schema.js";

export const SECRETS_SCANNER = "gitleaks";
/** A scheduled pass leaves a copy whose secret scan failed on the scanner's side alone for this long. */
export const FAILED_SECRET_SCAN_RETRY_MS = 24 * 60 * 60_000;
/** The first scan of a lineage reads its whole history: it gets the longest time a runner job may have. */
export const FULL_HISTORY_TIMEOUT_SECONDS = 3600;

/** What a scan pass hands the secret scan of one copy. */
export interface SecretScanPass {
  ctx: ScanContext;
  passId: number;
  trigger: ScanTrigger;
  actor: Actor;
  signal: AbortSignal;
}

export type SecretScanOutcome =
  | { status: "scanned"; commits: number; findings: number; newFindings: number; newIssues: number; full: boolean }
  /** Every commit its refs point at has had its history scanned. */
  | { status: "up-to-date" }
  /** It can't be scanned for secrets now; `reason` says why. */
  | { status: "skipped"; reason: string }
  /** A scheduled pass leaves it alone after a recent failure. */
  | { status: "waiting"; reason: string }
  | { status: "failed"; error: string; failure: ScanFailure };

/** The scan runner could not be reached: the pass stops, as it does when an sbom job cannot be handed over. */
export class SecretScanRunnerError extends Error {}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A job id the runner accepts, unique per scan. */
export const secretsJobId = (): string => `secrets-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;

/** One `secret_scan` recording: a scan of a copy's history, or a copy skipped. */
export interface SecretScanAttempt {
  id: number;
  copy: string;
  startedAt: string;
  endedAt: string | null;
  outcome: RecordingOutcome | null;
  /** Why it failed or was skipped. */
  reason: string | null;
  failure: ScanFailure | null;
  /** Commits it covered, and what it found (ok scans). */
  commits: number | null;
  findings: number | null;
  /** It read the lineage's whole history. */
  full: boolean;
  source: string;
  trigger: string | null;
}

interface AttemptRow {
  id: number;
  source: string;
  done_source: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  detail: string | null;
  outcome_detail: string | null;
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const words = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The secret scans of `copy`, newest first. */
export function secretScanAttemptsOf(db: AppsecDatabase, copy: string, options: { limit?: number } = {}): SecretScanAttempt[] {
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT run.id AS id, run.source AS source, done.source AS done_source, run.recorded_at AS started_at,
                  CASE WHEN run.outcome IS NULL THEN done.recorded_at ELSE run.recorded_at END AS ended_at,
                  COALESCE(run.outcome, done.outcome) AS outcome, run.detail AS detail, done.detail AS outcome_detail
           FROM recordings run LEFT JOIN recordings done ON done.start_id = run.id
           WHERE run.kind = ? AND run.start_id IS NULL AND json_extract(run.detail, '$.copy') = ?
           ORDER BY run.recorded_at DESC LIMIT ?`,
        )
        .all(SECRET_SCAN_KIND, copy, options.limit ?? -1) as unknown as AttemptRow[]
    ).map((row) => {
      const detail = { ...(row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : {}), ...(row.outcome_detail ? (JSON.parse(row.outcome_detail) as Record<string, unknown>) : {}) };
      const failure = detail["failure"];
      return {
        id: Number(row.id),
        copy,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        outcome: row.outcome as RecordingOutcome | null,
        reason: words(detail["reason"]) ?? words(detail["error"]),
        failure: failure === "job" || failure === "runner" ? failure : null,
        commits: count(detail["commits"]),
        findings: count(detail["findings"]),
        full: detail["full"] === true,
        source: row.done_source ?? row.source,
        trigger: words(detail["trigger"]),
      };
    }),
  );
}

/** The commits whose history has been scanned in `lineage`, newest first. */
export function scannedHeads(db: AppsecDatabase, lineage: string): string[] {
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT head.commit_sha AS commit_sha, MAX(recording.recorded_at) AS at
           FROM ${SECRET_SCAN_HEADS.table} head JOIN recordings recording ON recording.id = head.recording_id
           WHERE head.lineage_root = ? GROUP BY head.commit_sha ORDER BY at DESC`,
        )
        .all(lineage) as { commit_sha: string }[]
    ).map((row) => row.commit_sha),
  );
}

/** Records that `repo` was not scanned for secrets, unless its newest secret scan recording says so for the same reason. */
function recordSkip(pass: SecretScanPass, repo: WatchedRepo, reason: string): void {
  const { db } = pass.ctx;
  const newest = secretScanAttemptsOf(db, repo.copy, { limit: 1 })[0];
  if (newest?.outcome === "skipped" && newest.reason === reason) return;
  db.record({
    kind: SECRET_SCAN_KIND,
    actor: pass.actor,
    source: SECRETS_SCANNER,
    outcome: "skipped",
    detail: { copy: repo.copy, path: repo.path, reason, trigger: pass.trigger, pass: pass.passId },
  });
}

/** Whether a pass has anything to do for `copy`'s secrets: history its refs point at that was never scanned, and no wait. */
export function secretScanNeeded(db: AppsecDatabase, copy: string, targets: readonly RefTarget[], trigger: ScanTrigger): boolean {
  const lineage = copyLineages(readerOf(db)).get(copy);
  if (!lineage) return false;
  const scanned = new Set(scannedHeads(db, lineage.lineage_root));
  if (targets.every((target) => scanned.has(target.commit))) return false;
  return trigger !== "schedule" || !recentlyFailed(db, copy);
}

function recentlyFailed(db: AppsecDatabase, copy: string): boolean {
  const last = secretScanAttemptsOf(db, copy, { limit: 1 })[0];
  return last?.outcome === "failed" && last.failure === "job" && last.endedAt !== null && Date.parse(last.endedAt) > db.now().getTime() - FAILED_SECRET_SCAN_RETRY_MS;
}

/**
 * Scans the history of `repo` (a watched copy that can be scanned, under the caller's lease) that has not been scanned
 * yet, from `targets` (its default-branch tip and tags). Throws SecretScanRunnerError when the runner cannot be
 * reached, and rethrows an abort.
 */
export async function scanCopySecrets(pass: SecretScanPass, repo: WatchedRepo, runnerPath: string, targets: readonly RefTarget[]): Promise<SecretScanOutcome> {
  const { db, runner, app } = pass.ctx;
  const lineage = copyLineages(readerOf(db)).get(repo.copy);
  if (!lineage) return { status: "skipped", reason: repo.problem ?? "it has no lineage." };

  const heads = scannedHeads(db, lineage.lineage_root);
  const scanned = new Set(heads);
  const wanted = [...new Set(targets.map((target) => target.commit))].filter((commit) => !scanned.has(commit));
  if (wanted.length === 0) return { status: "up-to-date" };

  if (pass.trigger === "schedule" && recentlyFailed(db, repo.copy)) {
    return { status: "waiting", reason: "its last secret scan failed less than a day ago; Scan now tries again" };
  }

  let key;
  try {
    key = secretKeyForScan(db, app.config.appHome);
  } catch (error) {
    if (!(error instanceof AppsecSecretKeyError)) throw error;
    recordSkip(pass, repo, error.message);
    return { status: "skipped", reason: error.message };
  }

  // Both lists go to Gitleaks as one argument, which has a length limit: the newest heads bound the scan (an older one
  // is behind a newer one far more often than not), and commits left out of `include` wait for the next pass.
  const include = wanted.slice(0, Math.floor(MAX_SECRET_REVISIONS / 2));
  const exclude = heads.slice(0, MAX_SECRET_REVISIONS - include.length);
  const full = heads.length === 0;
  const jobId = secretsJobId();
  const base = {
    copy: repo.copy,
    path: repo.path,
    lineage: lineage.lineage_root,
    include: include.length,
    exclude: exclude.length,
    full,
    keyId: key.id,
    trigger: pass.trigger,
    pass: pass.passId,
    jobId,
  };
  const start = db.start({ kind: SECRET_SCAN_KIND, actor: pass.actor, source: SECRETS_SCANNER, detail: base });
  const fail = (error: unknown, failure: ScanFailure): SecretScanOutcome => {
    const text = message(error);
    try {
      db.finish(start, "failed", { detail: { ...base, error: text, failure } });
    } catch (finishError) {
      if (finishError instanceof AppsecDisabledError) throw finishError;
    }
    return { status: "failed", error: text, failure };
  };

  let result: SecretsResult;
  try {
    result = await runScanJob(
      runner,
      {
        jobId,
        type: "secrets",
        repo: { path: runnerPath },
        include,
        exclude,
        keyId: key.id,
        ...(full ? { timeoutSeconds: FULL_HISTORY_TIMEOUT_SECONDS } : {}),
      },
      { signal: pass.signal },
    );
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    if (pass.signal.aborted) {
      fail(pass.signal.reason ?? error, "runner");
      throw pass.signal.reason instanceof Error ? pass.signal.reason : error;
    }
    if (error instanceof ScanRunnerRejectedError && error.unknownType) {
      // The start row is closed as skipped rather than left looking unfinished.
      try {
        db.finish(start, "skipped", { detail: { ...base, reason: RUNNER_WITHOUT_SECRETS } });
      } catch (finishError) {
        if (finishError instanceof AppsecDisabledError) throw finishError;
      }
      return { status: "skipped", reason: RUNNER_WITHOUT_SECRETS };
    }
    if (error instanceof ScanJobFailedError || error instanceof ScanRunnerRejectedError) return fail(error, "job");
    fail(error, "runner");
    throw new SecretScanRunnerError(`The scan runner could not scan ${repo.path} for secrets: ${message(error)}`);
  }

  try {
    if (result.keyId !== key.id) throw new Error(`The scan runner hashed with key ${result.keyId}, not gitlib's ${key.id}.`);
    const occurrences = result.findings.map((finding) => secretOccurrence(lineage.lineage_root, repo.copy, key.id, finding));
    const written = db.finish(start, "ok", {
      source: `${result.tool.name} ${result.tool.version}`,
      detail: {
        ...base,
        commits: result.commits,
        findings: result.findings.length,
        ...(result.missingExclude.length > 0 ? { missingExclude: result.missingExclude.length } : {}),
      },
      write: (facts) => {
        const fresh = writeSecretFindings(facts, occurrences);
        for (const commit of result.include) {
          facts.insert(SECRET_SCAN_HEADS.table, {
            lineage_root: lineage.lineage_root,
            commit_sha: commit,
            copy: repo.copy,
            scanner: result.tool.name,
            scanner_version: result.tool.version,
            key_id: key.id,
            job_id: jobId,
          });
        }
        const sorted = sortOccurrences(facts, fresh.map(sortableSecret), secretRules);
        return { fresh: fresh.length, issues: sorted.issues.length };
      },
    });
    return {
      status: "scanned",
      commits: result.commits,
      findings: result.findings.length,
      newFindings: written.result.fresh,
      newIssues: written.result.issues,
      full,
    };
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    return fail(error, "job");
  }
}
