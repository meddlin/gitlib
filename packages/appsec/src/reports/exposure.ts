// The CVE exposure search (E7 step 3, question 1): which of my repos, at which commits and refs, include a package
// affected by CVE-X, and since when.
//
// Any id of the vulnerability works: the CVE, a GHSA, PYSEC, GO, RUSTSEC... It is found in the vulnerability groups
// (advisories joined by their aliases) as gitlib knew them at the time asked, and shown by the group's display id. The
// group's advisory ids are looked up in each scanned commit's newest match run, the commits in the watched copies'
// refs, and "since when" in each clone's git history (since-when.ts).
//
// Only scanned and matched commits are known. A followed commit that was not scanned, not matched, or matched without
// a database for the vulnerability's ecosystem is listed as not checked, never as not affected.
//
// A commit's base images (the registry images its Dockerfiles' FROM lines name, E10) count as part of it: a package in
// one is exposure of the commit, marked with the image, and an image with no SBOM or match makes the commit not
// checked.

import type { AsOfQuery } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import { vulnerabilityGroupsAsOf, type VulnerabilityGroup } from "../dependencies/groups.js";
import { latestMatch, type MatchFinding, type SbomMatch } from "../dependencies/matching.js";
import { baseEcosystem } from "../dependencies/purl.js";
import { getSbomComponents, type SbomComponent } from "../dependencies/sbom.js";
import type { SeverityRating } from "../dependencies/severity.js";
import { copyLineages, localCopies, readerOf, watchedCopies } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { distinctImages, imagesAtCommits, type ImageAtCommit } from "../images/store.js";
import { latestMatchAttempts, sbomsOfCommits } from "../scanning/attempts.js";
import type { AdvisoryNote, RefName } from "../scanning/results.js";
import { commitsScannedThrough, compareText, componentsOf, ecosystemsOf, firstPublished, refTargetsAsOf } from "./read.js";
import { gitManifestHistory, sinceWhen, type ManifestHistory, type SinceWhenResult } from "./since-when.js";

/** The vulnerability searched for, as gitlib knew it at the time asked. */
export interface ExposureVulnerability {
  /** The group's CVE, else its GHSA, else an advisory's own id. For showing only. */
  displayId: string;
  /** Every id of the group: advisories held and the aliases they name. */
  ids: string[];
  severity: SeverityRating;
  withdrawn: boolean;
  summary: string | null;
  /** The earliest `published` of its advisories. */
  published: string | null;
  /** The ecosystems its advisories name (base names: `npm`, `PyPI`, `Debian`). */
  ecosystems: string[];
  advisories: AdvisoryNote[];
}

/** An affected package of one commit. */
export interface ExposedPackage {
  ecosystem: string;
  name: string;
  version: string;
  purl: string | null;
  /** Where Syft found it in the commit: the manifests or lockfiles. */
  manifests: string[];
  /** The advisory ids the match run reported for it. */
  advisories: string[];
  /**
   * Set when the package is in a base image the commit's Dockerfile names, not in the repository: the Dockerfile, the
   * image and the reference it names, and the digest that reference resolved to. Then `manifests` are paths inside the
   * image, and "since when" is not worked out.
   */
  baseImage: { file: string; image: string; reference: string; digest: string } | null;
}

export interface ExposedCommit {
  commit: string;
  /** The followed refs that pointed at it; empty for an earlier scanned commit no ref points at now. */
  refs: RefName[];
  /** True when the default branch pointed at it. */
  tip: boolean;
  /** The commit's own SBOM; null when only a base image's SBOM has the package and the commit's own has none. */
  sbom: string | null;
  /** When gitlib recorded the (newest) match run that found it. */
  matchedAt: string;
  packages: ExposedPackage[];
}

/** "Since when" for one affected package of one manifest. */
export interface PackageSinceWhen {
  ecosystem: string;
  name: string;
  version: string;
  manifest: string;
  /** The commit gitlib walked back from: the newest affected commit, the tip when it is affected. */
  from: string;
  /** Null when the search was asked without it. */
  result: SinceWhenResult | null;
}

/** A watched repository that includes the vulnerability at one or more scanned commits. */
export interface RepoExposure {
  copy: string;
  path: string;
  lineageRoot: string | null;
  /**
   * The default-branch tip: `affected`, `not-affected` (checked, not there), or `not-checked` (not scanned, not
   * matched, or no database for the ecosystem). Null when no tip was recorded.
   */
  tip: { commit: string; ref: RefName; state: "affected" | "not-affected" | "not-checked" } | null;
  /** Affected commits: those a followed ref points at (tip first, then tags), then earlier scanned commits. */
  commits: ExposedCommit[];
  sinceWhen: PackageSinceWhen[];
}

/**
 * Why a followed commit says nothing about the vulnerability:
 * - `not-scanned`: no SBOM (or the repository can't be scanned: no lineage, so no commits are followed);
 * - `not-matched`: an SBOM no match run had been recorded for;
 * - `unchecked`: matched without a database for the vulnerability's ecosystem;
 * - `image-not-checked`: the commit itself was checked, but a base image it names has no SBOM (not resolved yet, over
 *   the size limit, or the registry failed), no match run, or no database for the vulnerability's ecosystem.
 */
export type GapState = "not-scanned" | "not-matched" | "unchecked" | "image-not-checked" | "cant-scan";

export interface CoverageGap {
  copy: string;
  path: string;
  /** Null for a repository that can't be scanned. */
  commit: string | null;
  refs: RefName[];
  state: GapState;
  detail: string | null;
}

export interface CveExposure {
  /** The id as asked. */
  query: string;
  /** The time asked about, or null for now. */
  asOf: string | null;
  /** Null when gitlib holds no advisory with this id or alias (by `asOf`). */
  vulnerability: ExposureVulnerability | null;
  exposed: RepoExposure[];
  /** Watched repositories whose followed commits were all checked and none includes it. */
  notAffected: { copy: string; path: string; commits: number }[];
  /** Followed commits of watched repositories that say nothing about it. */
  gaps: CoverageGap[];
  /** How many repositories were watched. */
  watched: number;
}

export interface ExposureOptions {
  /** What gitlib knew at this recorded time. Default: now. */
  asOf?: AsOfQuery["asOf"];
  /** Work out "since when" from git history (default true). */
  sinceWhen?: boolean;
  /** Reads a copy's history; default: git on the clone where gitlib last saw it. Tests pass a fake. */
  history?: (copy: string, path: string) => ManifestHistory | null;
}

/** A query that can only be an advisory id: letters, digits and `-_.:`, at most 100 characters. */
export const ADVISORY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,99}$/;

const advisoryNote = (group: VulnerabilityGroup): AdvisoryNote[] =>
  group.advisories.map((advisory) => ({
    id: advisory.id,
    summary: advisory.summary,
    rating: advisory.rating,
    published: advisory.published,
    modified: advisory.modified,
    withdrawn: advisory.withdrawn,
  }));

function vulnerabilityOf(group: VulnerabilityGroup): ExposureVulnerability {
  return {
    displayId: group.displayId,
    ids: group.ids,
    severity: group.severity,
    withdrawn: group.withdrawn,
    summary: group.advisories.find((advisory) => advisory.summary)?.summary ?? null,
    published: firstPublished(group),
    ecosystems: ecosystemsOf(group),
    advisories: advisoryNote(group),
  };
}

/** The group an id belongs to, compared without regard to case (GHSA ids are lower case after the prefix). */
function findGroup(groups: readonly VulnerabilityGroup[], query: string): VulnerabilityGroup | null {
  const wanted = query.trim().toUpperCase();
  return groups.find((group) => group.ids.some((id) => id.toUpperCase() === wanted)) ?? null;
}

/** Whether a match run checked the vulnerability's ecosystems (with none known, whether it checked everything). */
function checked(match: Pick<SbomMatch, "unchecked">, ecosystems: readonly string[] | null): boolean {
  if (match.unchecked.length === 0) return true;
  if (ecosystems === null || ecosystems.length === 0) return false;
  const missing = new Set(match.unchecked.map((item) => baseEcosystem(item.ecosystem)));
  return ecosystems.every((ecosystem) => !missing.has(ecosystem));
}

function exposedPackages(
  findings: readonly MatchFinding[],
  ids: ReadonlySet<string>,
  components: readonly SbomComponent[],
  baseImage: ExposedPackage["baseImage"] = null,
): ExposedPackage[] {
  const byPackage = new Map<string, ExposedPackage>();
  for (const finding of findings) {
    if (!ids.has(finding.advisoryId)) continue;
    const key = [finding.ecosystem, finding.packageName, finding.packageVersion].join("\u0000");
    const pkg = byPackage.get(key) ?? {
      ecosystem: finding.ecosystem,
      name: finding.packageName,
      version: finding.packageVersion,
      purl: finding.purl,
      manifests: [...new Set(componentsOf(finding, components).flatMap((component) => component.locations))].sort(compareText),
      advisories: [],
      baseImage,
    };
    pkg.purl ??= finding.purl;
    if (!pkg.advisories.includes(finding.advisoryId)) pkg.advisories.push(finding.advisoryId);
    pkg.advisories.sort(compareText);
    byPackage.set(key, pkg);
  }
  return [...byPackage.values()].sort((a, b) => compareText(a.name, b.name) || compareText(a.version, b.version));
}

/** The clone of a copy where gitlib last saw it, read with git. */
function defaultHistory(ctx: IdentityContext): (copy: string, path: string) => ManifestHistory | null {
  let records: Map<string, string> | null = null;
  return (_copy, path) => {
    records ??= new Map(ctx.app.loadRepositories().map((record) => [record.relativePath, record.absolutePath]));
    const absolute = records.get(path);
    return absolute === undefined ? null : gitManifestHistory(absolute);
  };
}

/**
 * Which watched repositories, at which scanned commits and refs, include a package affected by the vulnerability
 * `query` names (any of its ids), and since when, as gitlib knew it at `options.asOf`.
 */
export function cveExposure(ctx: IdentityContext, query: string, options: ExposureOptions = {}): CveExposure {
  const { db } = ctx;
  const asOf = options.asOf;
  const read = readerOf(db);
  const group = findGroup(vulnerabilityGroupsAsOf(db, { asOf }), query);
  const ids = new Set(group?.ids ?? []);
  const ecosystems = group ? ecosystemsOf(group) : null;

  const watched = [...watchedCopies(read, asOf).keys()];
  const placesThen = localCopies(read, asOf);
  const placesNow = localCopies(read);
  const lineages = copyLineages(read, asOf);
  const history = options.history ?? defaultHistory(ctx);

  const result: CveExposure = {
    query,
    asOf: asOf === undefined ? null : isoTime(asOf),
    vulnerability: group ? vulnerabilityOf(group) : null,
    exposed: [],
    notAffected: [],
    gaps: [],
    watched: watched.length,
  };

  const matches = new Map<string, SbomMatch | null>();
  const matchOf = (sbom: string) => {
    if (!matches.has(sbom)) matches.set(sbom, latestMatch(db, sbom, { asOf }));
    return matches.get(sbom)!;
  };
  const components = new Map<string, SbomComponent[]>();
  const componentsOfSbom = (sbom: string) => {
    if (!components.has(sbom)) components.set(sbom, getSbomComponents(db, sbom));
    return components.get(sbom)!;
  };

  const repos = watched
    .map((copy) => ({ copy, path: placesThen.get(copy)?.path ?? placesNow.get(copy)?.path ?? copy }))
    .sort((a, b) => compareText(a.path, b.path));

  for (const { copy, path } of repos) {
    const { defaultBranch, targets } = refTargetsAsOf(read, copy, asOf);
    if (defaultBranch === null) {
      result.gaps.push({ copy, path, commit: null, refs: [], state: "cant-scan", detail: "no lineage recorded, so its commits are not followed" });
      continue;
    }
    const earlier = commitsScannedThrough(db, copy, asOf).filter((scanned) => !targets.some((target) => target.commit === scanned.commit));
    const all = [...targets.map((target) => ({ commit: target.commit, refs: target.refs })), ...earlier.map((scanned) => ({ commit: scanned.commit, refs: [] as RefName[] }))];
    const observations = sbomsOfCommits(db, all.map((item) => item.commit), { asOf });
    const images = imagesAtCommits(db, all.map((item) => item.commit), asOf === undefined ? {} : { asOf });

    const exposed: ExposedCommit[] = [];
    let tipState: "affected" | "not-affected" | "not-checked" | null = null;
    let checkedCount = 0;
    for (const item of all) {
      const isTip = item.refs.some((ref) => ref.ref === defaultBranch);
      const atRef = item.refs.length > 0;
      const observation = observations.get(item.commit);
      const match = observation ? matchOf(observation.sbom) : null;
      const packages = match && ids.size > 0 ? exposedPackages(match.findings, ids, componentsOfSbom(observation!.sbom)) : [];
      const matchedAt = packages.length > 0 ? [match!.recordedAt] : [];
      // Its base images: their SBOMs' packages, and the images that say nothing.
      const imageGaps: string[] = [];
      for (const image of distinctImages(images.get(item.commit)?.images ?? [])) {
        const imageSbom = image.sbom?.sbom;
        const imageMatch = imageSbom ? matchOf(imageSbom) : null;
        if (!imageSbom || !imageMatch) {
          imageGaps.push(`${imageLabel(image)}: ${imageSbom ? "its SBOM is not matched yet" : imageProblem(image)}`);
          continue;
        }
        const found = ids.size > 0 ? exposedPackages(imageMatch.findings, ids, componentsOfSbom(imageSbom), { file: image.file, image: image.image, reference: image.reference, digest: image.sbom!.digest }) : [];
        if (found.length > 0) {
          packages.push(...found);
          matchedAt.push(imageMatch.recordedAt);
        } else if (!checked(imageMatch, ecosystems)) {
          imageGaps.push(`${imageLabel(image)}: no advisory database for ${imageMatch.unchecked.map((each) => each.ecosystem).join(", ")}`);
        }
      }
      if (packages.length > 0) {
        exposed.push({ commit: item.commit, refs: item.refs, tip: isTip, sbom: observation?.sbom ?? null, matchedAt: matchedAt.sort(compareText).at(-1)!, packages });
        if (isTip) tipState = "affected";
        continue;
      }
      if (!atRef) continue;
      let gap: GapState | null = null;
      let detail: string | null = null;
      if (!observation) gap = "not-scanned";
      else if (!match) {
        gap = "not-matched";
        // Read now, say whether its newest match failed or was never tried: "not matched yet" would hide a failure.
        const attempt = asOf === undefined ? latestMatchAttempts(db, [observation.sbom]).get(observation.sbom) : undefined;
        detail = attempt?.outcome === "failed" ? `its match failed: ${attempt.error ?? "no reason recorded"}` : asOf === undefined ? "no match run yet" : null;
      }
      else if (!checked(match, ecosystems)) {
        gap = "unchecked";
        detail = `no advisory database for ${match.unchecked.map((item) => item.ecosystem).join(", ")}`;
      } else if (imageGaps.length > 0) {
        gap = "image-not-checked";
        detail = `base image ${imageGaps.join("; base image ")}`;
      }
      if (gap) {
        result.gaps.push({ copy, path, commit: item.commit, refs: item.refs, state: gap, detail });
        if (isTip) tipState = "not-checked";
      } else {
        checkedCount++;
        if (isTip) tipState = "not-affected";
      }
    }

    if (exposed.length === 0) {
      if (targets.length > 0 && checkedCount === targets.length) result.notAffected.push({ copy, path, commits: checkedCount });
      continue;
    }

    const tipTarget = targets.find((target) => target.refs.some((ref) => ref.ref === defaultBranch));
    const tipRef = tipTarget?.refs.find((ref) => ref.ref === defaultBranch);
    result.exposed.push({
      copy,
      path,
      lineageRoot: lineages.get(copy)?.lineage_root ?? null,
      tip: tipTarget && tipRef ? { commit: tipTarget.commit, ref: tipRef, state: tipState ?? "not-checked" } : null,
      commits: exposed,
      sinceWhen: sinceWhenFor(copy, placesNow.get(copy)?.path ?? path, exposed, componentsOfSbom, options.sinceWhen === false ? null : history),
    });
  }
  return result;
}

/** A base image as its Dockerfile names it: `node:22 (Dockerfile)`. */
const imageLabel = (image: ImageAtCommit): string => `${image.image}${image.reference.startsWith("sha256:") ? "@" : ":"}${image.reference} (${image.file})`;

/** Why a base image has no SBOM, in words. */
function imageProblem(image: ImageAtCommit): string {
  if (image.resolution?.outcome === "too-large") return "larger than the size limit, so it was not pulled";
  if (image.failure) return `its registry lookup failed (${image.failure.error ?? "no reason given"})`;
  if (!image.resolution) return "not looked up yet";
  return "no SBOM made yet";
}

/**
 * "Since when" for each affected package of each manifest, walked back from its newest affected commit: the tip when
 * it is affected, else the newest affected tag, else the newest earlier scanned commit.
 */
function sinceWhenFor(
  copy: string,
  path: string,
  commits: readonly ExposedCommit[],
  componentsOfSbom: (sbom: string) => SbomComponent[],
  history: ((copy: string, path: string) => ManifestHistory | null) | null,
): PackageSinceWhen[] {
  const done = new Map<string, PackageSinceWhen>();
  let reader: ManifestHistory | null | undefined;
  for (const commit of commits) {
    for (const pkg of commit.packages) {
      // A base image's packages are not in the repository's history; the commit's own SBOM is needed to look.
      if (pkg.baseImage !== null || commit.sbom === null) continue;
      const components = componentsOf(
        { purl: pkg.purl, ecosystem: pkg.ecosystem, packageName: pkg.name, packageVersion: pkg.version },
        componentsOfSbom(commit.sbom),
      );
      for (const manifest of pkg.manifests) {
        const key = [manifest, pkg.ecosystem, pkg.name, pkg.version].join("\u0000");
        if (done.has(key)) continue;
        const entry: PackageSinceWhen = { ecosystem: pkg.ecosystem, name: pkg.name, version: pkg.version, manifest, from: commit.commit, result: null };
        done.set(key, entry);
        if (history === null) continue;
        if (reader === undefined) reader = history(copy, path);
        if (reader === null) {
          entry.result = { ok: false, problem: "no-clone", message: `the clone was not found at ${path}`, manifest: manifest.replace(/^\/+/, ""), from: commit.commit };
          continue;
        }
        // Look for the package as Syft named it in this manifest: that is how the manifest names it.
        const component = components.find((item) => item.locations.includes(manifest));
        entry.result = sinceWhen(reader, {
          from: commit.commit,
          manifest,
          pkg: { ecosystem: component?.ecosystem ?? baseEcosystem(pkg.ecosystem), name: component?.name ?? pkg.name, version: component?.version ?? pkg.version },
        });
      }
    }
  }
  return [...done.values()];
}
