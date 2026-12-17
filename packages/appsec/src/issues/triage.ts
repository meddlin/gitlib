// Triage (E6 steps 1–2): OpenVEX statements about issues (suppressions), merging and splitting issues. Each is one
// `user` recording (source `gitlib triage`) whose actor is the person, through the client they used (`user:web`,
// `user:cli`: there is no login yet), with what was done in its detail.

import { GitLibError } from "@gitlib/core";
import type { DatabaseSync } from "node:sqlite";
import type { Actor, AppsecDatabase, FactWriter } from "../db/database.js";
import { readAsOf } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import { copyLineages, readerOf } from "../identities/read.js";
import { TRIAGE_SOURCE } from "./aliases.js";
import { dependencyIssueKey, issueHandle, MIN_ISSUE_PREFIX, type DependencyIssueParts } from "./keys.js";
import {
  ISSUE_LINKS,
  ISSUE_MERGES,
  ISSUE_STATEMENTS,
  ISSUES,
  LINEAGE_SCOPE,
  VEX_JUSTIFICATIONS,
  VEX_STATUSES,
  type IssueKind,
  type VexJustification,
  type VexStatus,
} from "./schema.js";

export class AppsecTriageError extends GitLibError {}

type Reader = AppsecDatabase | DatabaseSync;
const rowsOf = <Row>(db: Reader, spec: Parameters<typeof readAsOf>[1], query: Parameters<typeof readAsOf>[2] = {}): Row[] =>
  "readAsOf" in db ? db.readAsOf<Row>(spec, query) : readAsOf<Row>(db, spec, query);

/** An issue as recorded. */
export interface IssueRecord {
  issue: string;
  kind: IssueKind;
  lineage: string | null;
  parts: Record<string, unknown>;
  /** When gitlib first recorded it: its first-seen time. */
  recordedAt: string;
  recordingId: number;
}

interface IssueRow {
  issue: string;
  kind: IssueKind;
  lineage_root: string | null;
  parts: string;
  recorded_at: string;
  recording_id: number;
}

const toIssue = (row: IssueRow): IssueRecord => ({
  issue: row.issue,
  kind: row.kind,
  lineage: row.lineage_root,
  parts: JSON.parse(row.parts) as Record<string, unknown>,
  recordedAt: row.recorded_at,
  recordingId: Number(row.recording_id),
});

/** The recorded issues named, by key. */
export function issuesByKey(db: Reader, issues: readonly string[]): Map<string, IssueRecord> {
  if (issues.length === 0) return new Map();
  return new Map(rowsOf<IssueRow>(db, ISSUES, { keys: { issue: [...new Set(issues)] } }).map((row) => [row.issue, toIssue(row)]));
}

/** The issue a key or a prefix of one (at least 6 characters, as the pages and the CLI show them) names. */
export function resolveIssue(db: AppsecDatabase, selector: string): IssueRecord {
  const prefix = selector.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(prefix) || prefix.length < MIN_ISSUE_PREFIX) {
    throw new AppsecTriageError(`${JSON.stringify(selector)} is not an issue: give its id as the Security tab or \`gitlib appsec issues list\` shows it.`);
  }
  const rows = db.read(
    (conn) =>
      conn
        .prepare(
          `SELECT issue.*, recording.recorded_at AS recorded_at FROM issues issue JOIN recordings recording ON recording.id = issue.recording_id
           WHERE issue.issue >= ? AND issue.issue < ? ORDER BY issue.issue LIMIT 2`,
        )
        .all(prefix, `${prefix}g`) as unknown as IssueRow[],
  );
  if (rows.length === 0) throw new AppsecTriageError(`There is no issue ${prefix}.`);
  if (rows.length > 1) throw new AppsecTriageError(`${prefix} names more than one issue: give more of its id.`);
  return toIssue(rows[0]!);
}

/** The current merges: issue → the issue it is merged into. */
export function currentMerges(db: Reader): Map<string, string> {
  return new Map(rowsOf<{ issue: string; into_issue: string }>(db, ISSUE_MERGES).map((row) => [row.issue, row.into_issue]));
}

/** The issue `issue` is triaged as: itself, or the issue it is merged into (following merges of merges). */
export function canonicalIssue(merges: ReadonlyMap<string, string>, issue: string): string {
  let current = issue;
  const seen = new Set<string>([current]);
  for (let next = merges.get(current); next !== undefined && !seen.has(next); next = merges.get(current)) {
    current = next;
    seen.add(current);
  }
  return current;
}

const cleanReason = (reason: string | null | undefined): string | null => {
  const text = reason?.trim() ?? "";
  return text === "" ? null : text.slice(0, 2_000);
};

const triage = <T>(db: AppsecDatabase, actor: Actor, detail: Record<string, unknown>, write: (facts: FactWriter) => T): T =>
  db.record({ kind: "user", actor, source: TRIAGE_SOURCE, detail }, write).result;

// ---- statements (suppressions) ----

export interface StatementInput {
  status: VexStatus;
  /** Required for `not_affected` unless a reason is given; only for `not_affected`. */
  justification?: VexJustification | null;
  /** Your own words: the impact statement (`not_affected`) or action statement (`affected`, where it is required). */
  reason?: string | null;
  /** When it starts to hold. Default: now (the recording's time). Earlier is backdated, and shown as such. */
  validFrom?: Date | string | null;
  /** When it expires. Default: never. */
  validTo?: Date | string | null;
  /** A copy key: the statement covers that copy only, ahead of a lineage-wide one. Default: every copy of the lineage. */
  copy?: string | null;
}

export interface StatementWritten {
  /** The issue it was recorded on: the one given, or the issue that one is merged into. */
  issue: string;
  scope: string;
  recordedAt: string;
  validFrom: string;
  backdated: boolean;
}

function checkStatement(input: StatementInput): { status: VexStatus; justification: VexJustification | null; reason: string | null } {
  if (!(VEX_STATUSES as readonly string[]).includes(input.status)) {
    throw new AppsecTriageError(`${JSON.stringify(input.status)} is not an OpenVEX status: use ${VEX_STATUSES.join(", ")}.`);
  }
  const justification = input.justification ?? null;
  if (justification !== null && !(VEX_JUSTIFICATIONS as readonly string[]).includes(justification)) {
    throw new AppsecTriageError(`${JSON.stringify(justification)} is not an OpenVEX justification: use ${VEX_JUSTIFICATIONS.join(", ")}.`);
  }
  if (justification !== null && input.status !== "not_affected") throw new AppsecTriageError("Only a not_affected statement takes a justification.");
  const reason = cleanReason(input.reason);
  if (input.status === "not_affected" && justification === null && reason === null) {
    throw new AppsecTriageError("Say why it is not affected: choose a justification or write a reason.");
  }
  if (input.status === "affected" && reason === null) throw new AppsecTriageError("Say what is being done about it: an affected statement needs a reason.");
  return { status: input.status, justification, reason };
}

/** The scope of a statement on `issue`: the lineage, or `copy` if it is a copy of the issue's lineage. */
function scopeFor(db: DatabaseSync, issue: IssueRecord, copy: string | null | undefined): string {
  if (!copy) return LINEAGE_SCOPE;
  const lineage = copyLineages(readerOf(db)).get(copy)?.lineage_root;
  if (!lineage || lineage !== issue.lineage) throw new AppsecTriageError(`${copy} is not a copy of this issue's repository, so the statement cannot be scoped to it.`);
  return copy;
}

/**
 * Records an OpenVEX statement about an issue (on the issue it is merged into, if it is merged), for its whole lineage or
 * one copy. Replaces the statement of the same issue and scope.
 */
export function recordStatement(db: AppsecDatabase, issueKey: string, input: StatementInput, options: { actor: Actor }): StatementWritten {
  const checked = checkStatement(input);
  const validFrom = input.validFrom ? isoTime(input.validFrom) : null;
  const validTo = input.validTo ? isoTime(input.validTo) : null;
  return triage(db, options.actor, { action: "statement", issue: issueKey, status: checked.status, ...(input.copy ? { copy: input.copy } : {}) }, (facts) => {
    const issue = issuesByKey(facts.db, [canonicalIssue(currentMerges(facts.db), issueKey)]).values().next().value;
    if (!issue) throw new AppsecTriageError(`There is no issue ${issueHandle(issueKey)}.`);
    if (issue.kind === "secret") {
      throw new AppsecTriageError(`Issue ${issueHandle(issue.issue)} is a secret: set its rotation status instead of an OpenVEX statement.`);
    }
    const scope = scopeFor(facts.db, issue, input.copy);
    const from = validFrom ?? facts.recording.recordedAt;
    if (validTo !== null && validTo <= from) throw new AppsecTriageError("A statement must expire after it starts.");
    facts.insert(ISSUE_STATEMENTS.table, {
      issue: issue.issue,
      scope,
      status: checked.status,
      justification: checked.justification,
      reason: checked.reason,
      valid_from: from,
      valid_to: validTo,
      retracted: 0,
    });
    return { issue: issue.issue, scope, recordedAt: facts.recording.recordedAt, validFrom: from, backdated: from < facts.recording.recordedAt };
  });
}

/**
 * Withdraws the statement on an issue (or the issue it is merged into) for its lineage or one copy ("unsuppress"), so
 * the issue is open again there. Throws when there is none.
 */
export function withdrawStatement(
  db: AppsecDatabase,
  issueKey: string,
  options: { actor: Actor; copy?: string | null; reason?: string | null },
): { issue: string; scope: string } {
  return triage(db, options.actor, { action: "withdraw", issue: issueKey, ...(options.copy ? { copy: options.copy } : {}) }, (facts) => {
    const issue = issuesByKey(facts.db, [canonicalIssue(currentMerges(facts.db), issueKey)]).values().next().value;
    if (!issue) throw new AppsecTriageError(`There is no issue ${issueHandle(issueKey)}.`);
    const scope = scopeFor(facts.db, issue, options.copy);
    const current = rowsOf<{ status: VexStatus }>(facts.db, ISSUE_STATEMENTS, { keys: { issue: issue.issue, scope } })[0];
    if (!current) {
      throw new AppsecTriageError(`Issue ${issueHandle(issue.issue)} has no statement ${scope === LINEAGE_SCOPE ? "for its whole repository" : `for ${scope}`} to withdraw.`);
    }
    facts.insert(ISSUE_STATEMENTS.table, {
      issue: issue.issue,
      scope,
      status: current.status,
      justification: null,
      reason: cleanReason(options.reason),
      valid_from: facts.recording.recordedAt,
      valid_to: null,
      retracted: 1,
    });
    return { issue: issue.issue, scope };
  });
}

// ---- merging and splitting ----

/**
 * Merges `issueKey` into `intoKey` (or the issue that one is merged into): from now on it is triaged as that issue, whose
 * statements cover both, and its occurrences show there. Both must be issues of one kind and one repository (lineage).
 */
export function mergeIssue(db: AppsecDatabase, issueKey: string, intoKey: string, options: { actor: Actor; reason?: string | null }): { issue: string; into: string } {
  return triage(db, options.actor, { action: "merge", issue: issueKey, into: intoKey }, (facts) => {
    const merges = currentMerges(facts.db);
    const target = canonicalIssue(merges, intoKey);
    const found = issuesByKey(facts.db, [issueKey, target]);
    const issue = found.get(issueKey);
    const into = found.get(target);
    if (!issue) throw new AppsecTriageError(`There is no issue ${issueHandle(issueKey)}.`);
    if (!into) throw new AppsecTriageError(`There is no issue ${issueHandle(intoKey)}.`);
    if (canonicalIssue(merges, issueKey) === target) throw new AppsecTriageError(`Issue ${issueHandle(issueKey)} is already triaged as ${issueHandle(target)}.`);
    if (issue.kind !== into.kind || issue.lineage !== into.lineage) {
      throw new AppsecTriageError("Only issues of the same kind in the same repository can be merged.");
    }
    facts.insert(ISSUE_MERGES.table, { issue: issueKey, into_issue: target, reason: cleanReason(options.reason), retracted: 0 });
    return { issue: issueKey, into: target };
  });
}

/** Undoes the merge of `issueKey`, so it is its own issue again, with its own statements. Throws when it is not merged. */
export function unmergeIssue(db: AppsecDatabase, issueKey: string, options: { actor: Actor; reason?: string | null }): { issue: string; from: string } {
  return triage(db, options.actor, { action: "unmerge", issue: issueKey }, (facts) => {
    const into = currentMerges(facts.db).get(issueKey);
    if (into === undefined) throw new AppsecTriageError(`Issue ${issueHandle(issueKey)} is not merged into another issue.`);
    facts.insert(ISSUE_MERGES.table, { issue: issueKey, into_issue: into, reason: cleanReason(options.reason), retracted: 1 });
    return { issue: issueKey, from: into };
  });
}

/**
 * Splits the occurrences of `advisory` out of dependency issue `issueKey` into their own issue (lineage, manifest,
 * package and that advisory), for when the rules put an advisory into an issue it does not belong to. New occurrences of
 * that advisory go to the new issue from then on. To take apart issues that were merged, unmerge them instead.
 */
export function splitIssue(
  db: AppsecDatabase,
  issueKey: string,
  advisory: string,
  options: { actor: Actor; reason?: string | null },
): { issue: string; into: string; moved: number } {
  return triage(db, options.actor, { action: "split", issue: issueKey, advisory, reason: cleanReason(options.reason) }, (facts) => {
    const issue = issuesByKey(facts.db, [issueKey]).get(issueKey);
    if (!issue) throw new AppsecTriageError(`There is no issue ${issueHandle(issueKey)}.`);
    if (issue.kind !== "dependency" || issue.lineage === null) throw new AppsecTriageError("Only dependency issues are split by advisory.");
    const parts = issue.parts as unknown as DependencyIssueParts;
    if (parts.advisory === advisory) {
      throw new AppsecTriageError(`${advisory} is the advisory issue ${issueHandle(issueKey)} is keyed by; split another advisory out of it.`);
    }
    const links = facts.db
      .prepare(`SELECT * FROM issue_links_current WHERE issue = ? AND json_extract(parts, '$.advisory') = ?`)
      .all(issueKey, advisory) as { occurrence: string; kind: string; lineage_root: string | null; sbom_sha256: string | null; commit_sha: string | null; parts: string }[];
    if (links.length === 0) throw new AppsecTriageError(`Issue ${issueHandle(issueKey)} has no occurrence of ${advisory} to split off.`);
    const newParts: DependencyIssueParts = { manifest: parts.manifest, package: parts.package, advisory };
    const into = dependencyIssueKey(issue.lineage, newParts);
    if (!issuesByKey(facts.db, [into]).has(into)) {
      facts.insert(ISSUES.table, { issue: into, kind: "dependency", lineage_root: issue.lineage, parts: JSON.stringify(newParts) });
    }
    for (const link of links) {
      facts.insert(ISSUE_LINKS.table, {
        occurrence: link.occurrence,
        kind: link.kind,
        issue: into,
        lineage_root: link.lineage_root,
        sbom_sha256: link.sbom_sha256,
        commit_sha: link.commit_sha,
        parts: link.parts,
        method: "split",
        rules: null,
      });
    }
    return { issue: issueKey, into, moved: links.length };
  });
}
