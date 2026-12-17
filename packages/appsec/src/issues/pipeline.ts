// The occurrence-to-issue pipeline itself, the same for every kind of finding (E5 step 5): see sorting.ts. Kept apart
// from the kinds' own rules so that each kind's module (dependencies here, code and infrastructure findings in
// ../findings) can use it without importing the others.

import type { AppsecDatabase, FactWriter } from "../db/database.js";
import { readAsOf } from "../db/facts.js";
import { ISSUE_LINKS, type IssueKind } from "./schema.js";

/** An occurrence the pipeline can sort. */
export interface SortableOccurrence {
  key: string;
  kind: IssueKind;
  lineage: string | null;
  /** Dependencies: the SBOM it is in. */
  sbom: string | null;
  /** Secrets and code findings: the commit it is at. */
  commit: string | null;
  parts: Record<string, unknown>;
  /** The issue it starts when no recorded issue takes it. */
  issue: { key: string; parts: Record<string, unknown> };
}

/** An issue as the rules see it. */
export interface SortedIssue {
  issue: string;
  kind: IssueKind;
  lineage: string | null;
  parts: Record<string, unknown>;
}

export interface SortingRules {
  kind: IssueKind;
  version: number;
  /**
   * The recorded issue that takes `occurrence`, or null for it to start its own (`occurrence.issue`). `issues` are the
   * recorded issues of its kind and lineage, oldest first, with those started earlier in the same sort at the end.
   */
  takenBy(occurrence: SortableOccurrence, issues: readonly SortedIssue[]): string | null;
  /** The order occurrences are sorted in, so that which one comes "first" does not depend on how they were listed. */
  compare?(a: SortableOccurrence, b: SortableOccurrence): number;
}

export interface SortResult {
  /** Occurrences linked by this sort. */
  linked: number;
  /** Issues it started. */
  issues: string[];
}

interface LinkRow {
  occurrence: string;
  issue: string;
  method: string;
  rules: number | null;
}

/** The current links of `occurrences`, by occurrence. */
export function linksOf(db: AppsecDatabase | FactWriter["db"], occurrences: readonly string[]): Map<string, LinkRow> {
  if (occurrences.length === 0) return new Map();
  const query = { keys: { occurrence: [...occurrences] } };
  const rows = "readAsOf" in db ? db.readAsOf<LinkRow>(ISSUE_LINKS, query) : readAsOf<LinkRow>(db, ISSUE_LINKS, query);
  return new Map(rows.map((row) => [row.occurrence, row]));
}

/** True when an occurrence with this link (or none) is sorted by `rules` now. */
export const needsSorting = (link: LinkRow | undefined, rules: Pick<SortingRules, "version">): boolean =>
  !link || (link.method === "rules" && (link.rules ?? 0) < rules.version);

export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Sorts `occurrences` into issues in the recording `facts` belongs to: each one with no link (or a link from older
 * rules) gets one, to the issue `rules.takenBy` names or the one it starts, which is recorded if new.
 */
export function sortOccurrences(facts: FactWriter, occurrences: readonly SortableOccurrence[], rules: SortingRules): SortResult {
  const db = facts.db;
  const links = linksOf(db, occurrences.map((occurrence) => occurrence.key));
  const due = occurrences
    .filter((occurrence) => occurrence.kind === rules.kind && needsSorting(links.get(occurrence.key), rules))
    .sort((a, b) => rules.compare?.(a, b) ?? compareText(a.key, b.key));
  if (due.length === 0) return { linked: 0, issues: [] };

  // The recorded issues of each lineage involved, oldest first.
  const lineages = [...new Set(due.map((occurrence) => occurrence.lineage ?? ""))];
  const rows = db
    .prepare(
      `SELECT issue.issue AS issue, issue.kind AS kind, issue.lineage_root AS lineage_root, issue.parts AS parts
       FROM issues issue JOIN recordings recording ON recording.id = issue.recording_id
       WHERE issue.kind = ? AND COALESCE(issue.lineage_root, '') IN (SELECT value FROM json_each(?))
       ORDER BY recording.recorded_at, issue.id`,
    )
    .all(rules.kind, JSON.stringify(lineages)) as { issue: string; kind: IssueKind; lineage_root: string | null; parts: string }[];
  const byLineage = new Map<string, SortedIssue[]>();
  for (const row of rows) {
    const list = byLineage.get(row.lineage_root ?? "") ?? [];
    list.push({ issue: row.issue, kind: row.kind, lineage: row.lineage_root, parts: JSON.parse(row.parts) as Record<string, unknown> });
    byLineage.set(row.lineage_root ?? "", list);
  }

  const started: string[] = [];
  for (const occurrence of due) {
    const issues = byLineage.get(occurrence.lineage ?? "") ?? [];
    let issue = rules.takenBy(occurrence, issues);
    if (issue === null || !issues.some((known) => known.issue === issue)) {
      issue = occurrence.issue.key;
      if (!issues.some((known) => known.issue === issue)) {
        facts.insert("issues", { issue, kind: occurrence.kind, lineage_root: occurrence.lineage, parts: JSON.stringify(occurrence.issue.parts) });
        issues.push({ issue, kind: occurrence.kind, lineage: occurrence.lineage, parts: occurrence.issue.parts });
        byLineage.set(occurrence.lineage ?? "", issues);
        started.push(issue);
      }
    }
    facts.insert(ISSUE_LINKS.table, {
      occurrence: occurrence.key,
      kind: occurrence.kind,
      issue,
      lineage_root: occurrence.lineage,
      sbom_sha256: occurrence.sbom,
      commit_sha: occurrence.commit,
      parts: JSON.stringify(occurrence.parts),
      method: "rules",
      rules: rules.version,
    });
  }
  return { linked: due.length, issues: started };
}

