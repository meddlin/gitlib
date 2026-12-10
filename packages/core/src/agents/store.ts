import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { mergeReadings, parseUsageWindow, USAGE_SOURCES, type UsageReading, type UsageSource } from "./usage.js";
import { AgentBusyError, isAgentName, isUsageProvider, repoSlug, type AgentName, type AgentRepoRef, type JobTrigger, type UsageProvider } from "./types.js";

// Loaded via getBuiltinModule for the same bundler reason as in ../store.ts.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
type DatabaseSync = DatabaseSyncType;

/** How long a connection waits on another process's write lock before giving up. */
const BUSY_TIMEOUT_MS = 5_000;
/** Older finished jobs are deleted when a new one is recorded. */
export const KEEP_AGENT_JOBS = 500;
/** Older scheduler passes are deleted when a new one is saved. */
export const KEEP_AGENT_PASSES = 60;

/** Tables live in `gitlib.db`, next to the Dependabot ones. */
const SCHEMA = `
  -- One row per hand-off of an issue to an agent. \`id\` is the job id the worker knows it by. \`repo\` is owner/repo as
  -- GitHub spells it and \`repo_key\` the same lowercased. \`usage_at_start\` is the reading the gate looked at (JSON).
  CREATE TABLE IF NOT EXISTS agent_jobs (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    issue_number INTEGER NOT NULL,
    issue_title TEXT NOT NULL,
    issue_url TEXT NOT NULL,
    agent TEXT NOT NULL,
    trigger TEXT NOT NULL,
    state TEXT NOT NULL,
    usage_at_start TEXT,
    pr_url TEXT,
    error TEXT,
    stop_reason TEXT,
    label_error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_jobs_by_state ON agent_jobs (state, agent);
  CREATE INDEX IF NOT EXISTS agent_jobs_by_issue ON agent_jobs (repo_key, issue_number);

  -- The latest usage reading per subscription (JSON), merged from every source.
  CREATE TABLE IF NOT EXISTS agent_usage_readings (
    provider TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- One row per scheduler pass: when it looked for issues and what it did per agent (JSON).
  CREATE TABLE IF NOT EXISTS agent_passes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    failed INTEGER NOT NULL,
    summary TEXT NOT NULL
  );

  -- At most one row: which process runs the agent scheduler, and when that claim lapses if it crashed.
  CREATE TABLE IF NOT EXISTS agent_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    taken_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
`;

/**
 * gitlib's view of a job. `starting`: recorded, not yet accepted by the worker. `running`: the worker has it (queued
 * or running there). `stopped`: gitlib stopped it at the usage limit or its timeout. `cancelled`: cancelled and the
 * issue put back in the queue.
 */
export type AgentJobState = "starting" | "running" | "succeeded" | "failed" | "cancelled" | "stopped";
export const ACTIVE_JOB_STATES: readonly AgentJobState[] = ["starting", "running"];
export type FinalJobState = Exclude<AgentJobState, "starting" | "running">;
const JOB_STATES: readonly AgentJobState[] = ["starting", "running", "succeeded", "failed", "cancelled", "stopped"];

/** Why gitlib asked the worker to stop a job; decides what a `cancelled` outcome means for the issue. */
export type StopReason = "usage-limit" | "timeout" | "requeue";
const STOP_REASONS: readonly StopReason[] = ["usage-limit", "timeout", "requeue"];

export interface StoredAgentJob {
  id: string;
  repo: string;
  issueNumber: number;
  issueTitle: string;
  issueUrl: string;
  agent: AgentName;
  trigger: JobTrigger;
  state: AgentJobState;
  usageAtStart: UsageReading | null;
  prUrl: string | null;
  error: string | null;
  stopReason: StopReason | null;
  /** Setting labels or commenting after the job failed; the job's own outcome stands. */
  labelError: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface NewAgentJob {
  repo: AgentRepoRef;
  issueNumber: number;
  issueTitle: string;
  issueUrl: string;
  agent: AgentName;
  trigger: JobTrigger;
  usageAtStart: UsageReading | null;
}

/** What one scheduler pass did for one agent. */
export type AgentPassOutcome =
  | { agent: AgentName; outcome: "disabled" | "not-logged-in" | "busy" | "no-issue"; detail?: string }
  | { agent: AgentName; outcome: "gated"; detail: string }
  | { agent: AgentName; outcome: "started"; jobId: string; repo: string; issueNumber: number }
  | { agent: AgentName; outcome: "error"; detail: string };

export interface AgentPassSummary {
  agents: AgentPassOutcome[];
  /** Problems that did not stop the pass (a repository GitHub would not list, an untrusted label). */
  warnings: string[];
}

export interface StoredAgentPass {
  id: number;
  startedAt: string;
  finishedAt: string;
  /** The pass threw, or some agent's outcome is "error"; such a pass is retried sooner. */
  failed: boolean;
  summary: AgentPassSummary;
}

export interface AgentLease {
  holder: string;
  takenAt: string;
  expiresAt: string;
}

export type AgentLeaseResult = { acquired: true } | { acquired: false; heldBy: AgentLease };

interface JobRow {
  id: string;
  repo: string;
  issue_number: number;
  issue_title: string;
  issue_url: string;
  agent: string;
  trigger: string;
  state: string;
  usage_at_start: string | null;
  pr_url: string | null;
  error: string | null;
  stop_reason: string | null;
  label_error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

const parseJson = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A stored reading, or null when unreadable. */
export function parseStoredReading(value: unknown): UsageReading | null {
  if (!isRecord(value) || !isUsageProvider(value["provider"]) || typeof value["at"] !== "string") return null;
  const source = USAGE_SOURCES.includes(value["source"] as UsageSource) ? (value["source"] as UsageSource) : null;
  if (!source) return null;
  return {
    provider: value["provider"],
    fiveHour: parseUsageWindow(value["fiveHour"]),
    weekly: parseUsageWindow(value["weekly"]),
    at: value["at"],
    source,
  };
}

function toJob(row: JobRow): StoredAgentJob | null {
  if (!isAgentName(row.agent) || !JOB_STATES.includes(row.state as AgentJobState)) return null;
  return {
    id: row.id,
    repo: row.repo,
    issueNumber: Number(row.issue_number),
    issueTitle: row.issue_title,
    issueUrl: row.issue_url,
    agent: row.agent,
    trigger: row.trigger === "schedule" ? "schedule" : "manual",
    state: row.state as AgentJobState,
    usageAtStart: parseStoredReading(parseJson(row.usage_at_start)),
    prUrl: row.pr_url,
    error: row.error,
    stopReason: STOP_REASONS.includes(row.stop_reason as StopReason) ? (row.stop_reason as StopReason) : null,
    labelError: row.label_error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

const ACTIVE_SQL = `state IN (${ACTIVE_JOB_STATES.map((state) => `'${state}'`).join(", ")})`;

/** Agent jobs, usage readings, scheduler passes and the scheduler lease in `gitlib.db`. Times are passed in. */
export class AgentStore {
  constructor(readonly dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.withConnection((db) => db.exec(SCHEMA));
  }

  private withConnection<T>(operation: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.dbPath, { timeout: BUSY_TIMEOUT_MS });
    try {
      db.exec("PRAGMA foreign_keys = ON");
      return operation(db);
    } finally {
      db.close();
    }
  }

  private transaction<T>(operation: (db: DatabaseSync) => T): T {
    return this.withConnection((db) => {
      // IMMEDIATE takes the write lock up front, so two processes cannot both read-then-write the same state.
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = operation(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  // ---- jobs ----

  /**
   * Records a new job in state `starting`. Refuses (AgentBusyError) when the agent already has an active job or the
   * issue already has one with any agent: this is the one place "one job per agent" is enforced across processes.
   */
  createJob(input: NewAgentJob, now: Date): StoredAgentJob {
    return this.transaction((db) => {
      const busyAgent = db.prepare(`SELECT id FROM agent_jobs WHERE agent = ? AND ${ACTIVE_SQL} LIMIT 1`).get(input.agent);
      if (busyAgent) throw new AgentBusyError(`The ${input.agent} agent is already working on another issue.`);
      const repoKey = repoSlug(input.repo).toLowerCase();
      const busyIssue = db
        .prepare(`SELECT agent FROM agent_jobs WHERE repo_key = ? AND issue_number = ? AND ${ACTIVE_SQL} LIMIT 1`)
        .get(repoKey, input.issueNumber) as { agent: string } | undefined;
      if (busyIssue) throw new AgentBusyError(`The ${busyIssue.agent} agent is already working on ${repoSlug(input.repo)}#${input.issueNumber}.`);

      const id = randomUUID();
      const stamp = now.toISOString();
      db.prepare(
        `INSERT INTO agent_jobs (id, repo, repo_key, issue_number, issue_title, issue_url, agent, trigger, state, usage_at_start, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?)`,
      ).run(
        id,
        repoSlug(input.repo),
        repoKey,
        input.issueNumber,
        input.issueTitle,
        input.issueUrl,
        input.agent,
        input.trigger,
        input.usageAtStart ? JSON.stringify(input.usageAtStart) : null,
        stamp,
        stamp,
      );
      db.prepare(
        `DELETE FROM agent_jobs WHERE NOT ${ACTIVE_SQL} AND id NOT IN (SELECT id FROM agent_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
      ).run(KEEP_AGENT_JOBS);
      return this.readJob(db, id)!;
    });
  }

  /** The worker accepted the job. Does nothing to a job that is no longer `starting`. */
  markRunning(id: string, now: Date): StoredAgentJob | null {
    return this.transaction((db) => {
      const stamp = now.toISOString();
      db.prepare("UPDATE agent_jobs SET state = 'running', started_at = ?, updated_at = ? WHERE id = ? AND state = 'starting'").run(stamp, stamp, id);
      return this.readJob(db, id);
    });
  }

  /**
   * Notes why gitlib is stopping an active job, and the message to report when it ends. The first reason wins;
   * returns whether this call set it.
   */
  requestStop(id: string, reason: StopReason, message: string | null, now: Date): boolean {
    return this.transaction((db) => {
      const result = db
        .prepare(`UPDATE agent_jobs SET stop_reason = ?, error = ?, updated_at = ? WHERE id = ? AND stop_reason IS NULL AND ${ACTIVE_SQL}`)
        .run(reason, message, now.toISOString(), id);
      return Number(result.changes) > 0;
    });
  }

  /**
   * Moves an active job to a final state. Only the first caller succeeds (`transitioned: true`), so when the event
   * stream, a status poll and `cancelAll` all see the end, labels and the comment are set once. An `error` left
   * undefined keeps the one `requestStop` saved.
   */
  finishJob(
    id: string,
    outcome: { state: FinalJobState; prUrl?: string | null; error?: string | null },
    now: Date,
  ): { job: StoredAgentJob | null; transitioned: boolean } {
    return this.transaction((db) => {
      const stamp = now.toISOString();
      const keepError = outcome.error === undefined ? 1 : 0;
      const result = db
        .prepare(
          `UPDATE agent_jobs SET state = ?, pr_url = ?, error = CASE WHEN ? THEN error ELSE ? END, finished_at = ?, updated_at = ?
           WHERE id = ? AND ${ACTIVE_SQL}`,
        )
        .run(outcome.state, outcome.prUrl ?? null, keepError, outcome.error ?? null, stamp, stamp, id);
      return { job: this.readJob(db, id), transitioned: Number(result.changes) > 0 };
    });
  }

  setLabelError(id: string, message: string | null, now: Date): void {
    this.transaction((db) => void db.prepare("UPDATE agent_jobs SET label_error = ?, updated_at = ? WHERE id = ?").run(message, now.toISOString(), id));
  }

  getJob(id: string): StoredAgentJob | null {
    return this.withConnection((db) => this.readJob(db, id));
  }

  /** Jobs in `starting` or `running`, oldest first. */
  activeJobs(): StoredAgentJob[] {
    return this.withConnection((db) =>
      (db.prepare(`SELECT * FROM agent_jobs WHERE ${ACTIVE_SQL} ORDER BY created_at, rowid`).all() as unknown as JobRow[]).flatMap((row) => toJob(row) ?? []),
    );
  }

  /** The newest jobs first, optionally for one issue. */
  listJobs(options: { limit?: number; repo?: AgentRepoRef; issueNumber?: number } = {}): StoredAgentJob[] {
    return this.withConnection((db) => {
      const limit = options.limit ?? 100;
      const rows = (
        options.repo && options.issueNumber !== undefined
          ? db
              .prepare("SELECT * FROM agent_jobs WHERE repo_key = ? AND issue_number = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
              .all(repoSlug(options.repo).toLowerCase(), options.issueNumber, limit)
          : db.prepare("SELECT * FROM agent_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit)
      ) as unknown as JobRow[];
      return rows.flatMap((row) => toJob(row) ?? []);
    });
  }

  private readJob(db: DatabaseSync, id: string): StoredAgentJob | null {
    const row = db.prepare("SELECT * FROM agent_jobs WHERE id = ?").get(id) as unknown as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  // ---- usage readings ----

  /** Folds a reading into the stored one for its provider (see `mergeReadings`) and returns the result. */
  saveReading(reading: UsageReading): UsageReading {
    return this.transaction((db) => {
      const previous = this.readReading(db, reading.provider);
      const merged = mergeReadings(previous, reading);
      db.prepare(
        `INSERT INTO agent_usage_readings (provider, payload, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      ).run(reading.provider, JSON.stringify(merged), reading.at);
      // Read back, so the caller sees exactly what a later `latestReading` will return.
      return this.readReading(db, reading.provider) ?? merged;
    });
  }

  latestReading(provider: UsageProvider): UsageReading | null {
    return this.withConnection((db) => this.readReading(db, provider));
  }

  private readReading(db: DatabaseSync, provider: UsageProvider): UsageReading | null {
    const row = db.prepare("SELECT payload FROM agent_usage_readings WHERE provider = ?").get(provider) as { payload: string } | undefined;
    const reading = row ? parseStoredReading(parseJson(row.payload)) : null;
    return reading && reading.provider === provider ? reading : null;
  }

  // ---- scheduler passes ----

  savePass(pass: { startedAt: string; finishedAt: string; failed: boolean; summary: AgentPassSummary }): StoredAgentPass {
    return this.transaction((db) => {
      const { lastInsertRowid } = db
        .prepare("INSERT INTO agent_passes (started_at, finished_at, failed, summary) VALUES (?, ?, ?, ?)")
        .run(pass.startedAt, pass.finishedAt, pass.failed ? 1 : 0, JSON.stringify(pass.summary));
      db.prepare("DELETE FROM agent_passes WHERE id NOT IN (SELECT id FROM agent_passes ORDER BY id DESC LIMIT ?)").run(KEEP_AGENT_PASSES);
      return { id: Number(lastInsertRowid), ...pass };
    });
  }

  latestPass(): StoredAgentPass | null {
    return this.withConnection((db) => {
      const row = db.prepare("SELECT * FROM agent_passes ORDER BY id DESC LIMIT 1").get() as
        | { id: number; started_at: string; finished_at: string; failed: number; summary: string }
        | undefined;
      if (!row) return null;
      const summary = parseJson(row.summary);
      return {
        id: Number(row.id),
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        failed: Number(row.failed) !== 0,
        summary: isRecord(summary) && Array.isArray(summary["agents"]) ? (summary as unknown as AgentPassSummary) : { agents: [], warnings: [] },
      };
    });
  }

  // ---- lease ----

  /**
   * Claims (or renews) the right to run the agent scheduler. A claim lapses after `ttlMs`, so a crashed holder
   * cannot block the scheduler forever; the holder renews it on every tick.
   */
  acquireLease(holder: string, now: Date, ttlMs: number): AgentLeaseResult {
    return this.transaction((db) => {
      const current = db.prepare("SELECT holder, taken_at, expires_at FROM agent_lease WHERE id = 1").get() as
        | { holder: string; taken_at: string; expires_at: string }
        | undefined;
      if (current && current.holder !== holder && Date.parse(current.expires_at) > now.getTime()) {
        return { acquired: false, heldBy: { holder: current.holder, takenAt: current.taken_at, expiresAt: current.expires_at } };
      }
      const takenAt = current && current.holder === holder && Date.parse(current.expires_at) > now.getTime() ? current.taken_at : now.toISOString();
      db.prepare(
        `INSERT INTO agent_lease (id, holder, taken_at, expires_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, taken_at = excluded.taken_at, expires_at = excluded.expires_at`,
      ).run(holder, takenAt, new Date(now.getTime() + ttlMs).toISOString());
      return { acquired: true };
    });
  }

  /** Gives the claim back. Does nothing if it already lapsed and someone else took it. */
  releaseLease(holder: string): void {
    this.transaction((db) => void db.prepare("DELETE FROM agent_lease WHERE id = 1 AND holder = ?").run(holder));
  }

  /** The live claim, or null when nobody holds one or it has lapsed. */
  currentLease(now: Date): AgentLease | null {
    return this.withConnection((db) => {
      const row = db.prepare("SELECT holder, taken_at, expires_at FROM agent_lease WHERE id = 1").get() as
        | { holder: string; taken_at: string; expires_at: string }
        | undefined;
      return row && Date.parse(row.expires_at) > now.getTime() ? { holder: row.holder, takenAt: row.taken_at, expiresAt: row.expires_at } : null;
    });
  }
}
