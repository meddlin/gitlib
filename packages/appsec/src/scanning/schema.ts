// E5b's schema: which SBOM each scanned commit has, the leases that keep two scans of one copy apart, and indexes for
// reading scans and match runs by what they were about.
//
// The SQL below is applied by appsec migration 4 (../db/migrations.ts). Once that migration has shipped, never change
// this SQL: change the schema with a new migration, as for every appsec migration.

import { appendOnlySql, currentViewSql, SCAN_LEASES_TABLE, type FactTable } from "../db/facts.js";
import { ISO_TIME_GLOB } from "../db/time.js";

/**
 * Which SBOM a commit of a copy has: one row per scan that made one (docs/appsec-time-model.md, "SBOMs are stored once
 * per content"). A rescan with a newer scanner adds a row, and both are kept; the newest row per copy and commit is
 * what gitlib believes.
 */
export const SBOM_OBSERVATIONS: FactTable = { table: "sbom_observations", key: ["copy", "commit_sha"] };

const commitCheck = (column: string) => `length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const timeCheck = (column: string) => `${column} GLOB '${ISO_TIME_GLOB}'`;

export const SCANNING_SCHEMA_SQL = `
  -- One scan of one commit of a copy that made an SBOM: the commit, the SBOM's content hash (the SBOM itself is stored
  -- once per content in sboms, in the same recording when it was new) and the scanner that made it. A scan that failed
  -- or was skipped has only its recordings (kind scan), which is how coverage tells "not scanned" from "nothing found".
  CREATE TABLE sbom_observations (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    -- the copy the commit was read from; a clone (local:…) today
    copy TEXT NOT NULL CHECK (copy GLOB '?*:?*'),
    commit_sha TEXT NOT NULL CHECK (${commitCheck("commit_sha")}),
    sbom_sha256 TEXT NOT NULL REFERENCES sboms (sha256),
    -- the scanner as it reported itself, e.g. syft 1.57.2
    generator TEXT NOT NULL CHECK (generator <> ''),
    generator_version TEXT NOT NULL,
    job_id TEXT NOT NULL CHECK (job_id <> ''),
    -- symbolic links in the commit that pointed outside it, left out of the scanned copy
    skipped_symlinks INTEGER NOT NULL CHECK (skipped_symlinks >= 0),
    -- the runner's clock: source times
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL
  ) STRICT;
  ${appendOnlySql("sbom_observations")}
  ${currentViewSql(SBOM_OBSERVATIONS)}
  CREATE INDEX sbom_observations_by_copy ON sbom_observations (copy, commit_sha);
  CREATE INDEX sbom_observations_by_commit ON sbom_observations (commit_sha);
  CREATE INDEX sbom_observations_by_sbom ON sbom_observations (sbom_sha256);

  -- Who is scanning what now: a claim on a copy (its key) or on a job that must not run twice at once ('rematch'),
  -- shared by the CLI and the web server. Not a fact: a claim lapses at expires_at unless its holder renews it, and is
  -- deleted when the holder is done. A crashed holder blocks nobody for longer than its claim.
  CREATE TABLE ${SCAN_LEASES_TABLE} (
    subject TEXT PRIMARY KEY CHECK (subject <> ''),
    holder TEXT NOT NULL CHECK (holder <> ''),
    taken_at TEXT NOT NULL CHECK (${timeCheck("taken_at")}),
    expires_at TEXT NOT NULL CHECK (${timeCheck("expires_at")})
  ) STRICT;

  -- Coverage reads a copy's scans (kind scan, the copy in the detail) and an SBOM's match runs (kind match).
  CREATE INDEX recordings_scans_by_copy ON recordings (json_extract(detail, '$.copy'), recorded_at) WHERE kind = 'scan';
  CREATE INDEX recordings_matches_by_sbom ON recordings (json_extract(detail, '$.sbom'), recorded_at) WHERE kind = 'match';
`;
