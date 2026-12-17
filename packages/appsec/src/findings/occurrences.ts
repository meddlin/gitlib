// Code and infrastructure occurrences: one finding of a stored set of findings, within one lineage, and the issue it
// starts (docs/appsec-identities.md, "Findings: issues and occurrences", and the owner's decisions of 2026-12-17):
//
// - a code issue is lineage + rule + file (as first seen) + the fingerprint of the matched lines;
// - an infrastructure issue is lineage + file + rule + resource: the resource the scanner names (a Terraform resource,
//   a Compose service), else the fingerprint of the lines it flagged (`lines:<fingerprint>`), else "" (a check about
//   the file as a whole, such as a Dockerfile with no USER).
//
// Occurrences are content-keyed, like dependency occurrences: (lineage, set, position). Every commit of the lineage
// whose scan made that set has it, and a tip that moves without changing what is found adds none.

import type { AppsecDatabase } from "../db/database.js";
import { copyLineages, readerOf, watchedCopies } from "../identities/read.js";
import { issueKey, occurrenceKey } from "../issues/keys.js";
import type { OccurrencePlace } from "../issues/occurrences.js";
import { refTargets } from "../scanning/scan.js";
import type { FindingKind } from "./schema.js";
import { findingsOfCommits, getFindingSet, type FindingObservation, type StoredFinding } from "./store.js";

/** What a code or infrastructure issue's key is made of, besides its lineage and kind. */
export interface FindingIssueParts {
  /** The scanner that first reported it (opengrep, trivy). Data only: not in the key. */
  scanner: string;
  /** The rule's id as first seen; a renamed rule (an alias) keeps the issue. */
  rule: string;
  /** The file as first seen; a renamed file keeps the issue. */
  file: string;
  /** Code: the fingerprint. Infrastructure: the resource, `lines:<fingerprint>`, or "". */
  anchor: string;
}

/** What a finding's identity is pinned to within its file: see the top of this file. */
export function anchorOf(kind: FindingKind, finding: Pick<StoredFinding, "fingerprint" | "resource">): string {
  if (kind === "code") return finding.fingerprint ?? "";
  if (finding.resource !== null) return finding.resource;
  return finding.fingerprint !== null ? `lines:${finding.fingerprint}` : "";
}

/** A code or infrastructure issue's key. Never change what this hashes: stored keys would stop matching. */
export function findingIssueKey(kind: FindingKind, lineage: string, parts: Pick<FindingIssueParts, "rule" | "file" | "anchor">): string {
  return kind === "code" ? issueKey("code", lineage, [parts.rule, parts.file, parts.anchor]) : issueKey("infrastructure", lineage, [parts.file, parts.rule, parts.anchor]);
}

/** One finding of a stored set, within one lineage. */
export interface FindingOccurrence {
  key: string;
  kind: FindingKind;
  lineage: string;
  set: string;
  position: number;
  finding: StoredFinding;
  anchor: string;
  /** The issue it starts when no recorded issue takes it. */
  issue: { key: string; parts: FindingIssueParts };
}

/** The occurrences a set of findings makes in `lineage`. Pure. */
export function findingOccurrences(kind: FindingKind, lineage: string, set: string, findings: readonly StoredFinding[]): FindingOccurrence[] {
  return findings.map((finding, position) => {
    const anchor = anchorOf(kind, finding);
    const parts: FindingIssueParts = { scanner: finding.scanner, rule: finding.rule, file: finding.file, anchor };
    return {
      key: occurrenceKey(kind, lineage, [set, position]),
      kind,
      lineage,
      set,
      position,
      finding,
      anchor,
      issue: { key: findingIssueKey(kind, lineage, parts), parts },
    };
  });
}

/** What an occurrence link stores as its parts. */
export const findingOccurrenceParts = (occurrence: FindingOccurrence): Record<string, unknown> => ({
  set: occurrence.set,
  position: occurrence.position,
  scanner: occurrence.finding.scanner,
  rule: occurrence.finding.rule,
  file: occurrence.finding.file,
  anchor: occurrence.anchor,
  line: occurrence.finding.startLine,
});

export interface CurrentFindingOccurrence extends FindingOccurrence {
  places: OccurrencePlace[];
}

export interface CurrentFindings {
  occurrences: Map<string, CurrentFindingOccurrence>;
  /** The observation of each followed commit that has one. */
  observations: Map<string, FindingObservation>;
}

/**
 * The occurrences of `kind` at the followed commits (default-branch tip and tags) of watched copies (or `copies`) now:
 * for each commit, the set its newest scan made, as occurrences of the copy's lineage. By occurrence key.
 */
export function currentFindingOccurrences(db: AppsecDatabase, kind: FindingKind, options: { copies?: readonly string[] } = {}): CurrentFindings {
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const copies = options.copies ?? [...watchedCopies(read).keys()];
  const sets = new Map<string, StoredFinding[] | null>();
  const made = new Map<string, FindingOccurrence[]>();
  const occurrences = new Map<string, CurrentFindingOccurrence>();
  const observations = new Map<string, FindingObservation>();

  for (const copy of copies) {
    const lineage = lineages.get(copy);
    if (!lineage) continue;
    const targets = refTargets(read, copy);
    const found = findingsOfCommits(db, kind, targets.map((target) => target.commit));
    for (const target of targets) {
      const observation = found.get(target.commit);
      if (!observation) continue;
      observations.set(target.commit, observation);
      if (!sets.has(observation.set)) sets.set(observation.set, getFindingSet(db, observation.set)?.findings ?? null);
      const findings = sets.get(observation.set);
      if (!findings || findings.length === 0) continue;
      const madeKey = `${lineage.lineage_root}\u0000${observation.set}`;
      if (!made.has(madeKey)) made.set(madeKey, findingOccurrences(kind, lineage.lineage_root, observation.set, findings));
      const place: OccurrencePlace = { copy, commit: target.commit, refs: target.refs, tip: target.refs.includes(lineage.default_branch) };
      for (const occurrence of made.get(madeKey)!) {
        const entry = occurrences.get(occurrence.key) ?? { ...occurrence, places: [] };
        entry.places.push(place);
        occurrences.set(occurrence.key, entry);
      }
    }
  }
  return { occurrences, observations };
}
