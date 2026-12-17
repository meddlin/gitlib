import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from "node:sqlite";
import { GitLibError, type AppConfig } from "@gitlib/core";
import { isAppendOnly, PURGE_GATE_TABLE, readAsOf, SCAN_LEASES_TABLE, sqlIdentifier, type AsOfQuery, type FactTable } from "./facts.js";
import { ACTOR_KINDS, APPSEC_MIGRATIONS, appsecSchemaVersion, migrateAppsec, type AppsecMigration } from "./migrations.js";
import { nextRecordedAt } from "./time.js";

// Loaded via getBuiltinModule for the same bundler reason as in @gitlib/core's store.ts: bundlers rewrite
// `node:sqlite` to `sqlite`, which does not exist.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
type DatabaseSync = DatabaseSyncType;

const BUSY_TIMEOUT_MS = 5_000;

/** Thrown instead of opening appsec.db while the appsec switch is off. */
export class AppsecDisabledError extends GitLibError {}
/** A recording that cannot be written as asked: a bad actor or kind, or an outcome for a job that already has one. */
export class AppsecRecordingError extends GitLibError {}

export type ActorKind = (typeof ACTOR_KINDS)[number];
/** Who or what wrote a recording: `user:…`, `job:…`, `scanner:…` or `agent:…` (docs/appsec-identities.md). */
export type Actor = `${ActorKind}:${string}`;

/** What kind of act wrote the facts. `purge` is written only by `AppsecDatabase.purge`. */
export const RECORDING_KINDS = ["scan", "secret_scan", "match", "advisory_sync", "user", "job", "purge"] as const;
export type RecordingKind = (typeof RECORDING_KINDS)[number];

export const RECORDING_OUTCOMES = ["ok", "partial", "failed", "skipped"] as const;
export type RecordingOutcome = (typeof RECORDING_OUTCOMES)[number];

/** JSON-able detail on a recording. Never secret values or the code around them. */
export type RecordingDetail = Record<string, unknown>;

export interface Recording {
  id: number;
  /** gitlib's clock when the row was written, ISO-8601 UTC with milliseconds. Later than every earlier recording. */
  recordedAt: string;
  kind: RecordingKind;
  actor: Actor;
  source: string;
  /** null on a job's start row; the outcome is on the row that ends it. */
  outcome: RecordingOutcome | null;
  /** On an outcome row, the start row it ends. */
  startId: number | null;
  detail: RecordingDetail | null;
}

/** One job or one-shot recording, from the `recording_runs` view. */
export interface RecordedRun {
  /** The start row, or the one-shot row. */
  id: number;
  kind: RecordingKind;
  actor: Actor;
  /** The outcome row's source when there is one (it can be more exact), else the start row's. */
  source: string;
  startedAt: string;
  /** null while the job has not recorded an outcome: it is still running, or it stopped before it could. */
  endedAt: string | null;
  outcome: RecordingOutcome | null;
  outcomeId: number | null;
  detail: RecordingDetail | null;
  outcomeDetail: RecordingDetail | null;
}

export interface RecordingInput {
  kind: Exclude<RecordingKind, "purge">;
  actor: Actor;
  source: string;
  detail?: RecordingDetail;
}

/** Given to the code that writes facts, inside the transaction that writes their recording. */
export interface FactWriter {
  /** The recording the facts belong to: the one-shot row, or a job's outcome row. */
  readonly recording: Recording;
  /** The open connection, for writes `insert` does not cover. Fact rows must reference `recording.id`. */
  readonly db: DatabaseSync;
  /** Inserts one fact row with `recording_id` set to this recording, and returns the new row's id. */
  insert(table: string, row: Record<string, SQLInputValue>): number;
}

export interface FinishOptions<T> {
  /** A more exact source than the start row's, such as the scanner version the job reported. */
  source?: string;
  detail?: RecordingDetail;
  /** Writes the job's facts in the same transaction as its outcome row. */
  write?: (facts: FactWriter) => T;
}

export interface Written<T> {
  recording: Recording;
  result: T;
}

export interface PurgeInput {
  actor: Actor;
  /** Why, in words. Recorded with the purge; never the removed content itself. */
  reason: string;
  source?: string;
}

/** Given to the code that chooses what a purge removes. */
export interface PurgeContext {
  /** Deletes the rows of fact table `table` matching `where`, and returns how many went. */
  delete(table: string, where: string, ...params: SQLInputValue[]): number;
}

export interface PurgeResult {
  /** The purge's outcome row; its `detail` says how many rows went from which table, and why. */
  recording: Recording;
  removed: { table: string; rows: number }[];
}

/** A live claim on something, such as the scans of one copy. */
export interface Lease {
  /** What is claimed: a copy key, or the name of a job that must not run twice at once (`rematch`). */
  subject: string;
  /** Who holds it: the actor, the process and a random part, so two holders in one process differ. */
  holder: string;
  takenAt: string;
  /** When the claim lapses unless its holder renews it. */
  expiresAt: string;
}

export type LeaseResult = { acquired: true; lease: Lease } | { acquired: false; heldBy: Lease };

/** The parts of `AppConfig` appsec.db needs. The switch is read again before every operation. */
export type AppsecDatabaseConfig = Pick<AppConfig, "appsec" | "appsecDbPath">;

export interface AppsecDatabaseOptions {
  /** The schema to bring the file to; tests add example fact tables. Default: `APPSEC_MIGRATIONS`. */
  migrations?: readonly AppsecMigration[];
  /** gitlib's clock. Recorded times never go backwards, whatever it returns. */
  clock?: () => Date;
}

const ACTOR = new RegExp(`^(?:${ACTOR_KINDS.join("|")}):.+$`, "s");

function checkActor(actor: string): Actor {
  if (!ACTOR.test(actor)) {
    throw new AppsecRecordingError(`${JSON.stringify(actor)} is not an actor: use ${ACTOR_KINDS.map((k) => `${k}:…`).join(", ")}.`);
  }
  return actor as Actor;
}

function checkSource(source: string): string {
  if (source.trim() === "") throw new AppsecRecordingError("A recording needs a source: what the facts came from.");
  return source;
}

function notPurge(kind: string): void {
  if (kind === "purge") throw new AppsecRecordingError("Purge recordings are written only by AppsecDatabase.purge.");
}

interface RecordingRow {
  id: number;
  recorded_at: string;
  kind: string;
  actor: string;
  source: string;
  outcome: string | null;
  start_id: number | null;
  detail: string | null;
}

const parseDetail = (detail: string | null): RecordingDetail | null => (detail === null ? null : (JSON.parse(detail) as RecordingDetail));

const toRecording = (row: RecordingRow): Recording => ({
  id: Number(row.id),
  recordedAt: row.recorded_at,
  kind: row.kind as RecordingKind,
  actor: row.actor as Actor,
  source: row.source,
  outcome: row.outcome as RecordingOutcome | null,
  startId: row.start_id === null ? null : Number(row.start_id),
  detail: parseDetail(row.detail),
});

interface LeaseRow {
  subject: string;
  holder: string;
  taken_at: string;
  expires_at: string;
}

const toLease = (row: LeaseRow): Lease => ({ subject: row.subject, holder: row.holder, takenAt: row.taken_at, expiresAt: row.expires_at });

function readLease(db: DatabaseSync, subject: string): Lease | null {
  const row = db.prepare(`SELECT * FROM ${SCAN_LEASES_TABLE} WHERE subject = ?`).get(subject) as LeaseRow | undefined;
  return row ? toLease(row) : null;
}

/**
 * Opens appsec.db, creating it and bringing its schema up to date on first use. Throws `AppsecDisabledError`
 * without touching the file system while the appsec switch is off.
 */
export function openAppsecDatabase(config: AppsecDatabaseConfig, options: AppsecDatabaseOptions = {}): AppsecDatabase {
  return new AppsecDatabase(config, options);
}

/**
 * appsec's own database (`appsec.db` in the app home), which holds its facts under the time model in
 * docs/appsec-time-model.md: every write belongs to a recording, fact tables are append-only, and reads are "as of"
 * a recorded time.
 *
 * It exists only once appsec has been on and used, and it is opened only while the switch is on: every operation
 * checks `config.appsec.enabled` first, so turning appsec off at runtime stops it touching the file. Turning appsec
 * off keeps the file, and backups include it either way. Like `PlanningStore`, each operation uses its own
 * short-lived connection.
 */
export class AppsecDatabase {
  readonly path: string;
  private readonly clock: () => Date;

  constructor(
    private readonly config: AppsecDatabaseConfig,
    options: AppsecDatabaseOptions = {},
  ) {
    this.path = config.appsecDbPath;
    this.clock = options.clock ?? (() => new Date());
    this.requireEnabled();
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const migrations = options.migrations ?? APPSEC_MIGRATIONS;
    this.withConnection((db) => migrateAppsec(db, migrations));
  }

  private requireEnabled(): void {
    if (!this.config.appsec.enabled) {
      throw new AppsecDisabledError(
        "Application security is off, so appsec.db is not opened. Turn it on in Settings > Application security, with [appsec] enabled = true in config.toml, or with GITLIB_APPSEC_ENABLED=true.",
      );
    }
  }

  private withConnection<T>(operation: (db: DatabaseSync) => T, readOnly = false): T {
    this.requireEnabled();
    const db = new DatabaseSync(this.path, { timeout: BUSY_TIMEOUT_MS, readOnly });
    try {
      db.exec("PRAGMA foreign_keys = ON");
      // Without this, INSERT OR REPLACE deletes the row it replaces without firing the append-only delete trigger.
      db.exec("PRAGMA recursive_triggers = ON");
      return operation(db);
    } finally {
      db.close();
    }
  }

  /** `BEGIN IMMEDIATE` takes the write lock first, so the CLI and the web server cannot read the same newest time. */
  private transaction<T>(operation: (db: DatabaseSync) => T): T {
    return this.withConnection((db) => {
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

  /** Runs `operation` on a read-only connection: for reads, including "as of" queries `readAsOf` does not cover. */
  read<T>(operation: (db: DatabaseSync) => T): T {
    return this.withConnection(operation, true);
  }

  schemaVersion(): number {
    return this.read(appsecSchemaVersion);
  }

  /** gitlib's clock as appsec.db uses it: for comparing with recorded times (a test's clock in tests). */
  now(): Date {
    return this.clock();
  }

  /** Must run inside `transaction`: the newest time is read and the row written under the same write lock. */
  private insertRecording(
    db: DatabaseSync,
    row: { kind: RecordingKind; actor: Actor; source: string; outcome: RecordingOutcome | null; startId: number | null; detail?: RecordingDetail },
  ): Recording {
    if (!(RECORDING_KINDS as readonly string[]).includes(row.kind)) {
      throw new AppsecRecordingError(`${JSON.stringify(row.kind)} is not a recording kind: use ${RECORDING_KINDS.join(", ")}.`);
    }
    if (row.outcome !== null && !(RECORDING_OUTCOMES as readonly string[]).includes(row.outcome)) {
      throw new AppsecRecordingError(`${JSON.stringify(row.outcome)} is not an outcome: use ${RECORDING_OUTCOMES.join(", ")}.`);
    }
    const newest = (db.prepare("SELECT MAX(recorded_at) AS newest FROM recordings").get() as { newest: string | null }).newest;
    const recordedAt = nextRecordedAt(this.clock(), newest);
    const detail = row.detail === undefined ? null : JSON.stringify(row.detail);
    const result = db
      .prepare("INSERT INTO recordings (recorded_at, kind, actor, source, outcome, start_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(recordedAt, row.kind, checkActor(row.actor), checkSource(row.source), row.outcome, row.startId, detail);
    return this.requireRecording(db, Number(result.lastInsertRowid));
  }

  private requireRecording(db: DatabaseSync, id: number): Recording {
    const row = db.prepare("SELECT * FROM recordings WHERE id = ?").get(id) as RecordingRow | undefined;
    if (!row) throw new AppsecRecordingError(`There is no recording ${id}.`);
    return toRecording(row);
  }

  private factWriter(db: DatabaseSync, recording: Recording): FactWriter {
    return {
      recording,
      db,
      insert(table, row) {
        if ("recording_id" in row) throw new AppsecRecordingError("A fact's recording_id is set by its recording; leave it out.");
        const columns = ["recording_id", ...Object.keys(row).map((column) => sqlIdentifier(column, "column name"))];
        const sql = `INSERT INTO ${sqlIdentifier(table, "table name")} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
        return Number(db.prepare(sql).run(recording.id, ...Object.values(row)).lastInsertRowid);
      },
    };
  }

  /**
   * Starts a job: writes its start row now, so a job that never finishes shows as unfinished. End it with `finish`,
   * which writes its outcome and its facts.
   */
  start(input: RecordingInput): Recording {
    notPurge(input.kind);
    return this.transaction((db) => this.insertRecording(db, { ...input, outcome: null, startId: null }));
  }

  /**
   * Ends the job `start` began: appends its outcome row and, in the same transaction, the facts `options.write`
   * writes, so they are recorded at the time the job ended. If `write` throws, nothing is written and the job stays
   * unfinished; call `finish` again with a `failed` outcome to record why.
   */
  finish<T = undefined>(start: Recording | number, outcome: RecordingOutcome, options: FinishOptions<T> = {}): Written<T> {
    const startId = typeof start === "number" ? start : start.id;
    return this.transaction((db) => {
      const begun = this.requireRecording(db, startId);
      if (begun.outcome !== null || begun.startId !== null) {
        throw new AppsecRecordingError(`Recording ${startId} is not a job's start row, so it cannot be finished.`);
      }
      const ended = db.prepare("SELECT id FROM recordings WHERE start_id = ?").get(startId) as { id: number } | undefined;
      if (ended) throw new AppsecRecordingError(`The job started by recording ${startId} already finished (recording ${ended.id}).`);
      const recording = this.insertRecording(db, {
        kind: begun.kind,
        actor: begun.actor,
        source: options.source ?? begun.source,
        outcome,
        startId,
        ...(options.detail === undefined ? {} : { detail: options.detail }),
      });
      const result = options.write ? options.write(this.factWriter(db, recording)) : (undefined as T);
      return { recording, result };
    });
  }

  /**
   * Writes a one-shot recording (outcome `ok` unless given) and, in the same transaction, the facts `write` writes:
   * for something that starts and ends in one write, such as a user's decision or a skipped scan.
   */
  record<T = undefined>(input: RecordingInput & { outcome?: RecordingOutcome }, write?: (facts: FactWriter) => T): Written<T> {
    notPurge(input.kind);
    return this.transaction((db) => {
      const { outcome = "ok", ...rest } = input;
      const recording = this.insertRecording(db, { ...rest, outcome, startId: null });
      const result = write ? write(this.factWriter(db, recording)) : (undefined as T);
      return { recording, result };
    });
  }

  // ---- leases: who is scanning what now, shared by the CLI and the web server (`lease_scans`) ----

  /**
   * Claims `subject` for `holder` until `ttlMs` from now, unless someone else holds a claim that has not lapsed. A
   * holder that crashed cannot block the subject for longer than its claim. Taken inside `BEGIN IMMEDIATE`, so two
   * processes cannot both get it.
   */
  acquireLease(subject: string, holder: string, ttlMs: number): LeaseResult {
    const now = this.clock();
    return this.transaction((db) => {
      const current = readLease(db, subject);
      if (current && current.holder !== holder && Date.parse(current.expiresAt) > now.getTime()) return { acquired: false, heldBy: current };
      const lease: Lease = { subject, holder, takenAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttlMs).toISOString() };
      db.prepare(
        `INSERT INTO ${SCAN_LEASES_TABLE} (subject, holder, taken_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (subject) DO UPDATE SET holder = excluded.holder, taken_at = excluded.taken_at, expires_at = excluded.expires_at`,
      ).run(lease.subject, lease.holder, lease.takenAt, lease.expiresAt);
      return { acquired: true, lease };
    });
  }

  /** Extends `holder`'s claim on `subject` to `ttlMs` from now. False when it no longer holds it (it lapsed and was taken). */
  renewLease(subject: string, holder: string, ttlMs: number): boolean {
    const now = this.clock();
    return this.transaction((db) => {
      const result = db
        .prepare(`UPDATE ${SCAN_LEASES_TABLE} SET expires_at = ? WHERE subject = ? AND holder = ?`)
        .run(new Date(now.getTime() + ttlMs).toISOString(), subject, holder);
      return Number(result.changes) > 0;
    });
  }

  /** Gives the claim back. Does nothing when `holder` no longer holds it. */
  releaseLease(subject: string, holder: string): void {
    this.transaction((db) => void db.prepare(`DELETE FROM ${SCAN_LEASES_TABLE} WHERE subject = ? AND holder = ?`).run(subject, holder));
  }

  /** The claims that have not lapsed, by subject. */
  currentLeases(): Map<string, Lease> {
    const now = this.clock().toISOString();
    return this.read((db) => {
      const rows = db.prepare(`SELECT * FROM ${SCAN_LEASES_TABLE} WHERE expires_at > ? ORDER BY subject`).all(now) as unknown as LeaseRow[];
      return new Map(rows.map((row) => [row.subject, toLease(row)]));
    });
  }

  getRecording(id: number): Recording | null {
    return this.read((db) => {
      const row = db.prepare("SELECT * FROM recordings WHERE id = ?").get(id) as RecordingRow | undefined;
      return row ? toRecording(row) : null;
    });
  }

  /** Jobs and one-shot recordings, newest first. */
  listRuns(query: { kind?: RecordingKind; limit?: number } = {}): RecordedRun[] {
    return this.read((db) => {
      const where = query.kind === undefined ? "" : "WHERE kind = ?";
      const params: SQLInputValue[] = query.kind === undefined ? [] : [query.kind];
      const rows = db
        .prepare(`SELECT * FROM recording_runs ${where} ORDER BY started_at DESC LIMIT ?`)
        .all(...params, query.limit ?? -1) as {
        id: number;
        kind: string;
        actor: string;
        source: string;
        started_at: string;
        ended_at: string | null;
        outcome: string | null;
        outcome_id: number | null;
        detail: string | null;
        outcome_detail: string | null;
      }[];
      return rows.map((row) => ({
        id: Number(row.id),
        kind: row.kind as RecordingKind,
        actor: row.actor as Actor,
        source: row.source,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        outcome: row.outcome as RecordingOutcome | null,
        outcomeId: row.outcome_id === null ? null : Number(row.outcome_id),
        detail: parseDetail(row.detail),
        outcomeDetail: parseDetail(row.outcome_detail),
      }));
    });
  }

  /** What gitlib believed about `spec.table` at `query.asOf`, in force at `query.validAt` (see `asOfSql`). */
  readAsOf<Row = Record<string, SQLInputValue>>(spec: FactTable, query: AsOfQuery = {}): Row[] {
    return this.read((db) => readAsOf<Row>(db, spec, query));
  }

  /**
   * The one way to delete facts, for a secret value stored by mistake or a repository to forget. In one
   * transaction: writes a `purge` start row with the reason, opens the purge gate (which lets fact tables' delete
   * triggers through), runs `remove`, writes the outcome row saying how many rows went from which table (never
   * what they held), and closes the gate. If anything fails, nothing is deleted and nothing is recorded.
   */
  purge(input: PurgeInput, remove: (purge: PurgeContext) => void): PurgeResult {
    if (input.reason.trim() === "") throw new AppsecRecordingError("A purge needs a reason.");
    return this.transaction((db) => {
      const begun = this.insertRecording(db, {
        kind: "purge",
        actor: input.actor,
        source: input.source ?? "purge",
        outcome: null,
        startId: null,
        detail: { reason: input.reason },
      });
      db.prepare(`INSERT INTO ${PURGE_GATE_TABLE} (id, recording_id) VALUES (1, ?)`).run(begun.id);

      const counts = new Map<string, number>();
      remove({
        delete(table, where, ...params) {
          const name = sqlIdentifier(table, "table name");
          if (!isAppendOnly(db, name)) throw new AppsecRecordingError(`${name} is not an appsec fact table, so a purge does not delete from it.`);
          if (where.trim() === "") throw new AppsecRecordingError("A purge deletes only rows it names: give a where condition.");
          // The purge's own start row must survive: it is the record of this purge.
          const guard = name === "recordings" ? ` AND id <> ${begun.id}` : "";
          const rows = Number(db.prepare(`DELETE FROM ${name} WHERE (${where})${guard}`).run(...params).changes);
          counts.set(name, (counts.get(name) ?? 0) + rows);
          return rows;
        },
      });

      const removed = [...counts].map(([table, rows]) => ({ table, rows }));
      const recording = this.insertRecording(db, {
        kind: "purge",
        actor: input.actor,
        source: begun.source,
        outcome: "ok",
        startId: begun.id,
        detail: { reason: input.reason, removed },
      });
      db.prepare(`DELETE FROM ${PURGE_GATE_TABLE} WHERE id = 1`).run();
      return { recording, removed };
    });
  }
}
