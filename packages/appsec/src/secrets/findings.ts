// Secret findings and their issues (E8 step 3), on slice 3a's occurrence-to-issue pipeline (`sortOccurrences`).
//
// - **An issue is one secret, across every repository** (identities decision 4): its key is the issue key of kind
//   `secret` with no lineage, over the Gitleaks rule and the secret's keyed hash. The same key committed in three
//   repositories, or in two files of one, is one issue with occurrences in each.
// - **An occurrence is one place it was committed:** lineage, commit, file, line and column, rule and hash. Gitleaks'
//   fingerprint (`commit:file:rule:line`) is kept with it as data, never as a key.
// - **The rules take the natural key only:** an occurrence goes to the issue its own key names, recorded or new. There
//   is nothing to group by, as dependency issues group aliases; merging two secret issues (one credential matched by two
//   rules, say) is yours to do.

import type { AppsecDatabase, FactWriter } from "../db/database.js";
import { issueKey, occurrenceKey } from "../issues/keys.js";
import { linksOf, type SortableOccurrence, type SortingRules } from "../issues/sorting.js";
import type { SecretFinding } from "../scan-runner/contract.js";
import { SECRET_FINDINGS } from "./schema.js";

/** The version of the secret rules below. Links sorted by older rules are sorted again. */
export const SECRET_RULES_VERSION = 1;

/** What a secret issue's key is made of. Neither part is the secret: the hash is keyed (HMAC), and it is not shown. */
export interface SecretIssueParts {
  /** The Gitleaks rule that found it. */
  rule: string;
  /** The secret's keyed hash. */
  hash: string;
}

export const secretIssueKey = (parts: SecretIssueParts): string => issueKey("secret", null, [parts.rule, parts.hash]);

/** One place a secret was committed, as recorded. */
export interface SecretOccurrence {
  /** Its key (`secretOccurrenceKey`). */
  key: string;
  lineage: string;
  /** The copy it was read through. */
  copy: string;
  commit: string;
  file: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  rule: string;
  description: string | null;
  hash: string;
  keyId: string;
  entropy: number | null;
  fingerprint: string;
  commitDate: string | null;
}

export function secretOccurrenceKey(lineage: string, finding: Pick<SecretFinding, "commit" | "file" | "startLine" | "startColumn" | "rule" | "secretHash">): string {
  return occurrenceKey("secret", lineage, [finding.commit, finding.file, finding.startLine, finding.startColumn, finding.rule, finding.secretHash]);
}

/** A runner's finding as the occurrence it records, in `lineage`, read through `copy`, hashed with key `keyId`. */
export function secretOccurrence(lineage: string, copy: string, keyId: string, finding: SecretFinding): SecretOccurrence {
  return {
    key: secretOccurrenceKey(lineage, finding),
    lineage,
    copy,
    commit: finding.commit,
    file: finding.file,
    startLine: finding.startLine,
    endLine: finding.endLine,
    startColumn: finding.startColumn,
    endColumn: finding.endColumn,
    rule: finding.rule,
    description: finding.description === "" ? null : finding.description,
    hash: finding.secretHash,
    keyId,
    entropy: Number.isFinite(finding.entropy) ? finding.entropy : null,
    fingerprint: finding.fingerprint,
    commitDate: finding.commitDate,
  };
}

/** An occurrence as the pipeline sorts it: no lineage, since a secret issue belongs to none. */
export const sortableSecret = (occurrence: SecretOccurrence): SortableOccurrence => ({
  key: occurrence.key,
  kind: "secret",
  lineage: null,
  sbom: null,
  commit: occurrence.commit,
  parts: { lineage: occurrence.lineage, commit: occurrence.commit, file: occurrence.file, line: occurrence.startLine, column: occurrence.startColumn, rule: occurrence.rule },
  issue: { key: secretIssueKey({ rule: occurrence.rule, hash: occurrence.hash }), parts: { rule: occurrence.rule, hash: occurrence.hash } },
});

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The rules for secret issues: the natural key, recorded or new (see the top of this file). */
export const secretRules: SortingRules = {
  kind: "secret",
  version: SECRET_RULES_VERSION,
  takenBy: (occurrence, issues) => (issues.some((issue) => issue.issue === occurrence.issue.key) ? occurrence.issue.key : null),
  compare: (a, b) => compareText(a.issue.key, b.issue.key) || compareText(a.key, b.key),
};

/** Writes the occurrences not recorded yet, in `facts`'s recording. Returns those it wrote. */
export function writeSecretFindings(facts: FactWriter, occurrences: readonly SecretOccurrence[]): SecretOccurrence[] {
  if (occurrences.length === 0) return [];
  const known = new Set(
    (
      facts.db
        .prepare(`SELECT occurrence FROM ${SECRET_FINDINGS.table} WHERE occurrence IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(occurrences.map((occurrence) => occurrence.key))) as { occurrence: string }[]
    ).map((row) => row.occurrence),
  );
  const fresh = [...new Map(occurrences.filter((occurrence) => !known.has(occurrence.key)).map((occurrence) => [occurrence.key, occurrence])).values()];
  for (const occurrence of fresh) {
    facts.insert(SECRET_FINDINGS.table, {
      occurrence: occurrence.key,
      lineage_root: occurrence.lineage,
      copy: occurrence.copy,
      commit_sha: occurrence.commit,
      file: occurrence.file,
      start_line: occurrence.startLine,
      end_line: occurrence.endLine,
      start_column: occurrence.startColumn,
      end_column: occurrence.endColumn,
      rule: occurrence.rule,
      description: occurrence.description,
      secret_hash: occurrence.hash,
      key_id: occurrence.keyId,
      entropy: occurrence.entropy,
      fingerprint: occurrence.fingerprint,
      commit_date: occurrence.commitDate,
    });
  }
  return fresh;
}

interface FindingRow {
  occurrence: string;
  lineage_root: string;
  copy: string;
  commit_sha: string;
  file: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  rule: string;
  description: string | null;
  secret_hash: string;
  key_id: string;
  entropy: number | null;
  fingerprint: string;
  commit_date: string | null;
  recorded_at: string;
}

export interface RecordedSecretOccurrence extends SecretOccurrence {
  /** When gitlib recorded it: the end of the scan that found it. */
  recordedAt: string;
}

const toOccurrence = (row: FindingRow): RecordedSecretOccurrence => ({
  key: row.occurrence,
  lineage: row.lineage_root,
  copy: row.copy,
  commit: row.commit_sha,
  file: row.file,
  startLine: Number(row.start_line),
  endLine: Number(row.end_line),
  startColumn: Number(row.start_column),
  endColumn: Number(row.end_column),
  rule: row.rule,
  description: row.description,
  hash: row.secret_hash,
  keyId: row.key_id,
  entropy: row.entropy === null ? null : Number(row.entropy),
  fingerprint: row.fingerprint,
  commitDate: row.commit_date,
  recordedAt: row.recorded_at,
});

/** Recorded secret occurrences: every one, or those in `lineages`, oldest first. */
export function secretOccurrences(db: AppsecDatabase | FactWriter["db"], options: { lineages?: readonly string[] } = {}): RecordedSecretOccurrence[] {
  const where = options.lineages ? "WHERE finding.lineage_root IN (SELECT value FROM json_each(?))" : "";
  const params = options.lineages ? [JSON.stringify([...new Set(options.lineages)])] : [];
  const sql = `SELECT finding.*, recording.recorded_at AS recorded_at
     FROM ${SECRET_FINDINGS.table} finding JOIN recordings recording ON recording.id = finding.recording_id
     ${where} ORDER BY recording.recorded_at, finding.id`;
  const rows = ("read" in db ? db.read((conn) => conn.prepare(sql).all(...params)) : db.prepare(sql).all(...params)) as unknown as FindingRow[];
  return rows.map(toOccurrence);
}

/** Recorded secret occurrences with no link, or one from older rules. */
export function unsortedSecretOccurrences(db: AppsecDatabase | FactWriter["db"]): RecordedSecretOccurrence[] {
  const all = secretOccurrences(db);
  const links = linksOf(db, all.map((occurrence) => occurrence.key));
  return all.filter((occurrence) => {
    const link = links.get(occurrence.key);
    return !link || (link.method === "rules" && (link.rules ?? 0) < SECRET_RULES_VERSION);
  });
}
