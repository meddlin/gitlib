// What changed between two commits of a watched repository (E7 step 5), usually two releases: the packages their SBOMs
// list (added, removed, changed version), their base images, and the issues at each (introduced, fixed).
//
// Read from what gitlib holds now: each commit's newest SBOM, its newest match run, and the issue each occurrence is
// sorted into (an occurrence not sorted yet counts under the issue the sorting rules would start for it). Code and
// infrastructure issues come from each commit's newest scan. Secrets are not compared: a secret is found in history,
// not in a commit's tree, and the Secrets section lists where each was committed.

import { getSbomComponents, type SbomComponent } from "../dependencies/sbom.js";
import { latestMatch } from "../dependencies/matching.js";
import type { SeverityLevel } from "../dependencies/severity.js";
import { findingOccurrences } from "../findings/occurrences.js";
import { findingRating } from "../findings/read.js";
import { FINDING_KINDS } from "../findings/schema.js";
import { findingsOfCommits, getFindingSet } from "../findings/store.js";
import { copyLineages, readerOf } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { imagesAtCommits } from "../images/store.js";
import { groupsWithCorrections } from "../issues/aliases.js";
import { issueHandle, manifestOf } from "../issues/keys.js";
import { dependencyOccurrences } from "../issues/occurrences.js";
import { linksOf } from "../issues/pipeline.js";
import type { IssueKind } from "../issues/schema.js";
import { canonicalIssue, currentMerges } from "../issues/triage.js";
import { compareText } from "../reports/read.js";
import { vulnerablePackages } from "../scanning/results.js";
import { resolveCommit, sbomOfResolved, type CommitSbom, type ResolvedCommit } from "./sbom-view.js";

/** One package of one manifest at one side of a diff. */
export interface DiffPackage {
  /** The purl without version, or `<type>:<name>` for a component with no purl. */
  package: string;
  name: string;
  ecosystem: string | null;
  /** The manifest or lockfile it was found in (its first location), "" when Syft gave none. */
  manifest: string;
  /** Its versions there, sorted (usually one). */
  versions: string[];
}

export interface PackageChange extends Omit<DiffPackage, "versions"> {
  from: string[];
  to: string[];
}

/** A base image a Dockerfile names, at one side. */
export interface DiffImage {
  file: string;
  image: string;
  reference: string;
  digest: string | null;
}

export interface ImageChange {
  file: string;
  image: string;
  from: { reference: string; digest: string | null };
  to: { reference: string; digest: string | null };
}

/** An issue at one side of a diff, in a line. */
export interface DiffIssue {
  issue: string;
  handle: string;
  kind: IssueKind;
  /** Dependencies: `name version` and the vulnerability's id. Code and infrastructure: the rule's title. */
  title: string;
  /** Advisory ids (dependencies) or the rule (code, infrastructure). */
  ids: string[];
  severity: SeverityLevel;
  /** The manifest, Dockerfile and image, or file. */
  where: string;
  line: number | null;
}

/** One side of the diff. */
export interface DiffSide extends ResolvedCommit {
  sbom: string | null;
  /** When the SBOM's newest match run was recorded; null when it has none. */
  matchedAt: string | null;
  /** Kinds of findings scanned at this commit. */
  scanned: IssueKind[];
}

export interface SbomDiff {
  copy: string;
  path: string;
  from: DiffSide;
  to: DiffSide;
  /** When the diff was read: what "now" means. */
  readAt: string;
  /** False when either commit has no SBOM: then packages are not compared. */
  comparable: boolean;
  packages: { added: DiffPackage[]; removed: DiffPackage[]; changed: PackageChange[]; unchanged: number };
  images: { added: DiffImage[]; removed: DiffImage[]; changed: ImageChange[] };
  /** Issues at `to` and not at `from`, and the other way round. Only kinds scanned at both commits are compared. */
  issues: { introduced: DiffIssue[]; fixed: DiffIssue[]; unchanged: number; compared: IssueKind[] };
}

const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort(compareText);

/** The packages of an SBOM by package and manifest, the repository's own left out. */
function packagesOf(components: readonly SbomComponent[]): Map<string, DiffPackage> {
  const out = new Map<string, DiffPackage>();
  for (const component of components) {
    if (component.project) continue;
    const pkg = component.package ?? `${component.type}:${component.name}`;
    const manifest = manifestOf(component.locations);
    const key = `${pkg}\u0000${manifest}`;
    const entry = out.get(key) ?? { package: pkg, name: component.name, ecosystem: component.ecosystem, manifest, versions: [] };
    entry.versions = sortedUnique([...entry.versions, component.version ?? ""]);
    out.set(key, entry);
  }
  return out;
}

/** The issues at one commit, by issue, as gitlib knows them now. */
function issuesAt(ctx: IdentityContext, lineage: string, side: CommitSbom): { issues: Map<string, DiffIssue>; scanned: IssueKind[]; matchedAt: string | null } {
  const { db } = ctx;
  const merges = currentMerges(db);
  const groups = groupsWithCorrections(db);
  const found: { key: string; proposed: string; issue: Omit<DiffIssue, "issue" | "handle"> }[] = [];
  const scanned: IssueKind[] = [];
  let matchedAt: string | null = null;

  const dependencies = (sbom: string, image?: { file: string; image: string }) => {
    const match = latestMatch(db, sbom);
    if (!match) return false;
    const components = getSbomComponents(db, sbom);
    for (const occurrence of dependencyOccurrences(lineage, sbom, components, match.findings, image)) {
      const vulnerability = vulnerablePackages(
        [{ advisoryId: occurrence.advisory, advisoryModified: null, ecosystem: occurrence.ecosystem, packageName: occurrence.name, packageVersion: occurrence.version, purl: occurrence.purl }],
        groups,
      )[0]?.vulnerabilities[0];
      found.push({
        key: occurrence.key,
        proposed: occurrence.issue.key,
        issue: {
          kind: "dependency",
          title: `${occurrence.name} ${occurrence.version} ${vulnerability?.displayId ?? occurrence.advisory}`,
          ids: vulnerability?.ids ?? [occurrence.advisory],
          severity: vulnerability?.severity.level ?? "unknown",
          where: occurrence.issue.parts.manifest,
          line: null,
        },
      });
    }
    return match;
  };

  if (side.observation) {
    const match = dependencies(side.observation.sbom);
    if (match) {
      scanned.push("dependency");
      matchedAt = match.recordedAt;
    }
  }
  for (const image of imagesAtCommits(db, [side.commit]).get(side.commit)?.images ?? []) {
    if (image.sbom) dependencies(image.sbom.sbom, { file: image.file, image: image.image });
  }
  for (const kind of FINDING_KINDS) {
    const observation = findingsOfCommits(db, kind, [side.commit]).get(side.commit);
    if (!observation) continue;
    scanned.push(kind);
    const findings = getFindingSet(db, observation.set)?.findings ?? [];
    for (const occurrence of findingOccurrences(kind, lineage, observation.set, findings)) {
      found.push({
        key: occurrence.key,
        proposed: occurrence.issue.key,
        issue: {
          kind,
          title: occurrence.finding.title,
          ids: [occurrence.finding.rule],
          severity: findingRating(occurrence.finding.severity).level,
          where: occurrence.finding.file,
          line: occurrence.finding.startLine,
        },
      });
    }
  }

  const links = linksOf(db, found.map((entry) => entry.key));
  const issues = new Map<string, DiffIssue>();
  for (const entry of found) {
    const issue = canonicalIssue(merges, links.get(entry.key)?.issue ?? entry.proposed);
    if (!issues.has(issue)) issues.set(issue, { issue, handle: issueHandle(issue), ...entry.issue });
  }
  return { issues, scanned, matchedAt };
}

const SEVERITY_ORDER: Record<SeverityLevel, number> = { critical: 0, high: 1, medium: 2, low: 3, none: 4, unknown: 5 };
const compareIssues = (a: DiffIssue, b: DiffIssue) =>
  SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || compareText(a.kind, b.kind) || compareText(a.title, b.title) || compareText(a.issue, b.issue);
const comparePackages = (a: { package: string; manifest: string }, b: { package: string; manifest: string }) =>
  compareText(a.package, b.package) || compareText(a.manifest, b.manifest);

function imagesOf(side: CommitSbom): Map<string, DiffImage> {
  return new Map(side.images.map((image) => [`${image.file}\u0000${image.image}`, { file: image.file, image: image.image, reference: image.reference, digest: image.digest }]));
}

/** What changed from the commit `fromSpec` names to the one `toSpec` names, in the watched copy `copy`. */
export function sbomDiff(ctx: IdentityContext, copy: string, fromSpec: string, toSpec: string): SbomDiff {
  const from = sbomOfResolved(ctx, copy, resolveCommit(ctx, copy, fromSpec));
  const to = sbomOfResolved(ctx, copy, resolveCommit(ctx, copy, toSpec));
  const lineage = copyLineages(readerOf(ctx.db)).get(copy)?.lineage_root ?? null;

  // Packages.
  const comparable = from.observation !== null && to.observation !== null;
  const before = comparable ? packagesOf(getSbomComponents(ctx.db, from.observation!.sbom)) : new Map<string, DiffPackage>();
  const after = comparable ? packagesOf(getSbomComponents(ctx.db, to.observation!.sbom)) : new Map<string, DiffPackage>();
  const added = [...after].filter(([key]) => !before.has(key)).map(([, pkg]) => pkg);
  const removed = [...before].filter(([key]) => !after.has(key)).map(([, pkg]) => pkg);
  const changed: PackageChange[] = [];
  let unchanged = 0;
  for (const [key, old] of before) {
    const now = after.get(key);
    if (!now) continue;
    if (old.versions.join("\u0000") === now.versions.join("\u0000")) unchanged++;
    else changed.push({ package: old.package, name: now.name, ecosystem: now.ecosystem ?? old.ecosystem, manifest: old.manifest, from: old.versions, to: now.versions });
  }

  // Base images.
  const imagesBefore = imagesOf(from);
  const imagesAfter = imagesOf(to);
  const images: SbomDiff["images"] = {
    added: [...imagesAfter].filter(([key]) => !imagesBefore.has(key)).map(([, image]) => image),
    removed: [...imagesBefore].filter(([key]) => !imagesAfter.has(key)).map(([, image]) => image),
    changed: [...imagesBefore].flatMap(([key, old]): ImageChange[] => {
      const now = imagesAfter.get(key);
      if (!now || (now.reference === old.reference && now.digest === old.digest)) return [];
      return [{ file: old.file, image: old.image, from: { reference: old.reference, digest: old.digest }, to: { reference: now.reference, digest: now.digest } }];
    }),
  };
  const byPlace = (a: DiffImage | ImageChange, b: DiffImage | ImageChange) => compareText(a.file, b.file) || compareText(a.image, b.image);

  // Issues: only the kinds scanned at both commits.
  const atFrom = lineage ? issuesAt(ctx, lineage, from) : { issues: new Map<string, DiffIssue>(), scanned: [], matchedAt: null };
  const atTo = lineage ? issuesAt(ctx, lineage, to) : { issues: new Map<string, DiffIssue>(), scanned: [], matchedAt: null };
  const compared = atFrom.scanned.filter((kind) => atTo.scanned.includes(kind));
  const keep = (issue: DiffIssue) => compared.includes(issue.kind);
  const introduced = [...atTo.issues.values()].filter((issue) => keep(issue) && !atFrom.issues.has(issue.issue)).sort(compareIssues);
  const fixed = [...atFrom.issues.values()].filter((issue) => keep(issue) && !atTo.issues.has(issue.issue)).sort(compareIssues);
  const same = [...atTo.issues.values()].filter((issue) => keep(issue) && atFrom.issues.has(issue.issue)).length;

  const side = (commit: CommitSbom, resolved: ResolvedCommit, at: { scanned: IssueKind[]; matchedAt: string | null }): DiffSide => ({
    ...resolved,
    sbom: commit.observation?.sbom ?? null,
    matchedAt: at.matchedAt,
    scanned: at.scanned,
  });
  return {
    copy,
    path: from.path,
    from: side(from, { spec: fromSpec.trim(), commit: from.commit, refs: from.refs }, atFrom),
    to: side(to, { spec: toSpec.trim(), commit: to.commit, refs: to.refs }, atTo),
    readAt: ctx.db.now().toISOString(),
    comparable,
    packages: { added: added.sort(comparePackages), removed: removed.sort(comparePackages), changed: changed.sort(comparePackages), unchanged },
    images: { added: images.added.sort(byPlace), removed: images.removed.sort(byPlace), changed: images.changed.sort(byPlace) },
    issues: { introduced, fixed, unchanged: same, compared },
  };
}
