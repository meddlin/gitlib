// The occurrence-to-issue pipeline (E5 step 5): sorts occurrences into issues and records which issue each belongs to.
//
// It is the same for every kind of finding. A kind gives its occurrences (each with a key, and the issue it starts when
// no recorded issue takes it) and its rules (which recorded issue, if any, takes an occurrence instead). The pipeline
// writes, in the caller's recording, a link for every occurrence that has none (or whose link came from older rules),
// and an issue row for every issue a link starts. Links you made by splitting an issue are never re-sorted. Secrets
// (E8) and code and infrastructure findings (E9, E10) are meant to give their own occurrences and rules to it.
//
// `syncIssues` is the dependency half: it sorts the occurrences at watched copies' tips and tags, as one `job` recording
// by `job:issues`, and writes nothing when every occurrence is already sorted. Scan and re-match passes run it at their
// end; the scan schedule runs it when it starts; `gitlib appsec issues sync` runs it by hand.

import type { Actor, AppsecDatabase, FactWriter } from "../db/database.js";
import { readAsOf } from "../db/facts.js";
import type { VulnerabilityGroup } from "../dependencies/groups.js";
import type { DependencyIssueParts } from "./keys.js";
import { currentDependencyOccurrences, dependencyOccurrenceParts, type CurrentOccurrence } from "./occurrences.js";
import { groupsWithCorrections } from "./aliases.js";
import { ISSUE_LINKS, type IssueKind } from "./schema.js";
import { secretRules, sortableSecret, unsortedSecretOccurrences } from "../secrets/findings.js";

/** The version of the rules below. Links sorted by older rules are sorted again. */
export const ISSUE_RULES_VERSION = 1;
export const ISSUES_ACTOR: Actor = "job:issues";
export const ISSUES_SOURCE = `gitlib issues (sorting rules v${ISSUE_RULES_VERSION})`;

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
const needsSorting = (link: LinkRow | undefined, rules: Pick<SortingRules, "version">): boolean =>
  !link || (link.method === "rules" && (link.rules ?? 0) < rules.version);

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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

// ---- dependencies ----

/**
 * The rules for dependency issues (docs/appsec-identities.md): one issue per lineage, manifest, package and the first
 * advisory sorted into it. An occurrence goes to the issue its own key names if that is recorded (so one split off by
 * advisory keeps its occurrences); else to the oldest issue of the same manifest and package whose first advisory is in
 * the same vulnerability (alias group, with your corrections, as of now), so an upgrade to a version that is still
 * vulnerable, or an alias reported under another id, stays one issue; else it starts its own. Occurrences found
 * together are taken in advisory id order.
 */
export function dependencyRules(groups: readonly VulnerabilityGroup[]): SortingRules {
  const groupOf = new Map<string, ReadonlySet<string>>();
  for (const group of groups) {
    const ids = new Set(group.ids);
    for (const id of group.ids) groupOf.set(id, ids);
  }
  const partsOf = (value: Record<string, unknown>) => value as unknown as DependencyIssueParts;
  return {
    kind: "dependency",
    version: ISSUE_RULES_VERSION,
    takenBy(occurrence, issues) {
      const own = partsOf(occurrence.issue.parts);
      const same = issues.filter((issue) => {
        const parts = partsOf(issue.parts);
        return parts.manifest === own.manifest && parts.package === own.package;
      });
      if (same.some((issue) => issue.issue === occurrence.issue.key)) return occurrence.issue.key;
      const group = groupOf.get(own.advisory) ?? new Set([own.advisory]);
      return same.find((issue) => group.has(partsOf(issue.parts).advisory))?.issue ?? null;
    },
    compare(a, b) {
      const pa = partsOf(a.issue.parts);
      const pb = partsOf(b.issue.parts);
      return (
        compareText(a.lineage ?? "", b.lineage ?? "") ||
        compareText(pa.manifest, pb.manifest) ||
        compareText(pa.package, pb.package) ||
        compareText(pa.advisory, pb.advisory) ||
        compareText(a.key, b.key)
      );
    },
  };
}

export const sortableDependency = (occurrence: CurrentOccurrence): SortableOccurrence => ({
  key: occurrence.key,
  kind: "dependency",
  lineage: occurrence.lineage,
  sbom: occurrence.sbom,
  commit: null,
  parts: dependencyOccurrenceParts(occurrence),
  issue: { key: occurrence.issue.key, parts: { ...occurrence.issue.parts } },
});

/** What started an issue sync; kept in its recording's detail. */
export type IssueSyncTrigger = "schedule" | "web" | "cli" | "scan" | "rematch";

export interface IssueSyncSummary {
  /** The sync's recording, or null when every current occurrence was already sorted and nothing was written. */
  recordingId: number | null;
  /** Current occurrences at watched tips and tags. */
  occurrences: number;
  linked: number;
  issues: number;
}

/** The current occurrences that are not sorted, or were sorted by older rules. */
export function unsortedOccurrences(db: AppsecDatabase, current: ReadonlyMap<string, CurrentOccurrence> = currentDependencyOccurrences(db)): CurrentOccurrence[] {
  const links = linksOf(db, [...current.keys()]);
  return [...current.values()].filter((occurrence) => needsSorting(links.get(occurrence.key), { version: ISSUE_RULES_VERSION }));
}

/**
 * Sorts the dependency occurrences at every watched copy's default-branch tip and tags into issues, and any recorded
 * secret occurrence that is not sorted (a secret scan sorts what it finds as it records it, so these are left only by
 * older rules). One `job` recording by `job:issues` when anything needs sorting; nothing at all otherwise.
 */
export function syncIssues(db: AppsecDatabase, options: { trigger: IssueSyncTrigger }): IssueSyncSummary {
  const current = currentDependencyOccurrences(db);
  const pending = unsortedOccurrences(db, current);
  const secrets = unsortedSecretOccurrences(db);
  if (pending.length === 0 && secrets.length === 0) return { recordingId: null, occurrences: current.size, linked: 0, issues: 0 };
  const rules = pending.length > 0 ? dependencyRules(groupsWithCorrections(db)) : null;
  const { recording, result } = db.record(
    {
      kind: "job",
      actor: ISSUES_ACTOR,
      source: ISSUES_SOURCE,
      detail: { trigger: options.trigger, pending: pending.length, ...(secrets.length > 0 ? { secrets: secrets.length } : {}) },
    },
    (facts) => {
      const none: SortResult = { linked: 0, issues: [] };
      const dependencies = rules ? sortOccurrences(facts, pending.map(sortableDependency), rules) : none;
      const sorted = secrets.length > 0 ? sortOccurrences(facts, secrets.map(sortableSecret), secretRules) : none;
      return { linked: dependencies.linked + sorted.linked, issues: [...dependencies.issues, ...sorted.issues] };
    },
  );
  return { recordingId: recording.id, occurrences: current.size, linked: result.linked, issues: result.issues.length };
}
