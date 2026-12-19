import type { DatabaseSync } from "node:sqlite";
import { GitLibError } from "@gitlib/core";
import { DEPENDENCIES_SCHEMA_SQL, PROJECT_COMPONENTS_SQL } from "../dependencies/schema.js";
import { FINDINGS_SCHEMA_SQL } from "../findings/schema.js";
import { IMAGES_SCHEMA_SQL } from "../images/schema.js";
import { ISSUES_SCHEMA_SQL } from "../issues/schema.js";
import { SCANNING_SCHEMA_SQL } from "../scanning/schema.js";
import { SECRETS_SCHEMA_SQL } from "../secrets/schema.js";
import {
  COPY_LINEAGES,
  COPY_REMOTES,
  FORGE_COPIES,
  LOCAL_COPIES,
  REF_OBSERVATIONS,
  RELEASES,
  WATCHED_COPIES,
} from "../identities/schema.js";
import { appendOnlySql, currentViewSql, factTableProblems, PURGE_GATE_TABLE } from "./facts.js";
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

/** A full lowercase commit id, SHA-1 or SHA-256 (docs/appsec-identities.md, "Other identities"). */
const commitCheck = (column: string) => `length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const LOCAL_COPY = "GLOB 'local:?*'";
const ANY_COPY = "GLOB '?*:?*'";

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
  {
    version: 2,
    name: "identities and the watched list",
    sql: `
      -- E3 (docs/appsec-identities.md). A copy is one place a history lives, named by a copy key: local:<uuid> for a
      -- clone on this machine (an ID gitlib assigns, kept across moves) and <provider>:<host>:<numeric id> for a
      -- repository on GitHub or GitLab. Paths and slugs are data, never keys.

      -- Where each local copy is, by its path under a scan root as \`gitlib list\` shows it. A new row per move.
      CREATE TABLE local_copies (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${LOCAL_COPY}),
        path TEXT NOT NULL CHECK (path <> '')
      ) STRICT;
      ${appendOnlySql("local_copies")}
      ${currentViewSql(LOCAL_COPIES)}
      CREATE INDEX local_copies_by_copy ON local_copies (copy);

      -- A repository on a forge, keyed by the forge's numeric repository ID. The slug (owner/repo) is what it was
      -- called when gitlib looked; a new row when the slug, default branch or address changes.
      CREATE TABLE forge_copies (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab')),
        host TEXT NOT NULL CHECK (host <> '' AND host = lower(host)),
        repo_id INTEGER NOT NULL CHECK (repo_id > 0),
        slug TEXT NOT NULL CHECK (slug <> ''),
        default_branch TEXT,
        web_url TEXT,
        CHECK (copy = provider || ':' || host || ':' || repo_id)
      ) STRICT;
      ${appendOnlySql("forge_copies")}
      ${currentViewSql(FORGE_COPIES)}
      CREATE INDEX forge_copies_by_copy ON forge_copies (copy);

      -- Which forge repository a local copy's remote names: how a clone is linked to the repository it tracks
      -- (origin) and any others (upstream). Remote URLs are never stored: they can carry credentials.
      CREATE TABLE copy_remotes (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${LOCAL_COPY}),
        remote TEXT NOT NULL CHECK (remote <> ''),
        forge_copy TEXT NOT NULL CHECK (forge_copy ${ANY_COPY} AND forge_copy NOT ${LOCAL_COPY}),
        unlinked INTEGER NOT NULL DEFAULT 0 CHECK (unlinked IN (0, 1))
      ) STRICT;
      ${appendOnlySql("copy_remotes")}
      ${currentViewSql(COPY_REMOTES)}
      CREATE INDEX copy_remotes_by_copy ON copy_remotes (copy, remote);

      -- Which lineage a copy belongs to: the first-parent root of its default branch (decision 1), the branch it was
      -- reached from, and every root reachable from that branch (a JSON array, kept as data). A copy without a
      -- lineage root (shallow, no default branch, no commits) has no row: a fact with no stable key is not recorded.
      CREATE TABLE copy_lineages (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${ANY_COPY}),
        lineage_root TEXT NOT NULL CHECK (${commitCheck("lineage_root")}),
        default_branch TEXT NOT NULL CHECK (default_branch GLOB 'refs/?*'),
        roots TEXT NOT NULL CHECK (json_valid(roots) AND json_type(roots) = 'array')
      ) STRICT;
      ${appendOnlySql("copy_lineages")}
      ${currentViewSql(COPY_LINEAGES)}
      CREATE INDEX copy_lineages_by_copy ON copy_lineages (copy);
      CREATE INDEX copy_lineages_by_root ON copy_lineages (lineage_root);

      -- The watched list (v1.0 watches only repos you add). Removing a repo is a row with removed = 1.
      CREATE TABLE watched_copies (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${LOCAL_COPY}),
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
      ) STRICT;
      ${appendOnlySql("watched_copies")}
      ${currentViewSql(WATCHED_COPIES)}
      CREATE INDEX watched_copies_by_copy ON watched_copies (copy);

      -- The refs followed on each copy (the default branch and every tag) and the commit each points at. A row when a
      -- ref is first seen, points somewhere new, or goes (gone = 1, with the commit it last pointed at). Which syncs
      -- looked, and when, are their recordings.
      CREATE TABLE ref_observations (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${ANY_COPY}),
        ref TEXT NOT NULL CHECK (ref GLOB 'refs/?*'),
        commit_sha TEXT NOT NULL CHECK (${commitCheck("commit_sha")}),
        gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))
      ) STRICT;
      ${appendOnlySql("ref_observations")}
      ${currentViewSql(REF_OBSERVATIONS)}
      CREATE INDEX ref_observations_by_copy ON ref_observations (copy, ref);

      -- Releases (copy + tag name, plus the forge's release ID where there is one) and their ship time, one row per
      -- source (time model decision 2). Precedence is by source, manual > forge > tag_seen, not by the newest row.
      -- Only tag_seen is approximate.
      CREATE TABLE releases (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${ANY_COPY}),
        tag TEXT NOT NULL CHECK (tag <> ''),
        source TEXT NOT NULL CHECK (source IN ('manual', 'forge', 'tag_seen')),
        shipped_at TEXT NOT NULL CHECK (shipped_at GLOB '${ISO_TIME_GLOB}'),
        approximate INTEGER NOT NULL CHECK (approximate = (source = 'tag_seen')),
        forge_release_id INTEGER CHECK (forge_release_id IS NULL OR (source = 'forge' AND forge_release_id > 0)),
        retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1))
      ) STRICT;
      ${appendOnlySql("releases")}
      ${currentViewSql(RELEASES)}
      CREATE INDEX releases_by_copy ON releases (copy, tag);
    `,
  },
  // ---- E5a (dependencies and SBOM, content-keyed half): one migration, after E3's ----
  {
    version: 3,
    name: "SBOMs, advisory versions and match runs (E5a)",
    sql: DEPENDENCIES_SCHEMA_SQL,
  },
  // ---- E5b (dependencies and SBOM, commit half): which SBOM each scanned commit has, and scan leases ----
  {
    version: 4,
    name: "SBOM observations and scan leases (E5b)",
    sql: SCANNING_SCHEMA_SQL,
  },
  // ---- E5 step 5 and E6 (dependency issues and triage): issues, occurrence links, merges, OpenVEX statements and alias
  // corrections. A parallel branch may add a migration too: whichever merges second renumbers to the next free number.
  {
    version: 5,
    name: "issues, occurrence links and triage (E5 step 5, E6)",
    sql: ISSUES_SCHEMA_SQL,
  },
  // ---- The repository's own packages in SBOMs (lockfile roots, workspace members, local directories): marked by the
  // scan runner, kept in the SBOM, left out of matching. Whichever parallel branch merges second renumbers.
  {
    version: 6,
    name: "the repository's own packages in SBOMs",
    sql: PROJECT_COMPONENTS_SQL,
  },
  // ---- E8 (secrets): Gitleaks findings by keyed hash, the history scanned, and rotation status. Slice 5 (code,
  // infrastructure and containers) may add a migration in parallel: whichever merges second renumbers.
  {
    version: 7,
    name: "secret findings, scanned history and rotation status (E8)",
    sql: SECRETS_SCHEMA_SQL,
  },
  // Slice 5 (E9, E10): code and infrastructure findings, after slice 4's secrets.
  {
    version: 8,
    name: "code and infrastructure findings, rules and rule aliases (E9, E10)",
    sql: FINDINGS_SCHEMA_SQL,
  },
  {
    version: 9,
    name: "base images: Dockerfile FROMs, registry resolutions and image SBOMs (E10)",
    sql: IMAGES_SCHEMA_SQL,
  },
  // ---- After v1.0: a tag already there when its copy was first synced gets its own date as an approximate ship time.
  // SQLite cannot change a CHECK in place, so releases is rebuilt with every row (and its id) kept. DROP TABLE's
  // implicit delete fires no triggers, and nothing references releases.
  {
    version: 10,
    name: "tag_date release source (time model decision 2, after v1.0)",
    sql: `
      DROP VIEW releases_current;
      ALTER TABLE releases RENAME TO releases_before_10;

      -- As migration 2's, plus tag_date: for a tag already there when gitlib first synced its copy, the annotated
      -- tag's tagger date, else its commit's committer date. Precedence is manual > forge > tag_date > tag_seen;
      -- tag_date and tag_seen are approximate.
      CREATE TABLE releases (
        id INTEGER PRIMARY KEY,
        recording_id INTEGER NOT NULL REFERENCES recordings (id),
        copy TEXT NOT NULL CHECK (copy ${ANY_COPY}),
        tag TEXT NOT NULL CHECK (tag <> ''),
        source TEXT NOT NULL CHECK (source IN ('manual', 'forge', 'tag_date', 'tag_seen')),
        shipped_at TEXT NOT NULL CHECK (shipped_at GLOB '${ISO_TIME_GLOB}'),
        approximate INTEGER NOT NULL CHECK (approximate = (source IN ('tag_date', 'tag_seen'))),
        forge_release_id INTEGER CHECK (forge_release_id IS NULL OR (source = 'forge' AND forge_release_id > 0)),
        retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1))
      ) STRICT;
      INSERT INTO releases (id, recording_id, copy, tag, source, shipped_at, approximate, forge_release_id, retracted)
        SELECT id, recording_id, copy, tag, source, shipped_at, approximate, forge_release_id, retracted FROM releases_before_10;
      DROP TABLE releases_before_10;
      ${appendOnlySql("releases")}
      ${currentViewSql(RELEASES)}
      CREATE INDEX releases_by_copy ON releases (copy, tag);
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
