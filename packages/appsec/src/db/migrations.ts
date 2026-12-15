import type { DatabaseSync } from "node:sqlite";
import { GitLibError } from "@gitlib/core";
import { appendOnlySql, factTableProblems, PURGE_GATE_TABLE } from "./facts.js";
import { ISO_TIME_GLOB } from "./time.js";

export class AppsecSchemaError extends GitLibError {}

export interface AppsecMigration {
  /** 1-based and contiguous; stored in `PRAGMA user_version` once applied. */
  version: number;
  name: string;
  sql: string;
}

/** The actor prefixes from docs/appsec-identities.md. */
export const ACTOR_KINDS = ["user", "job", "scanner", "agent"] as const;

const actorCheck = ACTOR_KINDS.map((kind) => `actor GLOB '${kind}:?*'`).join(" OR ");

/**
 * Append-only, like planning's: a migration that has shipped is never edited, because appsec's facts cannot be
 * rebuilt. Fix a mistake with a new migration.
 *
 * Every table a migration creates is a fact table and must get `appendOnlySql` (and usually `currentViewSql`),
 * unless it is derived data named `derived_…`; the runner refuses a migration that leaves a fact table without its
 * triggers. Fact tables have `id INTEGER PRIMARY KEY` and `recording_id INTEGER NOT NULL REFERENCES recordings (id)`.
 * See docs/appsec-time-model.md.
 */
export const APPSEC_MIGRATIONS: readonly AppsecMigration[] = [
  {
    version: 1,
    name: "recordings and purge",
    sql: `
      -- One row per act of writing facts. A job writes a start row (outcome NULL) when it begins and an outcome row
      -- (start_id = the start row) when it ends, with the facts it found; a start row with no outcome row is a job
      -- that has not finished, or that stopped without recording why. Something that happens in one write (a
      -- user's decision, a skipped attempt) is one row with its outcome and no start_id.
      --
      -- recorded_at is gitlib's clock when the row was written, strictly increasing: the writer takes the later of
      -- the clock and the newest recorded_at + 1 ms inside BEGIN IMMEDIATE, and the trigger below refuses anything
      -- else. A fact's recorded time is that of the recording it references, so facts written when a job ends are
      -- recorded when it ended, not when it started.
      CREATE TABLE recordings (
        id INTEGER PRIMARY KEY,
        recorded_at TEXT NOT NULL UNIQUE CHECK (recorded_at GLOB '${ISO_TIME_GLOB}'),
        -- scan | match | advisory_sync | user | job | purge; checked by @gitlib/appsec, so a new kind needs no migration
        kind TEXT NOT NULL CHECK (kind <> '' AND kind NOT GLOB '*[^a-z_]*'),
        -- who or what wrote it: user:…, job:…, scanner:… or agent:…
        actor TEXT NOT NULL CHECK (${actorCheck}),
        -- where the facts came from, e.g. the scanner, its version and its database version. An outcome row may be
        -- more exact than its start row, because a scanner reports its version when it finishes.
        source TEXT NOT NULL CHECK (source <> ''),
        outcome TEXT CHECK (outcome IN ('ok', 'partial', 'failed', 'skipped')),
        start_id INTEGER UNIQUE REFERENCES recordings (id),
        -- JSON; never secret values or the code around them
        detail TEXT CHECK (detail IS NULL OR json_valid(detail)),
        CHECK (start_id IS NULL OR outcome IS NOT NULL)
      ) STRICT;

      CREATE TRIGGER recordings_never_go_back BEFORE INSERT ON recordings
      WHEN NEW.recorded_at <= (SELECT MAX(recorded_at) FROM recordings)
      BEGIN SELECT RAISE(ABORT, 'recordings.recorded_at must be later than every earlier recording'); END;

      CREATE TRIGGER recordings_outcome_ends_a_start BEFORE INSERT ON recordings
      WHEN NEW.start_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM recordings
        WHERE id = NEW.start_id AND outcome IS NULL AND kind = NEW.kind AND actor = NEW.actor
      )
      BEGIN SELECT RAISE(ABORT, 'an outcome row must end a start row of the same kind and actor'); END;

      -- Holds one row only while a purge runs, inside the purge's own transaction. While it exists, fact tables'
      -- delete triggers let deletes through. The triggers below make a purge record itself: it can only begin
      -- after its start row is written, and only end after its outcome row is.
      CREATE TABLE ${PURGE_GATE_TABLE} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        recording_id INTEGER NOT NULL REFERENCES recordings (id)
      ) STRICT;

      CREATE TRIGGER purge_starts_recorded BEFORE INSERT ON ${PURGE_GATE_TABLE}
      WHEN NOT EXISTS (
        SELECT 1 FROM recordings WHERE id = NEW.recording_id AND kind = 'purge' AND outcome IS NULL
      )
      BEGIN SELECT RAISE(ABORT, 'a purge must write its purge recording before it deletes anything'); END;

      CREATE TRIGGER purge_ends_recorded BEFORE DELETE ON ${PURGE_GATE_TABLE}
      WHEN NOT EXISTS (SELECT 1 FROM recordings WHERE start_id = OLD.recording_id)
      BEGIN SELECT RAISE(ABORT, 'a purge must record what it removed before it ends'); END;

      CREATE TRIGGER purge_gate_fixed BEFORE UPDATE ON ${PURGE_GATE_TABLE}
      BEGIN SELECT RAISE(ABORT, '${PURGE_GATE_TABLE} cannot be changed, only added and removed by a purge'); END;

      ${appendOnlySql("recordings")}

      -- One row per job or one-shot recording: when it started and ended, and its outcome (NULL until it finishes).
      CREATE VIEW recording_runs AS
      SELECT run.id AS id,
             run.kind AS kind,
             run.actor AS actor,
             COALESCE(done.source, run.source) AS source,
             run.recorded_at AS started_at,
             CASE WHEN run.outcome IS NULL THEN done.recorded_at ELSE run.recorded_at END AS ended_at,
             COALESCE(run.outcome, done.outcome) AS outcome,
             CASE WHEN run.outcome IS NULL THEN done.id ELSE run.id END AS outcome_id,
             run.detail AS detail,
             done.detail AS outcome_detail
      FROM recordings run
      LEFT JOIN recordings done ON done.start_id = run.id
      WHERE run.start_id IS NULL;
    `,
  },
];

export const APPSEC_LATEST_SCHEMA_VERSION = APPSEC_MIGRATIONS[APPSEC_MIGRATIONS.length - 1]!.version;

export function appsecSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return Number(row.user_version);
}

/**
 * Brings appsec.db up to the newest migration, one `BEGIN IMMEDIATE` transaction per migration, as planning does.
 * After each migration the fact tables are checked (`factTableProblems`), so a migration that adds a table without
 * its append-only triggers rolls back instead of shipping.
 */
export function migrateAppsec(db: DatabaseSync, migrations: readonly AppsecMigration[] = APPSEC_MIGRATIONS): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new AppsecSchemaError(
        `Appsec migrations must be numbered 1, 2, 3, … in order; found ${migration.version} at position ${index + 1}.`,
      );
    }
  });

  const latest = migrations.length;
  const current = appsecSchemaVersion(db);
  if (current > latest) {
    throw new AppsecSchemaError(
      `appsec.db is at schema version ${current}, newer than this gitlib understands (${latest}). Upgrade gitlib rather than opening it with an older build.`,
    );
  }

  for (const migration of migrations.slice(current)) {
    // IMMEDIATE takes the write lock up front, so the CLI and the web app starting at the same time cannot both
    // apply the same migration; the loser re-checks the version once it has the lock.
    db.exec("BEGIN IMMEDIATE");
    try {
      if (appsecSchemaVersion(db) < migration.version) {
        db.exec(migration.sql);
        const problems = factTableProblems(db);
        if (problems.length > 0) throw new AppsecSchemaError(problems.join("; "));
        db.exec(`PRAGMA user_version = ${migration.version}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      const reason = error instanceof Error ? error.message : String(error);
      throw new AppsecSchemaError(`Appsec migration ${migration.version} (${migration.name}) failed: ${reason}`, { cause: error });
    }
  }
}
