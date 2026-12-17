// The sorting rules for code and infrastructure findings, for the occurrence-to-issue pipeline (../issues/pipeline.ts).
//
// An occurrence goes to the issue its own key names if that is recorded. Otherwise to the oldest recorded issue that
// is the same finding seen before under another name:
//   - the same rule, or one a rule alias joins it to (a rules upgrade renamed it, or you said so), and
//   - the same file, or the file it was renamed from between the scan that found it and the copy's previous scan of
//     the same kind (git's rename detection, in the runner), and
//   - the same anchor (fingerprint, or resource).
// "Seen before" means an issue's own parts or the parts of any occurrence linked to it, so a file renamed twice, or a
// rule renamed after its file moved, still keeps its issue. Otherwise it starts its own issue.
//
// Occurrences are sorted in the order their commits were scanned, so a commit's base is always sorted before it.

import type { FactWriter } from "../db/database.js";
import { readAsOf } from "../db/facts.js";
import { compareText, linksOf, needsSorting, sortOccurrences, type SortableOccurrence, type SortingRules, type SortResult } from "../issues/pipeline.js";
import { ISSUE_LINKS } from "../issues/schema.js";
import type { AppsecDatabase } from "../db/database.js";
import type { Rename } from "../scan-runner/contract.js";
import { currentFindingOccurrences, findingOccurrenceParts, type CurrentFindingOccurrence, type FindingIssueParts } from "./occurrences.js";
import { FINDING_KINDS, type FindingKind } from "./schema.js";
import { ruleAliases, ruleGroups, type FindingObservation } from "./store.js";

/** The version of the rules below. Links sorted by older rules are sorted again. */
export const FINDING_RULES_VERSION = 1;

const identity = (rule: string, file: string, anchor: string): string => `${rule}\u0000${file}\u0000${anchor}`;

interface LinkPartsRow {
  issue: string;
  lineage_root: string | null;
  parts: string;
}

/**
 * The rules for `kind`, worked out inside the recording that sorts (`facts`), so they see every issue and link written
 * so far. `observations` gives each commit's scan (its renames and when it was recorded).
 */
export function findingRules(facts: FactWriter, kind: FindingKind, occurrences: readonly CurrentFindingOccurrence[], observations: ReadonlyMap<string, FindingObservation>): SortingRules {
  const db = facts.db;
  const groupOf = ruleGroups(ruleAliases(db));
  const lineages = [...new Set(occurrences.map((occurrence) => occurrence.lineage))];

  // What each lineage's recorded issues and linked occurrences were: identity → the issue, oldest issue kept.
  const known = new Map<string, Map<string, string>>();
  const remember = (lineage: string, key: string, issue: string) => {
    const map = known.get(lineage) ?? new Map<string, string>();
    if (!map.has(key)) map.set(key, issue);
    known.set(lineage, map);
  };
  const issueRows = db
    .prepare(
      `SELECT issue.issue AS issue, issue.lineage_root AS lineage_root, issue.parts AS parts
       FROM issues issue JOIN recordings recording ON recording.id = issue.recording_id
       WHERE issue.kind = ? AND issue.lineage_root IN (SELECT value FROM json_each(?)) ORDER BY recording.recorded_at, issue.id`,
    )
    .all(kind, JSON.stringify(lineages)) as unknown as LinkPartsRow[];
  for (const row of issueRows) {
    const parts = JSON.parse(row.parts) as FindingIssueParts;
    remember(row.lineage_root ?? "", identity(parts.rule, parts.file, parts.anchor), row.issue);
  }
  const linkRows = readAsOf<LinkPartsRow>(db, ISSUE_LINKS, { where: "kind = ? AND lineage_root IN (SELECT value FROM json_each(?))", params: [kind, JSON.stringify(lineages)] });
  for (const row of linkRows) {
    const parts = JSON.parse(row.parts) as { rule?: unknown; file?: unknown; anchor?: unknown };
    if (typeof parts.rule === "string" && typeof parts.file === "string" && typeof parts.anchor === "string") {
      remember(row.lineage_root ?? "", identity(parts.rule, parts.file, parts.anchor), row.issue);
    }
  }

  const byKey = new Map(occurrences.map((occurrence) => [occurrence.key, occurrence]));
  /** The commit an occurrence is sorted at: its earliest-scanned place (its observation's recording). */
  const sortedAt = (occurrence: CurrentFindingOccurrence) => {
    const places = occurrence.places.map((place) => ({ place, observation: observations.get(place.commit) }));
    places.sort((a, b) => compareText(a.observation?.recordedAt ?? "", b.observation?.recordedAt ?? "") || Number(b.place.tip) - Number(a.place.tip));
    return places[0];
  };
  const renamedFrom = (renames: readonly Rename[] | null | undefined, file: string): string[] =>
    (renames ?? []).filter((rename) => rename.to === file).map((rename) => rename.from);

  return {
    kind,
    version: FINDING_RULES_VERSION,
    takenBy(sortable, issues) {
      const occurrence = byKey.get(sortable.key)!;
      const own = occurrence.issue.key;
      const recorded = new Map(issues.map((issue, index) => [issue.issue, index]));
      let taken: string | null = recorded.has(own) ? own : null;
      if (taken === null) {
        const map = known.get(occurrence.lineage) ?? new Map<string, string>();
        const at = sortedAt(occurrence);
        const files = [occurrence.finding.file, ...renamedFrom(at?.observation?.renames, occurrence.finding.file)];
        let best: { issue: string; index: number } | null = null;
        for (const rule of groupOf(occurrence.finding.scanner, occurrence.finding.rule)) {
          for (const file of files) {
            const issue = map.get(identity(rule, file, occurrence.anchor));
            const index = issue === undefined ? undefined : recorded.get(issue);
            if (issue !== undefined && index !== undefined && (best === null || index < best.index)) best = { issue, index };
          }
        }
        taken = best?.issue ?? null;
      }
      // What it is now joins what is known, so an occurrence sorted after it (a later commit) can follow it.
      remember(occurrence.lineage, identity(occurrence.finding.rule, occurrence.finding.file, occurrence.anchor), taken ?? own);
      return taken;
    },
    compare(a, b) {
      const oa = byKey.get(a.key)!;
      const ob = byKey.get(b.key)!;
      return (
        compareText(sortedAt(oa)?.observation?.recordedAt ?? "", sortedAt(ob)?.observation?.recordedAt ?? "") ||
        compareText(oa.lineage, ob.lineage) ||
        compareText(oa.finding.file, ob.finding.file) ||
        (oa.finding.startLine ?? 0) - (ob.finding.startLine ?? 0) ||
        compareText(oa.finding.rule, ob.finding.rule) ||
        compareText(a.key, b.key)
      );
    },
  };
}

export const sortableFinding = (occurrence: CurrentFindingOccurrence, commit: string): SortableOccurrence => ({
  key: occurrence.key,
  kind: occurrence.kind,
  lineage: occurrence.lineage,
  sbom: null,
  commit,
  parts: findingOccurrenceParts(occurrence),
  issue: { key: occurrence.issue.key, parts: { ...occurrence.issue.parts } },
});

/** The current occurrences of one kind that are not sorted, or were sorted by older rules, with what sorting them needs. */
export interface PendingFindings {
  kind: FindingKind;
  /** Current occurrences of the kind at watched tips and tags. */
  total: number;
  pending: CurrentFindingOccurrence[];
  observations: Map<string, FindingObservation>;
}

export function pendingFindings(db: AppsecDatabase): PendingFindings[] {
  return FINDING_KINDS.map((kind) => {
    const { occurrences, observations } = currentFindingOccurrences(db, kind);
    const links = linksOf(db, [...occurrences.keys()]);
    const pending = [...occurrences.values()].filter((occurrence) => needsSorting(links.get(occurrence.key), { version: FINDING_RULES_VERSION }));
    return { kind, total: occurrences.size, pending, observations };
  });
}

/** Sorts one kind's pending occurrences in the recording `facts` belongs to. */
export function sortFindings(facts: FactWriter, pending: PendingFindings): SortResult {
  if (pending.pending.length === 0) return { linked: 0, issues: [] };
  const rules = findingRules(facts, pending.kind, pending.pending, pending.observations);
  const commitOf = (occurrence: CurrentFindingOccurrence): string => {
    const tip = occurrence.places.find((place) => place.tip) ?? occurrence.places[0]!;
    return tip.commit;
  };
  return sortOccurrences(facts, pending.pending.map((occurrence) => sortableFinding(occurrence, commitOf(occurrence))), rules);
}
