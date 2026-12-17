// Secrets (E8): what Gitleaks found in watched repositories' history, which history has been scanned, and the
// rotation status you set on each secret, as appsec migration 7.
//
// No table here holds a secret's value or the code around it, and none ever may: a secret is named by its keyed hash
// (`secret_hash`, HMAC-SHA256 made in the scan runner with the secret-hashing key) and the id of the key that made it.
//
// The SQL below is applied by that migration (../db/migrations.ts). Once it has shipped, never change this SQL: change
// the schema with a new migration, as for every appsec migration.

import { appendOnlySql, currentViewSql, type FactTable } from "../db/facts.js";
import { ISO_TIME_GLOB } from "../db/time.js";

/** One place a secret was committed: a Gitleaks finding, keyed by its occurrence. Written once per occurrence. */
export const SECRET_FINDINGS: FactTable = { table: "secret_findings", key: ["occurrence"] };
/** "The history behind this commit has been scanned for secrets", per lineage: where the next scan stops. */
export const SECRET_SCAN_HEADS: FactTable = { table: "secret_scan_heads", key: ["lineage_root", "commit_sha"] };
/** The rotation status you set on a secret issue; the newest row per issue is the status now. */
export const SECRET_ROTATIONS: FactTable = { table: "secret_rotations", key: ["issue"] };

/**
 * Where a secret stands: not rotated yet (the status of a secret nobody has looked at), being rotated, rotated, or not
 * a secret at all (a test value, a placeholder). `rotated` and `not_a_secret` close the issue.
 */
export const ROTATION_STATUSES = ["not_rotated", "in_progress", "rotated", "not_a_secret"] as const;
export type RotationStatus = (typeof ROTATION_STATUSES)[number];
export const CLOSING_ROTATION_STATUSES: readonly RotationStatus[] = ["rotated", "not_a_secret"];

/** The recording kind of a secret scan (its start and outcome rows), and of a skipped one. */
export const SECRET_SCAN_KIND = "secret_scan";

const sha256Check = (column: string) => `length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const commitCheck = (column: string) => `length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const keyIdCheck = (column: string) => `length(${column}) = 16 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const timeCheck = (column: string) => `${column} GLOB '${ISO_TIME_GLOB}'`;
const statusCheck = `status IN (${ROTATION_STATUSES.map((status) => `'${status}'`).join(", ")})`;

export const SECRETS_SCHEMA_SQL = `
  -- One place a secret was committed: what Gitleaks reported, without the secret. The occurrence key is a SHA-256 over
  -- the lineage, commit, file, position, rule and hash (secrets/findings.ts), so a scan that covers a commit again adds
  -- nothing. The issue it belongs to is in issue_links (kind 'secret', commit_sha set); one issue per secret_hash and
  -- rule across every repository. Gitleaks' own fingerprint (commit:file:rule:line) is kept as data only: it changes when
  -- a line moves, so it never names an issue.
  CREATE TABLE secret_findings (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    occurrence TEXT NOT NULL UNIQUE CHECK (${sha256Check("occurrence")}),
    -- the lineage whose history it was found in, and the copy it was read through
    lineage_root TEXT NOT NULL CHECK (${commitCheck("lineage_root")}),
    copy TEXT NOT NULL CHECK (copy GLOB '?*:?*'),
    commit_sha TEXT NOT NULL CHECK (${commitCheck("commit_sha")}),
    file TEXT NOT NULL,
    start_line INTEGER NOT NULL CHECK (start_line >= 0),
    end_line INTEGER NOT NULL CHECK (end_line >= 0),
    start_column INTEGER NOT NULL CHECK (start_column >= 0),
    end_column INTEGER NOT NULL CHECK (end_column >= 0),
    -- the Gitleaks rule that matched, e.g. github-pat, and its description
    rule TEXT NOT NULL CHECK (rule <> ''),
    description TEXT,
    -- HMAC-SHA256 of the secret with the secret-hashing key, and the id of that key
    secret_hash TEXT NOT NULL CHECK (${sha256Check("secret_hash")}),
    key_id TEXT NOT NULL CHECK (${keyIdCheck("key_id")}),
    entropy REAL,
    fingerprint TEXT NOT NULL,
    -- the commit's date as Gitleaks gave it: a source time, for showing only
    commit_date TEXT
  ) STRICT;
  ${appendOnlySql("secret_findings")}
  ${currentViewSql(SECRET_FINDINGS)}
  CREATE INDEX secret_findings_by_hash ON secret_findings (secret_hash, rule);
  CREATE INDEX secret_findings_by_lineage ON secret_findings (lineage_root);

  -- The history behind commit_sha has been scanned for secrets in this lineage (with what earlier rows covered): the
  -- next scan of the lineage starts after it. One row per commit a secret scan included, written when the scan ended,
  -- with the scanner and the key it hashed with. A commit whose history was not scanned has no row.
  CREATE TABLE secret_scan_heads (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    lineage_root TEXT NOT NULL CHECK (${commitCheck("lineage_root")}),
    commit_sha TEXT NOT NULL CHECK (${commitCheck("commit_sha")}),
    copy TEXT NOT NULL CHECK (copy GLOB '?*:?*'),
    scanner TEXT NOT NULL CHECK (scanner <> ''),
    scanner_version TEXT NOT NULL,
    key_id TEXT NOT NULL CHECK (${keyIdCheck("key_id")}),
    job_id TEXT NOT NULL CHECK (job_id <> '')
  ) STRICT;
  ${appendOnlySql("secret_scan_heads")}
  ${currentViewSql(SECRET_SCAN_HEADS)}
  CREATE INDEX secret_scan_heads_by_lineage ON secret_scan_heads (lineage_root, commit_sha);

  -- Where a secret stands: the rotation status you set on its issue, with your reason, and since when it holds
  -- (valid_from: the recording's time unless you say it happened earlier, which reads flag as backdated). A new row
  -- replaces the status; the rows are the history. not_a_secret needs a reason.
  CREATE TABLE secret_rotations (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    issue TEXT NOT NULL REFERENCES issues (issue),
    status TEXT NOT NULL CHECK (${statusCheck}),
    reason TEXT CHECK (reason IS NULL OR reason <> ''),
    valid_from TEXT NOT NULL CHECK (${timeCheck("valid_from")}),
    CHECK (status <> 'not_a_secret' OR reason IS NOT NULL)
  ) STRICT;
  ${appendOnlySql("secret_rotations")}
  ${currentViewSql(SECRET_ROTATIONS)}
  CREATE INDEX secret_rotations_by_issue ON secret_rotations (issue);

  -- A copy's secret scans (kind secret_scan, the copy in the detail), as coverage reads them.
  CREATE INDEX recordings_secret_scans_by_copy ON recordings (json_extract(detail, '$.copy'), recorded_at) WHERE kind = '${SECRET_SCAN_KIND}';
`;
