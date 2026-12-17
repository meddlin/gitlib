// Storing what a code or infrastructure scan found: the set of findings once per content, an observation tying it to
// the commit, and the rules the scanners reported (with a rule alias when a rules upgrade renamed one).

import { createHash } from "node:crypto";
import { GitLibError } from "@gitlib/core";
import type { SQLInputValue } from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import type { Actor, AppsecDatabase, FactWriter } from "../db/database.js";
import { readAsOf } from "../db/facts.js";
import type { CodeResult, FindingSeverity, InfrastructureResult, Rename, RulesInfo, ToolInfo } from "../scan-runner/contract.js";
import { FINDING_OBSERVATIONS, FINDING_SET_ITEMS, FINDING_SETS, RULE_ALIASES, SCAN_RULES, type FindingKind } from "./schema.js";

/** A rule alias that cannot be recorded or withdrawn as asked. */
export class AppsecRuleError extends GitLibError {}

/** The source of recordings you make about rules (aliases by hand). */
export const RULES_SOURCE = "gitlib rules";

/** The version of the normalisation below. A change to what is hashed gets a new version (and new hashes). */
export const FINDINGS_NORMALISATION = 1;

/** What a finding's `detail` holds. */
export interface FindingDetail {
  /** Stable ids the rules give the rule (GitLab's primary ids, Trivy's check namespace). */
  ruleAliases: string[];
  cwe: string[];
  owasp: string[];
  references: string[];
  /** Infrastructure: the kind of configuration, e.g. "dockerfile", "kubernetes", "terraform", "compose". */
  type?: string;
  /** Infrastructure: what the check is about, in the scanner's words (the same for every finding of the check). */
  description?: string;
}

/** One finding as gitlib stores it. Never code: where it is, and the runner's fingerprint of it. */
export interface StoredFinding {
  scanner: string;
  rule: string;
  /** A repository path, no leading slash. */
  file: string;
  startLine: number | null;
  endLine: number | null;
  startColumn: number | null;
  endColumn: number | null;
  fingerprint: string | null;
  resource: string | null;
  severity: FindingSeverity;
  title: string;
  detail: FindingDetail;
}

export interface FindingSet {
  sha256: string;
  kind: FindingKind;
  /** In the order hashed: by file, line, column, rule, fingerprint, resource. */
  findings: StoredFinding[];
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const compareNumber = (a: number | null, b: number | null): number => (a ?? -1) - (b ?? -1);
const sortedUnique = (values: readonly string[]): string[] => [...new Set(values)].sort(compareText);

function canonicalDetail(detail: FindingDetail): FindingDetail {
  const out: FindingDetail = {
    ruleAliases: sortedUnique(detail.ruleAliases),
    cwe: sortedUnique(detail.cwe),
    owasp: sortedUnique(detail.owasp),
    references: sortedUnique(detail.references),
  };
  if (detail.type !== undefined) out.type = detail.type;
  if (detail.description !== undefined) out.description = detail.description;
  return out;
}

const compareFindings = (a: StoredFinding, b: StoredFinding): number =>
  compareText(a.file, b.file) ||
  compareNumber(a.startLine, b.startLine) ||
  compareNumber(a.startColumn, b.startColumn) ||
  compareText(a.scanner, b.scanner) ||
  compareText(a.rule, b.rule) ||
  compareText(a.fingerprint ?? "", b.fingerprint ?? "") ||
  compareText(a.resource ?? "", b.resource ?? "") ||
  compareNumber(a.endLine, b.endLine) ||
  compareNumber(a.endColumn, b.endColumn);

/**
 * The findings in a fixed order, with their content hash: SHA-256 over the kind and every stored field of every
 * finding. Two scans that found the same things (of any commit) make one set.
 */
export function normaliseFindings(kind: FindingKind, findings: readonly StoredFinding[]): FindingSet {
  const sorted = findings.map((finding) => ({ ...finding, detail: canonicalDetail(finding.detail) })).sort(compareFindings);
  const rows = sorted.map((finding) => [
    finding.scanner,
    finding.rule,
    finding.file,
    finding.startLine,
    finding.endLine,
    finding.startColumn,
    finding.endColumn,
    finding.fingerprint,
    finding.resource,
    finding.severity,
    finding.title,
    finding.detail,
  ]);
  const sha256 = createHash("sha256").update(`gitlib-findings-v${FINDINGS_NORMALISATION}\n${kind}\n${JSON.stringify(rows)}`).digest("hex");
  return { sha256, kind, findings: sorted };
}

/** A code scan's findings as gitlib stores them. */
export function codeFindings(result: Pick<CodeResult, "tool" | "findings">): StoredFinding[] {
  return result.findings.map((finding) => ({
    scanner: result.tool.name,
    rule: finding.rule,
    file: finding.file,
    startLine: finding.startLine,
    endLine: finding.endLine,
    startColumn: finding.startColumn,
    endColumn: finding.endColumn,
    fingerprint: finding.fingerprint,
    resource: null,
    severity: finding.severity,
    title: finding.title,
    detail: { ruleAliases: finding.ruleAliases, cwe: finding.cwe, owasp: finding.owasp, references: finding.references },
  }));
}

/** An infrastructure scan's findings as gitlib stores them. */
export function infrastructureFindings(result: Pick<InfrastructureResult, "findings">): StoredFinding[] {
  return result.findings.map((finding) => ({
    scanner: finding.scanner,
    rule: finding.rule,
    file: finding.file,
    startLine: finding.startLine,
    endLine: finding.endLine,
    startColumn: null,
    endColumn: null,
    fingerprint: finding.fingerprint,
    resource: finding.resource,
    severity: finding.severity,
    title: finding.title,
    detail: {
      ruleAliases: finding.ruleAliases,
      cwe: [],
      owasp: [],
      references: finding.references,
      type: finding.type,
      ...(finding.description ? { description: finding.description } : {}),
    },
  }));
}

/** Writes the set and its findings unless a set with the same content is stored. True when it wrote it. */
export function writeFindingSet(facts: FactWriter, set: FindingSet): boolean {
  const known = facts.db.prepare(`SELECT 1 FROM ${FINDING_SETS.table} WHERE sha256 = ?`).get(set.sha256);
  if (known) return false;
  facts.insert(FINDING_SETS.table, { sha256: set.sha256, kind: set.kind, normalisation: FINDINGS_NORMALISATION, finding_count: set.findings.length });
  set.findings.forEach((finding, position) => {
    facts.insert(FINDING_SET_ITEMS.table, {
      set_sha256: set.sha256,
      position,
      scanner: finding.scanner,
      rule: finding.rule,
      file: finding.file,
      start_line: finding.startLine,
      end_line: finding.endLine,
      start_column: finding.startColumn,
      end_column: finding.endColumn,
      fingerprint: finding.fingerprint,
      resource: finding.resource,
      severity: finding.severity,
      title: finding.title,
      detail: JSON.stringify(finding.detail),
    });
  });
  return true;
}

/** What one finished scan of one commit records. */
export interface FindingScanRecord {
  copy: string;
  commit: string;
  kind: FindingKind;
  set: FindingSet;
  tools: ToolInfo[];
  /** The rules each scanner ran with, by scanner name (e.g. opengrep → GitLab's SAST rules). */
  rules: Record<string, RulesInfo>;
  jobId: string;
  errors: Record<string, number>;
  base: string | null;
  renames: Rename[] | null;
  skippedSymlinks: number;
  startedAt: string;
  finishedAt: string;
}

export interface FindingScanWritten {
  /** The set was new and stored by this scan. */
  stored: boolean;
  /** Rules seen for the first time. */
  newRules: number;
  /** Rule aliases recorded: rules a rules upgrade renamed. */
  aliases: { scanner: string; rule: string; aliasOf: string }[];
}

const rulesLabel = (rules: RulesInfo | undefined, tool: ToolInfo | undefined): string =>
  rules ? `${rules.name} ${rules.version}` : tool ? `${tool.name} ${tool.version}` : "";

/** Writes, in the scan's recording, the set (if new), the observation, and the rules it reported. */
export function writeFindingScan(facts: FactWriter, record: FindingScanRecord): FindingScanWritten {
  const stored = writeFindingSet(facts, record.set);
  facts.insert(FINDING_OBSERVATIONS.table, {
    copy: record.copy,
    commit_sha: record.commit,
    kind: record.kind,
    set_sha256: record.set.sha256,
    tools: JSON.stringify(record.tools.map((tool) => ({ name: tool.name, version: tool.version }))),
    rules: JSON.stringify(Object.values(record.rules)),
    job_id: record.jobId,
    errors: JSON.stringify(record.errors),
    base_commit: record.renames === null ? null : record.base,
    renames: record.renames === null || record.base === null ? null : JSON.stringify(record.renames),
    skipped_symlinks: record.skippedSymlinks,
    started_at: record.startedAt,
    finished_at: record.finishedAt,
  });
  const tools = new Map(record.tools.map((tool) => [tool.name, tool]));
  const versionOf = (scanner: string) => rulesLabel(record.rules[scanner], tools.get(scanner));
  const { newRules, aliases } = recordRules(facts, record.set.findings, versionOf);
  return { stored, newRules, aliases };
}

interface ScanRuleRow {
  scanner: string;
  rule: string;
  aliases: string;
  rules_version: string;
  title: string;
}

/**
 * Records each rule `findings` name that no scan reported before, and an alias for each such rule whose stable ids an
 * older rule of the same scanner had under rules of another version: the same rule, renamed by an upgrade. Rules of
 * one version that share a stable id are siblings, not renames, and are left alone; so is a pair whose alias was ever
 * recorded (withdrawn ones included: you said they differ).
 */
export function recordRules(
  facts: FactWriter,
  findings: readonly StoredFinding[],
  versionOf: (scanner: string) => string,
): { newRules: number; aliases: { scanner: string; rule: string; aliasOf: string }[] } {
  const db = facts.db;
  const seen = new Map<string, StoredFinding>();
  for (const finding of findings) if (!seen.has(`${finding.scanner}\u0000${finding.rule}`)) seen.set(`${finding.scanner}\u0000${finding.rule}`, finding);
  if (seen.size === 0) return { newRules: 0, aliases: [] };
  const scanners = [...new Set([...seen.values()].map((finding) => finding.scanner))];
  const known = readAsOf<ScanRuleRow>(db, SCAN_RULES, { keys: { scanner: scanners } });
  const knownKeys = new Set(known.map((row) => `${row.scanner}\u0000${row.rule}`));
  const everAliased = new Set(
    (db.prepare(`SELECT scanner, rule, alias_of FROM ${RULE_ALIASES.table}`).all() as { scanner: string; rule: string; alias_of: string }[]).map(
      (row) => `${row.scanner}\u0000${row.rule}\u0000${row.alias_of}`,
    ),
  );

  let newRules = 0;
  const aliases: { scanner: string; rule: string; aliasOf: string }[] = [];
  for (const [key, finding] of seen) {
    if (knownKeys.has(key)) continue;
    const version = versionOf(finding.scanner);
    facts.insert(SCAN_RULES.table, {
      scanner: finding.scanner,
      rule: finding.rule,
      aliases: JSON.stringify(finding.detail.ruleAliases),
      rules_version: version,
      title: finding.title,
    });
    newRules++;
    const stable = new Set(finding.detail.ruleAliases);
    if (stable.size === 0) continue;
    for (const older of known) {
      if (older.scanner !== finding.scanner || older.rule === finding.rule || older.rules_version === version) continue;
      const shared = (JSON.parse(older.aliases) as string[]).find((id) => stable.has(id));
      if (shared === undefined || everAliased.has(`${finding.scanner}\u0000${finding.rule}\u0000${older.rule}`)) continue;
      facts.insert(RULE_ALIASES.table, {
        scanner: finding.scanner,
        rule: finding.rule,
        alias_of: older.rule,
        reason: `Both rules have the stable id ${shared}; ${older.rule} came with ${older.rules_version || "older rules"}, ${finding.rule} with ${version || "newer ones"}.`,
      });
      aliases.push({ scanner: finding.scanner, rule: finding.rule, aliasOf: older.rule });
    }
  }
  return { newRules, aliases };
}

// ---- reading ----

/** Which set of findings a scanned commit has, for one kind. */
export interface FindingObservation {
  copy: string;
  commit: string;
  kind: FindingKind;
  set: string;
  tools: ToolInfo[];
  rules: RulesInfo[];
  jobId: string;
  errors: Record<string, number>;
  base: string | null;
  renames: Rename[] | null;
  skippedSymlinks: number;
  startedAt: string;
  finishedAt: string;
  recordedAt: string;
  recordingId: number;
}

interface ObservationRow {
  copy: string;
  commit_sha: string;
  kind: FindingKind;
  set_sha256: string;
  tools: string;
  rules: string;
  job_id: string;
  errors: string;
  base_commit: string | null;
  renames: string | null;
  skipped_symlinks: number;
  started_at: string;
  finished_at: string;
  recorded_at: string;
  recording_id: number;
}

const toObservation = (row: ObservationRow): FindingObservation => ({
  copy: row.copy,
  commit: row.commit_sha,
  kind: row.kind,
  set: row.set_sha256,
  tools: JSON.parse(row.tools) as ToolInfo[],
  rules: JSON.parse(row.rules) as RulesInfo[],
  jobId: row.job_id,
  errors: JSON.parse(row.errors) as Record<string, number>,
  base: row.base_commit,
  renames: row.renames === null ? null : (JSON.parse(row.renames) as Rename[]),
  skippedSymlinks: Number(row.skipped_symlinks),
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  recordedAt: row.recorded_at,
  recordingId: Number(row.recording_id),
});

type Reader = AppsecDatabase | DatabaseSync;
const run = <T>(db: Reader, work: (conn: DatabaseSync) => T): T => ("read" in db && typeof db.read === "function" ? (db as AppsecDatabase).read(work) : work(db as DatabaseSync));

/**
 * The newest observation of each commit given, for `kind`, from any copy: a commit's tree is the same in every clone,
 * so a commit scanned through one copy is not scanned again through another. By commit.
 */
export function findingsOfCommits(db: Reader, kind: FindingKind, commits: readonly string[], options: { asOf?: string } = {}): Map<string, FindingObservation> {
  if (commits.length === 0) return new Map();
  const params: SQLInputValue[] = [kind, JSON.stringify([...new Set(commits)])];
  let asOf = "";
  if (options.asOf !== undefined) {
    asOf = "AND recording.recorded_at <= ?";
    params.push(options.asOf);
  }
  return run(db, (conn) => {
    const rows = conn
      .prepare(
        `WITH ranked AS (
           SELECT observation.*, recording.recorded_at AS recorded_at,
                  ROW_NUMBER() OVER (PARTITION BY observation.commit_sha ORDER BY recording.recorded_at DESC, observation.id DESC) AS newest
           FROM finding_observations observation JOIN recordings recording ON recording.id = observation.recording_id
           WHERE observation.kind = ? AND observation.commit_sha IN (SELECT value FROM json_each(?)) ${asOf}
         )
         SELECT * FROM ranked WHERE newest = 1`,
      )
      .all(...params) as unknown as ObservationRow[];
    return new Map(rows.map((row) => [row.commit_sha, toObservation(row)]));
  });
}

/** The copy's newest observation of `kind` (any commit), or null: the base its next scan is compared with. */
export function newestFindingObservation(db: Reader, copy: string, kind: FindingKind): FindingObservation | null {
  return run(db, (conn) => {
    const row = conn
      .prepare(
        `SELECT observation.*, recording.recorded_at AS recorded_at
         FROM finding_observations observation JOIN recordings recording ON recording.id = observation.recording_id
         WHERE observation.copy = ? AND observation.kind = ?
         ORDER BY recording.recorded_at DESC, observation.id DESC LIMIT 1`,
      )
      .get(copy, kind) as unknown as ObservationRow | undefined;
    return row ? toObservation(row) : null;
  });
}

interface ItemRow {
  position: number;
  scanner: string;
  rule: string;
  file: string;
  start_line: number | null;
  end_line: number | null;
  start_column: number | null;
  end_column: number | null;
  fingerprint: string | null;
  resource: string | null;
  severity: FindingSeverity;
  title: string;
  detail: string;
}

/** The findings of a stored set, in their positions. */
export function getFindingSet(db: Reader, sha256: string): { kind: FindingKind; findings: StoredFinding[] } | null {
  return run(db, (conn) => {
    const set = conn.prepare(`SELECT kind FROM ${FINDING_SETS.table} WHERE sha256 = ?`).get(sha256) as { kind: FindingKind } | undefined;
    if (!set) return null;
    const rows = conn.prepare(`SELECT * FROM ${FINDING_SET_ITEMS.table} WHERE set_sha256 = ? ORDER BY position`).all(sha256) as unknown as ItemRow[];
    return {
      kind: set.kind,
      findings: rows.map((row) => ({
        scanner: row.scanner,
        rule: row.rule,
        file: row.file,
        startLine: row.start_line === null ? null : Number(row.start_line),
        endLine: row.end_line === null ? null : Number(row.end_line),
        startColumn: row.start_column === null ? null : Number(row.start_column),
        endColumn: row.end_column === null ? null : Number(row.end_column),
        fingerprint: row.fingerprint,
        resource: row.resource,
        severity: row.severity,
        title: row.title,
        detail: JSON.parse(row.detail) as FindingDetail,
      })),
    };
  });
}

/** A recorded rule alias, as it stands now. */
export interface RuleAlias {
  scanner: string;
  rule: string;
  aliasOf: string;
  reason: string | null;
  actor: string;
  recordedAt: string;
}

/** The rule aliases in force (not withdrawn), oldest first. */
export function ruleAliases(db: Reader): RuleAlias[] {
  const rows = run(db, (conn) =>
    (
      conn
        .prepare(
          `SELECT alias.scanner, alias.rule, alias.alias_of, alias.reason, alias.recorded_at, recording.actor
           FROM rule_aliases_current alias JOIN recordings recording ON recording.id = alias.recording_id
           ORDER BY alias.recorded_at`,
        )
        .all() as { scanner: string; rule: string; alias_of: string; reason: string | null; recorded_at: string; actor: string }[]
    ),
  );
  return rows.map((row) => ({ scanner: row.scanner, rule: row.rule, aliasOf: row.alias_of, reason: row.reason, actor: row.actor, recordedAt: row.recorded_at }));
}

/** Rule ids that are the same rule, by scanner then rule: each rule's group (itself included), joined through aliases. */
export function ruleGroups(aliases: readonly Pick<RuleAlias, "scanner" | "rule" | "aliasOf">[]): (scanner: string, rule: string) => ReadonlySet<string> {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(key, root);
    return root;
  };
  for (const alias of aliases) {
    const a = find(`${alias.scanner}\u0000${alias.rule}`);
    const b = find(`${alias.scanner}\u0000${alias.aliasOf}`);
    if (a !== b) parent.set(a, b);
  }
  const members = new Map<string, Set<string>>();
  for (const key of parent.keys()) {
    const root = find(key);
    const set = members.get(root) ?? new Set<string>();
    set.add(key.slice(key.indexOf("\u0000") + 1));
    members.set(root, set);
  }
  return (scanner, rule) => {
    const key = `${scanner}\u0000${rule}`;
    return parent.has(key) ? members.get(find(key))! : new Set([rule]);
  };
}

// ---- rule aliases by hand ----

/** Records that rule `rule` of `scanner` is rule `aliasOf` under a new id, as you say (`gitlib appsec rules alias`). */
export function recordRuleAlias(
  db: AppsecDatabase,
  input: { scanner: string; rule: string; aliasOf: string; reason?: string | null },
  options: { actor: Actor },
): RuleAlias {
  const scanner = input.scanner.trim();
  const rule = input.rule.trim();
  const aliasOf = input.aliasOf.trim();
  if (scanner === "" || rule === "" || aliasOf === "") throw new AppsecRuleError("Give the scanner, the rule's id now and the id it had.");
  if (rule === aliasOf) throw new AppsecRuleError("A rule is always the same as itself: give two different ids.");
  const reason = input.reason?.trim() || null;
  const written = db.record(
    { kind: "user", actor: options.actor, source: RULES_SOURCE, detail: { action: "rule-alias", scanner, rule, aliasOf, ...(reason ? { reason } : {}) } },
    (facts) => facts.insert(RULE_ALIASES.table, { scanner, rule, alias_of: aliasOf, reason }),
  );
  return { scanner, rule, aliasOf, reason, actor: options.actor, recordedAt: written.recording.recordedAt };
}

/** Withdraws a rule alias, so the two ids are two rules again for findings sorted from now on. */
export function withdrawRuleAlias(
  db: AppsecDatabase,
  input: { scanner: string; rule: string; aliasOf: string; reason?: string | null },
  options: { actor: Actor },
): void {
  const current = ruleAliases(db).find((alias) => alias.scanner === input.scanner && alias.rule === input.rule && alias.aliasOf === input.aliasOf);
  if (!current) throw new AppsecRuleError(`There is no alias of ${input.rule} to ${input.aliasOf} for ${input.scanner}.`);
  const reason = input.reason?.trim() || null;
  db.record(
    { kind: "user", actor: options.actor, source: RULES_SOURCE, detail: { action: "rule-unalias", scanner: input.scanner, rule: input.rule, aliasOf: input.aliasOf, ...(reason ? { reason } : {}) } },
    (facts) => facts.insert(RULE_ALIASES.table, { scanner: input.scanner, rule: input.rule, alias_of: input.aliasOf, reason, retracted: 1 }),
  );
}

/** The scan rules gitlib has seen, newest first: what `gitlib appsec rules list` shows. */
export function scanRules(db: AppsecDatabase): { scanner: string; rule: string; aliases: string[]; rulesVersion: string; title: string; firstSeen: string }[] {
  return db
    .readAsOf<ScanRuleRow & { recorded_at: string }>(SCAN_RULES)
    .map((row) => ({ scanner: row.scanner, rule: row.rule, aliases: JSON.parse(row.aliases) as string[], rulesVersion: row.rules_version, title: row.title, firstSeen: row.recorded_at }))
    .sort((a, b) => (a.firstSeen < b.firstSeen ? 1 : a.firstSeen > b.firstSeen ? -1 : 0));
}
