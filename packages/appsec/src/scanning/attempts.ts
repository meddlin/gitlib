// Reading what scans did: every attempt to scan a commit of a copy, every skipped copy, every match run of an SBOM
// (their recordings), and which SBOM each scanned commit has (`sbom_observations`).

import type { SQLInputValue } from "node:sqlite";
import type { Actor, AppsecDatabase, RecordedRun, RecordingDetail, RecordingOutcome } from "../db/database.js";
import { isoTime } from "../db/time.js";
import type { ToolInfo } from "../scan-runner/contract.js";

/** What started a scan pass. A scheduled pass is gitlib's own; the others are someone pressing Scan now. */
export type ScanTrigger = "schedule" | "web" | "cli";

/**
 * Why a commit's scan failed: `job`, the scanner failed on this commit (it will fail again until something changes);
 * `runner`, the scan runner could not be reached or refused the job (worth trying again soon).
 */
export type ScanFailure = "job" | "runner";

/** What a scan of a commit made: an SBOM (Syft), code findings (Opengrep) or infrastructure findings. */
export type ScanKind = "sbom" | "code" | "infrastructure";
const SCAN_KINDS: readonly string[] = ["sbom", "code", "infrastructure"];

/** One `scan` recording: an attempt to scan one commit of a copy, or a copy skipped because it can't be scanned. */
export interface ScanAttempt {
  /** The start row (or the one-shot row of a skip). */
  id: number;
  /** What the scan was for; `sbom` for a skipped copy and for scans recorded before code scanning. */
  scanner: ScanKind;
  copy: string;
  /** Where the clone was when it was scanned. */
  path: string | null;
  /** Null for a skipped copy. */
  commit: string | null;
  /** The refs that pointed at the commit: the default branch and any tags. */
  refs: string[];
  trigger: ScanTrigger | null;
  actor: Actor;
  /** The scanner, and its version once the scan ended. */
  source: string;
  startedAt: string;
  /** Null while it has not ended: it is running, or it stopped without recording why. */
  endedAt: string | null;
  outcome: RecordingOutcome | null;
  /** Why it failed or was skipped, in words. */
  reason: string | null;
  failure: ScanFailure | null;
  /** The SBOM it made (its content hash). */
  sbom: string | null;
  /** Code and infrastructure scans: the set of findings it made (its content hash), and how many. */
  findingSet: string | null;
  findings: number | null;
  /** The scan pass it was part of (that pass's start row). */
  passId: number | null;
  /** Why a commit already scanned was scanned again (newer scanners or rules), or null for a first scan. */
  rescan: string | null;
}

interface RunRow {
  id: number;
  actor: string;
  start_source: string;
  done_source: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  detail: string | null;
  outcome_detail: string | null;
}

// As the recording_runs view reads a run: a one-shot row (a skip) ends when it starts.
const RUN_COLUMNS = `run.id AS id, run.actor AS actor, run.source AS start_source, done.source AS done_source,
  run.recorded_at AS started_at, CASE WHEN run.outcome IS NULL THEN done.recorded_at ELSE run.recorded_at END AS ended_at,
  COALESCE(run.outcome, done.outcome) AS outcome, run.detail AS detail, done.detail AS outcome_detail`;

const parse = (text: string | null): RecordingDetail => (text === null ? {} : (JSON.parse(text) as RecordingDetail));
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

const TRIGGERS: readonly string[] = ["schedule", "web", "cli"];

function toAttempt(row: RunRow): ScanAttempt {
  const start = parse(row.detail);
  const done = parse(row.outcome_detail);
  const detail = { ...start, ...done };
  const trigger = text(detail["trigger"]);
  const failure = text(detail["failure"]);
  const pass = detail["pass"];
  const scanner = text(detail["scanner"]);
  return {
    id: Number(row.id),
    scanner: scanner !== null && SCAN_KINDS.includes(scanner) ? (scanner as ScanKind) : "sbom",
    copy: String(detail["copy"] ?? ""),
    path: text(detail["path"]),
    commit: text(detail["commit"]),
    refs: strings(detail["refs"]),
    trigger: trigger !== null && TRIGGERS.includes(trigger) ? (trigger as ScanTrigger) : null,
    actor: row.actor as Actor,
    source: row.done_source ?? row.start_source,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome as RecordingOutcome | null,
    reason: text(detail["reason"]) ?? text(detail["error"]),
    failure: failure === "job" || failure === "runner" ? failure : null,
    sbom: text(detail["sbom"]),
    findingSet: text(detail["set"]),
    findings: typeof detail["findings"] === "number" ? (detail["findings"] as number) : null,
    passId: typeof pass === "number" ? pass : null,
    rescan: text(detail["rescan"]),
  };
}

/**
 * The scan attempts on `copy`, newest first: every commit scanned (or tried) and every time it was skipped. Read
 * through the index on scan recordings by copy.
 */
export function scanAttemptsOf(db: AppsecDatabase, copy: string, options: { limit?: number; asOf?: Date | string } = {}): ScanAttempt[] {
  const params: SQLInputValue[] = [copy];
  let asOf = "";
  if (options.asOf !== undefined) {
    asOf = "AND run.recorded_at <= ?";
    params.push(isoTime(options.asOf));
  }
  params.push(options.limit ?? -1);
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT ${RUN_COLUMNS}
           FROM recordings run LEFT JOIN recordings done ON done.start_id = run.id
           WHERE run.kind = 'scan' AND run.start_id IS NULL AND json_extract(run.detail, '$.copy') = ? ${asOf}
           ORDER BY run.recorded_at DESC LIMIT ?`,
        )
        .all(...params) as unknown as RunRow[]
    ).map(toAttempt),
  );
}

/** For each copy given, whether any scan of it was ever attempted (including a skip). */
export function attemptedCopies(db: AppsecDatabase, copies: readonly string[]): Set<string> {
  if (copies.length === 0) return new Set();
  return db.read((conn) => {
    const ask = conn.prepare("SELECT 1 FROM recordings WHERE kind = 'scan' AND json_extract(detail, '$.copy') = ? LIMIT 1");
    return new Set(copies.filter((copy) => ask.get(copy) !== undefined));
  });
}

/** One match run of an SBOM as its recordings tell it, succeeded or not. */
export interface MatchAttempt {
  id: number;
  sbom: string;
  actor: Actor;
  source: string;
  startedAt: string;
  endedAt: string | null;
  outcome: RecordingOutcome | null;
  error: string | null;
}

/** The newest match attempt of each SBOM given (any outcome, finished or not), by SBOM. */
export function latestMatchAttempts(db: AppsecDatabase, sboms: readonly string[]): Map<string, MatchAttempt> {
  if (sboms.length === 0) return new Map();
  return db.read((conn) => {
    const rows = conn
      .prepare(
        `WITH ranked AS (
           SELECT run.id AS run_id, json_extract(run.detail, '$.sbom') AS sbom,
                  ROW_NUMBER() OVER (PARTITION BY json_extract(run.detail, '$.sbom') ORDER BY run.recorded_at DESC) AS newest
           FROM recordings run
           WHERE run.kind = 'match' AND run.start_id IS NULL AND json_extract(run.detail, '$.sbom') IN (SELECT value FROM json_each(?))
         )
         SELECT ranked.sbom AS sbom, ${RUN_COLUMNS}
         FROM ranked JOIN recordings run ON run.id = ranked.run_id LEFT JOIN recordings done ON done.start_id = run.id
         WHERE ranked.newest = 1`,
      )
      .all(JSON.stringify(sboms)) as unknown as (RunRow & { sbom: string })[];
    return new Map(
      rows.map((row) => {
        const detail = { ...parse(row.detail), ...parse(row.outcome_detail) };
        return [
          row.sbom,
          {
            id: Number(row.id),
            sbom: row.sbom,
            actor: row.actor as Actor,
            source: row.done_source ?? row.start_source,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            outcome: row.outcome as RecordingOutcome | null,
            error: text(detail["error"]),
          },
        ];
      }),
    );
  });
}

/** Which SBOM a scanned commit has. */
export interface SbomObservation {
  copy: string;
  commit: string;
  sbom: string;
  generator: ToolInfo;
  jobId: string;
  skippedSymlinks: number;
  /** The runner's clock. */
  startedAt: string;
  finishedAt: string;
  /** When gitlib recorded the scan. */
  recordedAt: string;
  recordingId: number;
}

interface ObservationRow {
  copy: string;
  commit_sha: string;
  sbom_sha256: string;
  generator: string;
  generator_version: string;
  job_id: string;
  skipped_symlinks: number;
  started_at: string;
  finished_at: string;
  recorded_at: string;
  recording_id: number;
}

/**
 * The newest SBOM observation of each commit given, from any copy: a commit's tree is the same in every clone, so a
 * commit scanned through one copy is not scanned again through another. By commit.
 */
export function sbomsOfCommits(db: AppsecDatabase, commits: readonly string[], options: { asOf?: Date | string } = {}): Map<string, SbomObservation> {
  if (commits.length === 0) return new Map();
  const params: SQLInputValue[] = [JSON.stringify([...new Set(commits)])];
  let asOf = "";
  if (options.asOf !== undefined) {
    asOf = "AND recording.recorded_at <= ?";
    params.push(isoTime(options.asOf));
  }
  return db.read((conn) => {
    const rows = conn
      .prepare(
        `WITH ranked AS (
           SELECT observation.*, recording.recorded_at AS recorded_at,
                  ROW_NUMBER() OVER (PARTITION BY observation.commit_sha ORDER BY recording.recorded_at DESC, observation.id DESC) AS newest
           FROM sbom_observations observation JOIN recordings recording ON recording.id = observation.recording_id
           WHERE observation.commit_sha IN (SELECT value FROM json_each(?)) ${asOf}
         )
         SELECT * FROM ranked WHERE newest = 1`,
      )
      .all(...params) as unknown as ObservationRow[];
    return new Map(
      rows.map((row) => [
        row.commit_sha,
        {
          copy: row.copy,
          commit: row.commit_sha,
          sbom: row.sbom_sha256,
          generator: { name: row.generator, version: row.generator_version },
          jobId: row.job_id,
          skippedSymlinks: Number(row.skipped_symlinks),
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          recordedAt: row.recorded_at,
          recordingId: Number(row.recording_id),
        },
      ]),
    );
  });
}

/** One job or one-shot recording as `listRuns` gives it, by its start row. */
export function recordedRun(db: AppsecDatabase, id: number): RecordedRun | null {
  const start = db.getRecording(id);
  if (!start) return null;
  const done = db.read((conn) => conn.prepare("SELECT id FROM recordings WHERE start_id = ?").get(id) as { id: number } | undefined);
  const end = done ? db.getRecording(Number(done.id)) : null;
  return {
    id,
    kind: start.kind,
    actor: start.actor,
    source: end?.source ?? start.source,
    startedAt: start.recordedAt,
    endedAt: end?.recordedAt ?? (start.outcome === null ? null : start.recordedAt),
    outcome: end?.outcome ?? start.outcome,
    outcomeId: end?.id ?? null,
    detail: start.detail,
    outcomeDetail: end?.detail ?? null,
  };
}
