// Reads the reports share: refs, commits and SBOM observations of a copy as gitlib knew them at a time, and how a
// match finding is found among an SBOM's components.

import type { AppsecDatabase } from "../db/database.js";
import type { AsOfQuery } from "../db/facts.js";
import type { VulnerabilityGroup } from "../dependencies/groups.js";
import type { MatchFinding } from "../dependencies/matching.js";
import { baseEcosystem, osvPackageKey, osvPackageName, parsePurl } from "../dependencies/purl.js";
import type { SbomComponent } from "../dependencies/sbom.js";
import { copyLineages, refsOf, type FactReader } from "../identities/read.js";
import type { RefName } from "../scanning/results.js";
import { SBOM_OBSERVATIONS } from "../scanning/schema.js";

type AsOf = AsOfQuery["asOf"];

/** Code-unit order: the same on every machine, unlike localeCompare. */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const toRefName = (ref: string): RefName =>
  ref.startsWith("refs/tags/")
    ? { ref, kind: "tag", name: ref.slice("refs/tags/".length) }
    : { ref, kind: "branch", name: ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "") };

const tagOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** A commit a followed ref pointed at, with every such ref. */
export interface RefTargetAt {
  commit: string;
  refs: RefName[];
}

/**
 * The commits a copy's followed refs pointed at as gitlib knew them at `asOf`: the default-branch tip first, then tags
 * newest version first. As `refTargets` in scanning, read at a time.
 */
export function refTargetsAsOf(read: FactReader, copy: string, asOf?: AsOf): { defaultBranch: string | null; targets: RefTargetAt[] } {
  const lineage = copyLineages(read, asOf).get(copy);
  if (!lineage) return { defaultBranch: null, targets: [] };
  const refs = refsOf(read, copy, asOf);
  const ordered = [
    ...(refs.has(lineage.default_branch) ? [lineage.default_branch] : []),
    ...[...refs.keys()].filter((ref) => ref.startsWith("refs/tags/")).sort((a, b) => tagOrder.compare(b, a)),
  ];
  const byCommit = new Map<string, string[]>();
  for (const ref of ordered) {
    const commit = refs.get(ref)!.commit_sha;
    byCommit.set(commit, [...(byCommit.get(commit) ?? []), ref]);
  }
  return { defaultBranch: lineage.default_branch, targets: [...byCommit].map(([commit, list]) => ({ commit, refs: list.map(toRefName) })) };
}

/** The commits scanned through `copy` by `asOf`, newest scan first. */
export function commitsScannedThrough(db: AppsecDatabase, copy: string, asOf?: AsOf): { commit: string; recordedAt: string }[] {
  return db
    .readAsOf<{ commit_sha: string; recorded_at: string }>(SBOM_OBSERVATIONS, { ...(asOf === undefined ? {} : { asOf }), keys: { copy } })
    .map((row) => ({ commit: row.commit_sha, recordedAt: row.recorded_at }))
    .sort((a, b) => compareText(b.recordedAt, a.recordedAt) || compareText(a.commit, b.commit));
}

/**
 * The SBOM components a match finding is: the one with its purl when the match run could tell, else every component
 * OSV would name the same way (same ecosystem, name and version).
 */
export function componentsOf(finding: Pick<MatchFinding, "purl" | "ecosystem" | "packageName" | "packageVersion">, components: readonly SbomComponent[]): SbomComponent[] {
  if (finding.purl !== null) {
    const exact = components.filter((component) => component.purl === finding.purl);
    if (exact.length > 0) return exact;
  }
  const key = osvPackageKey(finding.ecosystem, finding.packageName, finding.packageVersion);
  return components.filter((component) => {
    const parsed = component.purl === null ? null : parsePurl(component.purl);
    return parsed !== null && parsed.ecosystem !== null && parsed.version !== null && osvPackageKey(parsed.ecosystem, osvPackageName(parsed), parsed.version) === key;
  });
}

/** The base ecosystems a vulnerability's advisories name (`affected[].package.ecosystem`), sorted. */
export function ecosystemsOf(group: Pick<VulnerabilityGroup, "advisories">): string[] {
  const found = new Set<string>();
  for (const advisory of group.advisories) {
    const affected = advisory.record["affected"];
    if (!Array.isArray(affected)) continue;
    for (const entry of affected) {
      const pkg = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)["package"] : null;
      const ecosystem = typeof pkg === "object" && pkg !== null ? (pkg as Record<string, unknown>)["ecosystem"] : null;
      if (typeof ecosystem === "string" && ecosystem !== "") found.add(baseEcosystem(ecosystem));
    }
  }
  return [...found].sort(compareText);
}

/** The earliest `published` among a vulnerability's advisories, or null when none says. */
export function firstPublished(group: Pick<VulnerabilityGroup, "advisories">): string | null {
  const dates = group.advisories.map((advisory) => advisory.published).filter((date): date is string => date !== null);
  return dates.length === 0 ? null : dates.sort(compareText)[0]!;
}
