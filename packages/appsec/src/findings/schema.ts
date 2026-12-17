// Code and infrastructure findings (E9, E10): what a scan of a commit found, stored once per content like SBOMs; which
// commit each scan read; the rules scanners reported; and which rules are the same rule under a new id. Applied as
// appsec migration 8.
//
// The SQL below is applied by that migration (../db/migrations.ts). Once it has shipped, never change this SQL: change
// the schema with a new migration, as for every appsec migration.

import { appendOnlySql, currentViewSql, type FactTable } from "../db/facts.js";

/** The kinds of scan whose findings live here. */
export const FINDING_KINDS = ["code", "infrastructure"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** One row per set of findings, keyed by the hash of its normalised content. */
export const FINDING_SETS: FactTable = { table: "finding_sets", key: ["sha256"] };
/** The findings of each set, in the order hashed. */
export const FINDING_SET_ITEMS: FactTable = { table: "finding_set_items", key: ["set_sha256", "position"] };
/** Which set of findings a scan of a commit made, per kind. The newest row per copy, commit and kind is what gitlib believes. */
export const FINDING_OBSERVATIONS: FactTable = { table: "finding_observations", key: ["copy", "commit_sha", "kind"] };
/** A rule as a scanner first reported it, with the stable ids it gives it. */
export const SCAN_RULES: FactTable = { table: "scan_rules", key: ["scanner", "rule"] };
/** "Rule `rule` is rule `alias_of` under a new id"; `retracted` withdraws it. */
export const RULE_ALIASES: FactTable = { table: "rule_aliases", key: ["scanner", "rule", "alias_of"], retracted: "retracted" };

const sha256Check = (column: string) => `length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const commitCheck = (column: string) => `length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const kindCheck = (column: string) => `${column} IN (${FINDING_KINDS.map((kind) => `'${kind}'`).join(", ")})`;
const objectCheck = (column: string) => `json_valid(${column}) AND json_type(${column}) = 'object'`;
const arrayCheck = (column: string) => `json_valid(${column}) AND json_type(${column}) = 'array'`;

export const FINDINGS_SCHEMA_SQL = `
  -- What one kind of scan (code, infrastructure) found in one commit, stored once per content: sha256 is the hash of the
  -- normalised findings (findings/store.ts), so a tip that moves without changing what is found adds no new set. The
  -- commits it was found in are linked by finding_observations. Never the code a finding matched: only where it is and
  -- a fingerprint the scan runner made of it.
  CREATE TABLE finding_sets (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    sha256 TEXT NOT NULL UNIQUE CHECK (${sha256Check("sha256")}),
    kind TEXT NOT NULL CHECK (${kindCheck("kind")}),
    -- the version of gitlib's normalisation that produced sha256 (store.ts, FINDINGS_NORMALISATION)
    normalisation INTEGER NOT NULL CHECK (normalisation > 0),
    finding_count INTEGER NOT NULL CHECK (finding_count >= 0)
  ) STRICT;
  ${appendOnlySql("finding_sets")}
  ${currentViewSql(FINDING_SETS)}

  -- The findings of a set, in the order hashed: the scanner and its rule's id, the file (a repository path) and where in
  -- it, the fingerprint of the matched lines (the scan runner's, from the clean copy of the commit), the resource an
  -- infrastructure scanner named (a Terraform resource, a Compose service), the scanner's severity and the rule's
  -- title. detail is JSON: the rule's stable ids (ruleAliases), CWE and OWASP ids, links, and for infrastructure the
  -- configuration type and the check's description.
  CREATE TABLE finding_set_items (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    set_sha256 TEXT NOT NULL REFERENCES finding_sets (sha256),
    position INTEGER NOT NULL CHECK (position >= 0),
    scanner TEXT NOT NULL CHECK (scanner <> ''),
    rule TEXT NOT NULL CHECK (rule <> ''),
    file TEXT NOT NULL CHECK (file <> '' AND file NOT GLOB '/*'),
    start_line INTEGER CHECK (start_line IS NULL OR start_line >= 0),
    end_line INTEGER CHECK (end_line IS NULL OR end_line >= 0),
    start_column INTEGER CHECK (start_column IS NULL OR start_column >= 0),
    end_column INTEGER CHECK (end_column IS NULL OR end_column >= 0),
    fingerprint TEXT CHECK (fingerprint IS NULL OR (${sha256Check("fingerprint")})),
    resource TEXT CHECK (resource IS NULL OR resource <> ''),
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
    title TEXT NOT NULL CHECK (title <> ''),
    detail TEXT NOT NULL CHECK (${objectCheck("detail")}),
    UNIQUE (set_sha256, position)
  ) STRICT;
  ${appendOnlySql("finding_set_items")}
  ${currentViewSql(FINDING_SET_ITEMS)}
  CREATE INDEX finding_set_items_by_rule ON finding_set_items (scanner, rule);

  -- One scan of one commit of a copy that ran to its end, per kind: the set of findings it made (stored in the same
  -- recording when it was new), the scanners and rules as they reported themselves, and the files renamed since the
  -- base commit the scan was compared with (the copy's previous scan of the same kind), which is how a finding in a
  -- renamed file keeps its issue. A scan that failed has only its recordings (kind scan).
  CREATE TABLE finding_observations (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    copy TEXT NOT NULL CHECK (copy GLOB '?*:?*'),
    commit_sha TEXT NOT NULL CHECK (${commitCheck("commit_sha")}),
    kind TEXT NOT NULL CHECK (${kindCheck("kind")}),
    set_sha256 TEXT NOT NULL REFERENCES finding_sets (sha256),
    -- JSON: [{ "name", "version" }] for each scanner that ran, and [{ "name", "version", "commit", "count" }] for
    -- each set of rules
    tools TEXT NOT NULL CHECK (${arrayCheck("tools")}),
    rules TEXT NOT NULL CHECK (${arrayCheck("rules")}),
    job_id TEXT NOT NULL CHECK (job_id <> ''),
    -- what the scanner could not read or parse, counted by kind of error (JSON object)
    errors TEXT NOT NULL CHECK (${objectCheck("errors")}),
    -- the commit renames were worked out from, and [{ "from", "to" }]; both NULL without one
    base_commit TEXT CHECK (base_commit IS NULL OR (${commitCheck("base_commit")})),
    renames TEXT CHECK (renames IS NULL OR (${arrayCheck("renames")})),
    skipped_symlinks INTEGER NOT NULL CHECK (skipped_symlinks >= 0),
    -- the runner's clock: source times
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    CHECK ((base_commit IS NULL) = (renames IS NULL))
  ) STRICT;
  ${appendOnlySql("finding_observations")}
  ${currentViewSql(FINDING_OBSERVATIONS)}
  CREATE INDEX finding_observations_by_copy ON finding_observations (copy, kind, commit_sha);
  CREATE INDEX finding_observations_by_commit ON finding_observations (commit_sha, kind);
  CREATE INDEX finding_observations_by_set ON finding_observations (set_sha256);

  -- A rule as a scanner first reported it: its title, the rules it came with (e.g. "gitlab-sast-rules v2.10.3"), and
  -- the stable ids the rules give it (GitLab's primary ids, Trivy's check namespace), which stay the same when the rule
  -- is renamed. One row per scanner and rule, written the first time a scan reports it.
  CREATE TABLE scan_rules (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    scanner TEXT NOT NULL CHECK (scanner <> ''),
    rule TEXT NOT NULL CHECK (rule <> ''),
    aliases TEXT NOT NULL CHECK (${arrayCheck("aliases")}),
    rules_version TEXT NOT NULL,
    title TEXT NOT NULL
  ) STRICT;
  ${appendOnlySql("scan_rules")}
  ${currentViewSql(SCAN_RULES)}

  -- "Rule rule is rule alias_of under a new id": an issue keyed by either takes findings of both. Recorded by a scan
  -- when a rule it reports for the first time has a stable id that an older rule had, under rules of another version
  -- (a scanner or rules upgrade renamed it), or by you. retracted = 1 withdraws it.
  CREATE TABLE rule_aliases (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    scanner TEXT NOT NULL CHECK (scanner <> ''),
    rule TEXT NOT NULL CHECK (rule <> ''),
    alias_of TEXT NOT NULL CHECK (alias_of <> ''),
    reason TEXT CHECK (reason IS NULL OR reason <> ''),
    retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1)),
    CHECK (rule <> alias_of)
  ) STRICT;
  ${appendOnlySql("rule_aliases")}
  ${currentViewSql(RULE_ALIASES)}
`;
