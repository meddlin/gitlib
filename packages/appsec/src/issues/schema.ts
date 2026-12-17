// Issues and triage (E5 step 5, E6): what you triage, which issue each occurrence belongs to, and your decisions about
// them, as appsec migration 5.
//
// The SQL below is applied by that migration (../db/migrations.ts). Once it has shipped, never change this SQL: change
// the schema with a new migration, as for every appsec migration.

import { appendOnlySql, currentViewSql, type FactTable } from "../db/facts.js";
import { ISO_TIME_GLOB } from "../db/time.js";

/** The kinds of issue v1.0 has (docs/appsec-identities.md, "Findings: issues and occurrences"). Slice 3 records dependencies. */
export const ISSUE_KINDS = ["dependency", "secret", "code", "infrastructure"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

/** OpenVEX statuses. `not_affected` and `fixed` close an issue; `affected` and `under_investigation` leave it open. */
export const VEX_STATUSES = ["not_affected", "affected", "fixed", "under_investigation"] as const;
export type VexStatus = (typeof VEX_STATUSES)[number];

/** OpenVEX justifications, for `not_affected` only. */
export const VEX_JUSTIFICATIONS = [
  "component_not_present",
  "vulnerable_code_not_present",
  "vulnerable_code_not_in_execute_path",
  "vulnerable_code_cannot_be_controlled_by_adversary",
  "inline_mitigations_already_exist",
] as const;
export type VexJustification = (typeof VEX_JUSTIFICATIONS)[number];

/** A statement's scope: every copy of the issue's lineage (the default), or one copy, which takes precedence for it. */
export const LINEAGE_SCOPE = "lineage";

/** One row per issue, written when the first occurrence is sorted into it (or a split makes it). */
export const ISSUES: FactTable = { table: "issues", key: ["issue"] };
/** Which issue each occurrence belongs to. The newest row per occurrence is the link gitlib believes. */
export const ISSUE_LINKS: FactTable = { table: "issue_links", key: ["occurrence"] };
/** "This issue is the same as that one": merged into another issue; `retracted` undoes it. */
export const ISSUE_MERGES: FactTable = { table: "issue_merges", key: ["issue"], retracted: "retracted" };
/** OpenVEX statements (suppressions), per issue and scope, valid over an interval; `retracted` withdraws one. */
export const ISSUE_STATEMENTS: FactTable = {
  table: "issue_statements",
  key: ["issue", "scope"],
  retracted: "retracted",
  valid: { from: "valid_from", to: "valid_to" },
};
/** Your corrections to the feed's aliases, which take precedence over them; `retracted` withdraws one. */
export const ALIAS_CORRECTIONS: FactTable = { table: "advisory_alias_corrections", key: ["advisory_a", "advisory_b"], retracted: "retracted" };

const sha256Check = (column: string) => `length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const commitCheck = (column: string) => `length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const timeCheck = (column: string) => `${column} GLOB '${ISO_TIME_GLOB}'`;
const kindCheck = (column: string) => `${column} IN (${ISSUE_KINDS.map((kind) => `'${kind}'`).join(", ")})`;
const statusCheck = `status IN (${VEX_STATUSES.map((status) => `'${status}'`).join(", ")})`;
const justificationCheck = `justification IN (${VEX_JUSTIFICATIONS.map((value) => `'${value}'`).join(", ")})`;
const objectCheck = (column: string) => `json_valid(${column}) AND json_type(${column}) = 'object'`;

export const ISSUES_SCHEMA_SQL = `
  -- An issue: what you triage and suppress (docs/appsec-identities.md, "Findings: issues and occurrences"). Its key is a
  -- SHA-256 over its kind and the parts it is made of (issues.ts, issueKey), so every kind shares one table: for a
  -- dependency, lineage + manifest path + package (purl without version) + the first advisory id sorted into it. The
  -- parts are kept as JSON. One row per issue, written when gitlib first sorts an occurrence into it or a split makes it.
  CREATE TABLE issues (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    issue TEXT NOT NULL UNIQUE CHECK (${sha256Check("issue")}),
    kind TEXT NOT NULL CHECK (${kindCheck("kind")}),
    -- the lineage it belongs to; NULL only for secrets, which are one issue per secret across every repository
    lineage_root TEXT CHECK (lineage_root IS NULL OR (${commitCheck("lineage_root")})),
    -- what the key is made of, e.g. {"manifest", "package", "advisory"} for a dependency
    parts TEXT NOT NULL CHECK (${objectCheck("parts")}),
    CHECK (kind = 'secret' OR lineage_root IS NOT NULL)
  ) STRICT;
  ${appendOnlySql("issues")}
  ${currentViewSql(ISSUES)}
  CREATE INDEX issues_by_lineage ON issues (lineage_root, kind);

  -- Which issue an occurrence belongs to: a recorded fact, so the sorting rules can improve and you can split an issue
  -- without rewriting history. Its key is a SHA-256 over the occurrence's kind and parts. A dependency occurrence is one
  -- package of an SBOM (by position) affected by one advisory, within one lineage: content-keyed like the SBOM, so every
  -- commit of that lineage whose SBOM it is has it, and a re-match that reports it again adds nothing. Secrets and code
  -- findings (later slices) are occurrences at a commit. A new row when the occurrence is first sorted, when the rules
  -- that sorted it change (method 'rules', their version in rules), or when you split it off (method 'split').
  CREATE TABLE issue_links (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    occurrence TEXT NOT NULL CHECK (${sha256Check("occurrence")}),
    kind TEXT NOT NULL CHECK (${kindCheck("kind")}),
    issue TEXT NOT NULL REFERENCES issues (issue),
    lineage_root TEXT CHECK (lineage_root IS NULL OR (${commitCheck("lineage_root")})),
    -- dependencies: the SBOM the occurrence is in
    sbom_sha256 TEXT REFERENCES sboms (sha256),
    -- secrets and code findings: the commit it is at
    commit_sha TEXT CHECK (commit_sha IS NULL OR (${commitCheck("commit_sha")})),
    -- what the occurrence is, e.g. {"position", "advisory", "ecosystem", "name", "version", "manifest", "package"}
    parts TEXT NOT NULL CHECK (${objectCheck("parts")}),
    method TEXT NOT NULL CHECK (method IN ('rules', 'split')),
    rules INTEGER CHECK ((method = 'rules') = (rules IS NOT NULL AND rules > 0)),
    CHECK (sbom_sha256 IS NOT NULL OR commit_sha IS NOT NULL)
  ) STRICT;
  ${appendOnlySql("issue_links")}
  ${currentViewSql(ISSUE_LINKS)}
  CREATE INDEX issue_links_by_occurrence ON issue_links (occurrence);
  CREATE INDEX issue_links_by_issue ON issue_links (issue);
  CREATE INDEX issue_links_by_sbom ON issue_links (sbom_sha256, lineage_root);

  -- "This issue is the same as that one": issue is merged into into_issue, so it is triaged as into_issue (whose
  -- statements apply to both) and new occurrences sorted into it show there too. A row with retracted = 1 undoes the
  -- merge (into_issue says what it was merged into). Only issues of one kind and one lineage are merged.
  CREATE TABLE issue_merges (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    issue TEXT NOT NULL REFERENCES issues (issue),
    into_issue TEXT NOT NULL REFERENCES issues (issue),
    reason TEXT,
    retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1)),
    CHECK (issue <> into_issue)
  ) STRICT;
  ${appendOnlySql("issue_merges")}
  ${currentViewSql(ISSUE_MERGES)}
  CREATE INDEX issue_merges_by_issue ON issue_merges (issue);
  CREATE INDEX issue_merges_by_target ON issue_merges (into_issue);

  -- A statement about an issue, as OpenVEX has them: a status, a justification (not_affected only), your reason (its
  -- impact or action statement), and when it is in force. Scope 'lineage' covers every copy of the issue's lineage (the
  -- default); a copy key covers that copy alone and takes precedence there. valid_from defaults to the recording's time;
  -- an earlier one is backdated, which reads work out by comparing the two (time model decision 4). valid_to is when it
  -- expires (NULL: never). A row with retracted = 1 withdraws the statement for that issue and scope ("unsuppress").
  CREATE TABLE issue_statements (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    issue TEXT NOT NULL REFERENCES issues (issue),
    scope TEXT NOT NULL CHECK (scope = '${LINEAGE_SCOPE}' OR scope GLOB '?*:?*'),
    status TEXT NOT NULL CHECK (${statusCheck}),
    justification TEXT CHECK (justification IS NULL OR (${justificationCheck} AND status = 'not_affected')),
    reason TEXT CHECK (reason IS NULL OR reason <> ''),
    valid_from TEXT NOT NULL CHECK (${timeCheck("valid_from")}),
    valid_to TEXT CHECK (valid_to IS NULL OR (${timeCheck("valid_to")} AND valid_to > valid_from)),
    retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1)),
    -- OpenVEX: not_affected needs a justification or an impact statement, affected an action statement
    CHECK (retracted = 1 OR status <> 'not_affected' OR justification IS NOT NULL OR reason IS NOT NULL),
    CHECK (retracted = 1 OR status <> 'affected' OR reason IS NOT NULL)
  ) STRICT;
  ${appendOnlySql("issue_statements")}
  ${currentViewSql(ISSUE_STATEMENTS)}
  CREATE INDEX issue_statements_by_issue ON issue_statements (issue, scope);

  -- Your corrections to the feed's aliases (docs/appsec-identities.md, "Vulnerabilities"): 'same' puts two advisories in
  -- one vulnerability whatever the aliases say, 'different' keeps them apart. They apply everywhere groups are worked
  -- out, as of the same time. The pair is stored in id order. retracted = 1 withdraws a correction.
  CREATE TABLE advisory_alias_corrections (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    advisory_a TEXT NOT NULL CHECK (advisory_a <> ''),
    advisory_b TEXT NOT NULL CHECK (advisory_b <> ''),
    kind TEXT NOT NULL CHECK (kind IN ('same', 'different')),
    reason TEXT CHECK (reason IS NULL OR reason <> ''),
    retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1)),
    CHECK (advisory_a < advisory_b)
  ) STRICT;
  ${appendOnlySql("advisory_alias_corrections")}
  ${currentViewSql(ALIAS_CORRECTIONS)}
`;
