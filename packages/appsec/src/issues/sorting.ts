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

import type { Actor, AppsecDatabase } from "../db/database.js";
import type { VulnerabilityGroup } from "../dependencies/groups.js";
import type { DependencyIssueParts } from "./keys.js";
import { currentDependencyOccurrences, dependencyOccurrenceParts, type CurrentOccurrence } from "./occurrences.js";
import { groupsWithCorrections } from "./aliases.js";
import { pendingFindings, sortFindings } from "../findings/sorting.js";
import { compareText, linksOf, needsSorting, sortOccurrences, type SortableOccurrence, type SortingRules } from "./pipeline.js";

export { linksOf, sortOccurrences, type SortableOccurrence, type SortedIssue, type SortingRules, type SortResult } from "./pipeline.js";
import type { SortResult } from "./pipeline.js";
import { secretRules, sortableSecret, unsortedSecretOccurrences } from "../secrets/findings.js";

/** The version of the rules below. Links sorted by older rules are sorted again. */
export const ISSUE_RULES_VERSION = 1;
export const ISSUES_ACTOR: Actor = "job:issues";
export const ISSUES_SOURCE = `gitlib issues (sorting rules v${ISSUE_RULES_VERSION})`;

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
  /** Current occurrences at watched tips and tags, of every kind. */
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
 * Sorts the occurrences at every watched copy's default-branch tip and tags into issues: dependencies, and code and
 * infrastructure findings (../findings/sorting.ts); and any recorded secret occurrence that is not sorted (a secret scan
 * sorts what it finds as it records it, so these are left only by older rules). One `job` recording by `job:issues`
 * when anything needs sorting; nothing at all otherwise.
 */
export function syncIssues(db: AppsecDatabase, options: { trigger: IssueSyncTrigger }): IssueSyncSummary {
  const current = currentDependencyOccurrences(db);
  const pending = unsortedOccurrences(db, current);
  const findings = pendingFindings(db);
  const findingsPending = findings.reduce((sum, kind) => sum + kind.pending.length, 0);
  const secrets = unsortedSecretOccurrences(db);
  const occurrences = current.size + findings.reduce((sum, kind) => sum + kind.total, 0);
  if (pending.length === 0 && findingsPending === 0 && secrets.length === 0) return { recordingId: null, occurrences, linked: 0, issues: 0 };
  const rules = pending.length > 0 ? dependencyRules(groupsWithCorrections(db)) : null;
  const byKind = Object.fromEntries(findings.filter((kind) => kind.pending.length > 0).map((kind) => [kind.kind, kind.pending.length]));
  const { recording, result } = db.record(
    {
      kind: "job",
      actor: ISSUES_ACTOR,
      source: ISSUES_SOURCE,
      detail: {
        trigger: options.trigger,
        pending: pending.length,
        ...(findingsPending > 0 ? { findings: byKind } : {}),
        ...(secrets.length > 0 ? { secrets: secrets.length } : {}),
      },
    },
    (facts) => {
      const results: SortResult[] = [
        ...(rules ? [sortOccurrences(facts, pending.map(sortableDependency), rules)] : []),
        ...(secrets.length > 0 ? [sortOccurrences(facts, secrets.map(sortableSecret), secretRules)] : []),
        ...findings.map((kind) => sortFindings(facts, kind)),
      ];
      return { linked: results.reduce((sum, item) => sum + item.linked, 0), issues: results.reduce((sum, item) => sum + item.issues.length, 0) };
    },
  );
  return { recordingId: recording.id, occurrences, linked: result.linked, issues: result.issues };
}
