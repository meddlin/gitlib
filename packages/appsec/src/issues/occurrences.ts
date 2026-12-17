// Dependency occurrences: one package of an SBOM affected by one advisory, within one lineage.
//
// A match run's findings name packages as OSV does (ecosystem, name, version). Each is tied to the SBOM components it
// is, by `purlOsvKey`, which is how the match run itself chose its purl. A finding can be several components: the same
// package and version in two lockfiles (Syft lists one component per lockfile), or two builds of one version. Each is its
// own occurrence, and those in different manifests sort into different issues (identities decision 3). A finding with no
// matching component is kept as one occurrence with no manifest, keyed by the matcher's own name for the package. The
// repository's own packages (`SbomComponent.project`) are never matched, so a finding is never tied to one of them.
//
// Occurrences are content-keyed, like the SBOM: every commit of the lineage whose SBOM it is has it, and a re-match that
// reports it again is the same occurrence.

import type { AppsecDatabase } from "../db/database.js";
import { latestMatch, type MatchFinding } from "../dependencies/matching.js";
import { purlOsvKey, osvPackageKey } from "../dependencies/purl.js";
import { getSbomComponents, type SbomComponent } from "../dependencies/sbom.js";
import { copyLineages, readerOf, watchedCopies } from "../identities/read.js";
import { sbomsOfCommits } from "../scanning/attempts.js";
import { refTargets } from "../scanning/scan.js";
import { dependencyIssueKey, fallbackPackage, manifestOf, occurrenceKey, type DependencyIssueParts } from "./keys.js";
import { imageManifest, imagesAtCommits } from "../images/store.js";

/** One package of an SBOM affected by one advisory, within one lineage. */
export interface DependencyOccurrence {
  /** Its key (`occurrenceKey`). */
  key: string;
  lineage: string;
  sbom: string;
  /** The SBOM component's position, or null when no component matched the finding. */
  position: number | null;
  advisory: string;
  /** As the matcher named the package. */
  ecosystem: string;
  name: string;
  version: string;
  purl: string | null;
  licenses: string[];
  /** The issue it starts when no recorded issue takes it, and what that issue's key is made of. */
  issue: { key: string; parts: DependencyIssueParts };
}

/** What an occurrence link stores as its parts. */
export const dependencyOccurrenceParts = (occurrence: DependencyOccurrence): Record<string, unknown> => ({
  position: occurrence.position,
  advisory: occurrence.advisory,
  ecosystem: occurrence.ecosystem,
  name: occurrence.name,
  version: occurrence.version,
  purl: occurrence.purl,
  manifest: occurrence.issue.parts.manifest,
  package: occurrence.issue.parts.package,
});

/** Components by the `osvPackageKey` of their purl, the repository's own left out. */
function componentIndex(components: readonly SbomComponent[]): Map<string, SbomComponent[]> {
  const index = new Map<string, SbomComponent[]>();
  for (const component of components) {
    const key = component.purl === null || component.project ? null : purlOsvKey(component.purl);
    if (key === null) continue;
    index.set(key, [...(index.get(key) ?? []), component]);
  }
  return index;
}

/**
 * The occurrences a match run's findings make in an SBOM of `lineage`. Pure. With `image`, the SBOM is of a base image
 * that Dockerfile `image.file` names (E10): every occurrence's manifest is the Dockerfile and the image (so upgrading the
 * image's tag keeps the issue), and its key says so, so two Dockerfiles naming one image are two issues.
 */
export function dependencyOccurrences(
  lineage: string,
  sbom: string,
  components: readonly SbomComponent[],
  findings: readonly MatchFinding[],
  image?: { file: string; image: string },
): DependencyOccurrence[] {
  const index = componentIndex(components);
  const byPurl = new Map<string, SbomComponent[]>();
  for (const component of components) {
    if (component.purl !== null && !component.project) byPurl.set(component.purl, [...(byPurl.get(component.purl) ?? []), component]);
  }

  const out = new Map<string, DependencyOccurrence>();
  for (const finding of findings) {
    let matched = index.get(osvPackageKey(finding.ecosystem, finding.packageName, finding.packageVersion)) ?? [];
    if (matched.length === 0 && finding.purl !== null) matched = byPurl.get(finding.purl) ?? [];
    const places: { position: number | null; manifest: string; package: string; purl: string | null; licenses: string[] }[] =
      matched.length > 0
        ? matched.map((component) => ({
            position: component.position,
            manifest: manifestOf(component.locations),
            package: component.package!,
            purl: component.purl,
            licenses: component.licenses,
          }))
        : [{ position: null, manifest: "", package: fallbackPackage(finding.ecosystem, finding.packageName), purl: finding.purl, licenses: [] }];
    for (const place of places) {
      const own = [sbom, place.position, finding.advisoryId, finding.ecosystem, finding.packageName, finding.packageVersion];
      // Never change what a key hashes: commits' occurrences keep the form they have always had.
      const key = occurrenceKey("dependency", lineage, image ? ["image", image.file, image.image, ...own] : own);
      const manifest = image ? imageManifest(image.file, image.image) : place.manifest;
      const parts: DependencyIssueParts = { manifest, package: place.package, advisory: finding.advisoryId };
      out.set(key, {
        key,
        lineage,
        sbom,
        position: place.position,
        advisory: finding.advisoryId,
        ecosystem: finding.ecosystem,
        name: finding.packageName,
        version: finding.packageVersion,
        purl: place.purl,
        licenses: place.licenses,
        issue: { key: dependencyIssueKey(lineage, parts), parts },
      });
    }
  }
  return [...out.values()];
}

/** Where a current occurrence is: a followed commit of a watched copy. */
export interface OccurrencePlace {
  copy: string;
  commit: string;
  /** Full ref names: the default branch and any tags pointing at the commit. */
  refs: string[];
  /** The commit is the copy's default-branch tip. */
  tip: boolean;
}

export interface CurrentOccurrence extends DependencyOccurrence {
  places: OccurrencePlace[];
}

/**
 * The occurrences at the followed commits (default-branch tip and tags) of watched copies (or `copies`) now: for each
 * commit, its SBOM's newest match run, made into occurrences of the copy's lineage. By occurrence key.
 */
export function currentDependencyOccurrences(db: AppsecDatabase, options: { copies?: readonly string[] } = {}): Map<string, CurrentOccurrence> {
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const copies = options.copies ?? [...watchedCopies(read).keys()];
  const perSbom = new Map<string, { components: SbomComponent[]; findings: MatchFinding[] } | null>();
  const made = new Map<string, DependencyOccurrence[]>();
  const out = new Map<string, CurrentOccurrence>();

  for (const copy of copies) {
    const lineage = lineages.get(copy);
    if (!lineage) continue;
    const targets = refTargets(read, copy);
    const commits = targets.map((target) => target.commit);
    const observations = sbomsOfCommits(db, commits);
    const images = imagesAtCommits(db, commits);
    const contentOf = (sbom: string) => {
      if (!perSbom.has(sbom)) {
        const match = latestMatch(db, sbom);
        perSbom.set(sbom, match && match.findings.length > 0 ? { components: getSbomComponents(db, sbom), findings: match.findings } : null);
      }
      return perSbom.get(sbom) ?? null;
    };
    for (const target of targets) {
      const place: OccurrencePlace = { copy, commit: target.commit, refs: target.refs, tip: target.refs.includes(lineage.default_branch) };
      const add = (madeKey: string, make: () => DependencyOccurrence[]) => {
        if (!made.has(madeKey)) made.set(madeKey, make());
        for (const occurrence of made.get(madeKey)!) {
          const entry = out.get(occurrence.key) ?? { ...occurrence, places: [] };
          if (!entry.places.some((known) => known.copy === place.copy && known.commit === place.commit)) entry.places.push(place);
          out.set(occurrence.key, entry);
        }
      };
      const sbom = observations.get(target.commit)?.sbom;
      const content = sbom ? contentOf(sbom) : null;
      if (sbom && content) add(`${lineage.lineage_root}\u0000${sbom}`, () => dependencyOccurrences(lineage.lineage_root, sbom, content.components, content.findings));
      // The base images its Dockerfiles name (E10): their SBOMs' findings, as occurrences of this commit.
      for (const image of images.get(target.commit)?.images ?? []) {
        const imageSbom = image.sbom?.sbom;
        const found = imageSbom ? contentOf(imageSbom) : null;
        if (!imageSbom || !found) continue;
        add(`${lineage.lineage_root}\u0000${imageSbom}\u0000${image.file}\u0000${image.image}`, () =>
          dependencyOccurrences(lineage.lineage_root, imageSbom, found.components, found.findings, { file: image.file, image: image.image }),
        );
      }
    }
  }
  return out;
}
