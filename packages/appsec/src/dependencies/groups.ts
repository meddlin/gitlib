// Vulnerability groups (docs/appsec-identities.md, "Vulnerabilities").
//
// A vulnerability is the group of advisories linked through OSV's `aliases`, worked out from the advisory versions
// gitlib held at a time, because aliases are added over time: a GHSA that gains its CVE alias next month joins the
// CVE's group from then on, and reading as of today still shows them apart. `related` never joins a group. Groups
// are derived on read, never stored, and nothing is keyed on them or on their display id.
//
// Corrections ("these two are the same", "these are different") take precedence over the feed's aliases. They are
// recorded facts that come with triage (E6); until then `groupAdvisories` takes them as a parameter, which E6 fills
// with its corrections read as of the same time.

import type { AppsecDatabase } from "../db/database.js";
import type { AsOfQuery } from "../db/facts.js";
import { advisoriesAsOf, type AdvisoryVersion } from "./advisories.js";
import { highestSeverity, type SeverityRating } from "./severity.js";

/** A correction to the feed's aliases. */
export interface AliasCorrection {
  /** `same`: one vulnerability, whatever the aliases say. `different`: never in one group. */
  kind: "same" | "different";
  ids: readonly [string, string];
}

export interface VulnerabilityGroup {
  /** The id to show: the group's CVE, else its GHSA, else an advisory's own id. Never a key: it changes. */
  displayId: string;
  /** Every id in the group, sorted: the advisories held and the aliases they name (or a correction names). */
  ids: string[];
  /** The advisory versions held, as of the time asked. */
  advisories: AdvisoryVersion[];
  /** The highest severity of the group's advisories (of those not withdrawn, unless all are). */
  severity: SeverityRating;
  /** True when every advisory held is withdrawn. */
  withdrawn: boolean;
}

/** Code-unit order: the same on every machine, unlike localeCompare. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const CVE = /^CVE-(\d+)-(\d+)$/;

/** Oldest CVE first (by year, then number), so a group with two CVEs shows the same one every time. */
function compareCve(a: string, b: string): number {
  const [, ay = "0", an = "0"] = CVE.exec(a) ?? [];
  const [, by = "0", bn = "0"] = CVE.exec(b) ?? [];
  return Number(ay) - Number(by) || Number(an) - Number(bn) || compareText(a, b);
}

/** The id shown for a group of `ids`, of which `ownIds` are advisories gitlib holds: CVE, then GHSA, then its own. */
export function displayIdOf(ids: readonly string[], ownIds: readonly string[]): string {
  const cves = ids.filter((id) => CVE.test(id)).sort(compareCve);
  if (cves.length > 0) return cves[0]!;
  const ghsas = ids.filter((id) => id.startsWith("GHSA-")).sort(compareText);
  if (ghsas.length > 0) return ghsas[0]!;
  return [...(ownIds.length > 0 ? ownIds : ids)].sort(compareText)[0] ?? "";
}

/**
 * Groups advisory versions by their aliases, with `corrections` first. Deterministic: corrections in the order
 * given, then each advisory's aliases in id order. A link that would put two ids a `different` correction keeps apart
 * into one group is skipped, whether it comes from the feed or from a `same` correction.
 */
export function groupAdvisories(advisories: readonly AdvisoryVersion[], corrections: readonly AliasCorrection[] = []): VulnerabilityGroup[] {
  const parent = new Map<string, string>();
  const members = new Map<string, Set<string>>();
  const add = (id: string) => {
    if (!parent.has(id)) {
      parent.set(id, id);
      members.set(id, new Set([id]));
    }
  };
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    // Path compression.
    for (let node = id; node !== root; ) {
      const next = parent.get(node)!;
      parent.set(node, root);
      node = next;
    }
    return root;
  };

  const apart = new Map<string, Set<string>>();
  for (const correction of corrections) {
    if (correction.kind !== "different") continue;
    const [a, b] = correction.ids;
    if (a === b) continue;
    apart.set(a, (apart.get(a) ?? new Set()).add(b));
    apart.set(b, (apart.get(b) ?? new Set()).add(a));
  }
  const join = (a: string, b: string) => {
    add(a);
    add(b);
    let rootA = find(a);
    let rootB = find(b);
    if (rootA === rootB) return;
    const setA = members.get(rootA)!;
    const setB = members.get(rootB)!;
    for (const member of setA) {
      for (const other of apart.get(member) ?? []) if (setB.has(other)) return;
    }
    if (setA.size < setB.size) [rootA, rootB] = [rootB, rootA];
    parent.set(rootB, rootA);
    for (const member of members.get(rootB)!) members.get(rootA)!.add(member);
    members.delete(rootB);
  };

  const byId = new Map(advisories.map((advisory) => [advisory.id, advisory]));
  for (const id of byId.keys()) add(id);
  for (const correction of corrections) if (correction.kind === "same") join(correction.ids[0], correction.ids[1]);
  for (const id of [...byId.keys()].sort(compareText)) for (const alias of byId.get(id)!.aliases) join(id, alias);

  const groups: VulnerabilityGroup[] = [];
  for (const [root, set] of members) {
    if (find(root) !== root) continue;
    const held = [...set].filter((id) => byId.has(id)).sort(compareText);
    // Ids that only a correction names, with no advisory held, are not a vulnerability gitlib knows.
    if (held.length === 0) continue;
    const versions = held.map((id) => byId.get(id)!);
    const live = versions.filter((advisory) => advisory.withdrawn === null);
    const ids = [...set].sort(compareText);
    groups.push({
      displayId: displayIdOf(ids, held),
      ids,
      advisories: versions,
      severity: highestSeverity((live.length > 0 ? live : versions).map((advisory) => advisory.rating)),
      withdrawn: live.length === 0,
    });
  }
  return groups.sort((a, b) => compareText(a.displayId, b.displayId) || compareText(a.ids[0]!, b.ids[0]!));
}

export interface GroupsQuery extends Pick<AsOfQuery, "asOf"> {
  /** Corrections to apply, read as of the same time (E6). */
  corrections?: readonly AliasCorrection[];
}

/** Every vulnerability group, from the advisory versions gitlib held at `query.asOf` (default: now). */
export function vulnerabilityGroupsAsOf(db: AppsecDatabase, query: GroupsQuery = {}): VulnerabilityGroup[] {
  return groupAdvisories(advisoriesAsOf(db, { asOf: query.asOf }), query.corrections ?? []);
}

/** The group `id` belongs to at `query.asOf` (an advisory held, or an alias one names), or null. */
export function vulnerabilityGroupOf(db: AppsecDatabase, id: string, query: GroupsQuery = {}): VulnerabilityGroup | null {
  return vulnerabilityGroupsAsOf(db, query).find((group) => group.ids.includes(id)) ?? null;
}
