// The release report (E7 step 4, question 3): for a release, what did we know when it shipped, and what do we know
// now? Four views of the release's commit (docs/appsec-time-model.md, "How questions 1–3 read the model"):
//
// - gitlib knew at ship time: the commit's SBOM, its newest match run and the advisory groups, all as of the ship
//   time. With no SBOM recorded by then it says "not scanned by ship time", never "nothing found";
// - publicly known at ship time: the commit's SBOM and newest match run now, keeping only advisories whose own
//   `published` date is at or before the ship time (and not withdrawn by then), grouped by their aliases. It is
//   reconstructed from the newest version of each advisory gitlib holds (decision 1), and labelled so;
// - known now: the same as of now;
// - learned since shipping: what "known now" has that "gitlib knew at ship time" did not, and what it no longer has.
//
// The ship time comes from the best source (decision 2): set by hand, the forge's release, the date on a tag that was
// there before gitlib watched the repo, or when gitlib first saw the tag. The last two are approximate and say so. A
// tag date comes before gitlib looked, so "gitlib knew at ship time" reads "not scanned by ship time" for it, as it is.
//
// Each view also reads the commit's base images (E10), as gitlib knew them at that view's time: their SBOMs' matches
// are part of the release. A view is vulnerable when the commit or one of its images is, and a clean commit whose
// images were not all checked reads "clean in what was checked".

import { type AsOfQuery } from "../db/facts.js";
import { advisoriesAsOf, type AdvisoryVersion } from "../dependencies/advisories.js";
import { groupAdvisories, vulnerabilityGroupsAsOf, type VulnerabilityGroup } from "../dependencies/groups.js";
import { latestMatch, type MatchFinding, type SbomMatch } from "../dependencies/matching.js";
import type { ToolInfo, UncheckedEcosystem } from "../scan-runner/contract.js";
import type { LocalCopyKey } from "../identities/keys.js";
import { localCopies, readerOf, refsOf } from "../identities/read.js";
import { listReleases, type ReleaseView } from "../identities/releases.js";
import type { ReleaseSource } from "../identities/schema.js";
import type { IdentityContext } from "../identities/sync.js";
import { distinctImages, imagesAtCommits, type ImageAtCommit } from "../images/store.js";
import { latestMatchAttempts, sbomsOfCommits, type SbomObservation } from "../scanning/attempts.js";
import { isClean, vulnerablePackages, type PackageVulnerability, type VulnerablePackage } from "../scanning/results.js";
import { compareText } from "./read.js";

/**
 * Where one view stands:
 * - `not-scanned`: no SBOM of the commit was recorded (by ship time, for "gitlib knew");
 * - `not-matched`: an SBOM, but no match run (by then);
 * - `vulnerable`, `clean` (every ecosystem checked), `clean-unchecked` (clean in what was checked), `no-packages`.
 */
export type ViewState = "not-scanned" | "not-matched" | "vulnerable" | "clean" | "clean-unchecked" | "no-packages";

/** A base image the release's commit names, in one view. */
export interface ReportImageView {
  /** The Dockerfile, the image and the reference its FROM names. */
  file: string;
  image: string;
  reference: string;
  /** The digest the reference resolved to, when it had by then. */
  digest: string | null;
  /** `not-scanned` when it has no SBOM (by then): not resolved, over the size limit, or the registry failed. */
  state: ViewState;
  packages: VulnerablePackage[];
}

/** One view of the release's commit. */
export interface ReportView {
  /** The commit's and its base images' together: vulnerable when any is; clean only when every one was checked. */
  state: ViewState;
  /** The SBOM read, when there was one. */
  sbom: { sha256: string; scannedAt: string; generator: ToolInfo } | null;
  /** The match run read, when there was one. */
  match: { recordedAt: string; matcher: ToolInfo; databasesSha256: string; unchecked: UncheckedEcosystem[]; complete: boolean } | null;
  /** The commit's own vulnerable packages. */
  packages: VulnerablePackage[];
  /** Its base images, each with its own state and packages. */
  baseImages: ReportImageView[];
}

/** One vulnerability of one package that the two views disagree on. */
export interface LearnedItem {
  ecosystem: string;
  name: string;
  version: string;
  purl: string | null;
  vulnerability: PackageVulnerability;
  /** The base image the package is in (its Dockerfile and image), or null for the repository's own. */
  baseImage: { file: string; image: string } | null;
  /**
   * For something learned: true when one of its advisories was published at or before the ship time (it was public,
   * gitlib had not matched it yet), false when all were published after, null when none gives a date.
   */
  publicAtShipTime: boolean | null;
}

export interface ReleaseReport {
  copy: LocalCopyKey;
  path: string;
  tag: string;
  /**
   * The commit the tag pointed at when it shipped, as gitlib knew it; for a ship time before gitlib first saw the tag,
   * the one it first saw; else (the tag was never seen) the one it points at now.
   */
  commit: string | null;
  /** Set when the tag points somewhere else now. */
  movedTo: string | null;
  shippedAt: string;
  source: ReleaseSource;
  /** True when the ship time is the date on the tag (`tag_date`) or when gitlib first saw it (`tag_seen`). */
  approximate: boolean;
  /** When gitlib first recorded an SBOM of the commit, from any clone; null if never. */
  firstScannedAt: string | null;
  /** When the report was read: what "now" means below. */
  readAt: string;
  knewAtShipTime: ReportView;
  /** Reconstructed: today's advisories filtered by their published dates. */
  publicAtShipTime: ReportView & { undated: number };
  knownNow: ReportView;
  /** When known now is `not-matched` because the newest match of the commit's SBOM failed: why. Else null. */
  matchFailedNow: string | null;
  learnedSinceShipping: {
    /** False when "gitlib knew at ship time" had nothing to compare against (not scanned or not matched by then). */
    comparable: boolean;
    learned: LearnedItem[];
    /** Reported at ship time, and no longer: withdrawn, or the matcher stopped reporting it. */
    noLongerReported: LearnedItem[];
  };
}

type AsOf = AsOfQuery["asOf"];

function stateOf(observation: SbomObservation | null, match: SbomMatch | null, findings: readonly MatchFinding[]): ViewState {
  if (!observation) return "not-scanned";
  if (!match) return "not-matched";
  if (findings.length > 0) return "vulnerable";
  if (match.outcome === "no-packages") return "no-packages";
  // The public view filters findings out of a run that had some: what is left is judged like a clean run.
  return isClean({ outcome: "clean", complete: match.complete }) ? "clean" : "clean-unchecked";
}

/** A base image and what was read of it for one view: its SBOM's match run, and the findings kept. */
interface ImageRead {
  image: ImageAtCommit;
  match: SbomMatch | null;
  findings: readonly MatchFinding[];
}

function imageView(read: ImageRead, groups: readonly VulnerabilityGroup[]): ReportImageView {
  const { image, match, findings } = read;
  const state: ViewState = !image.sbom ? "not-scanned" : !match ? "not-matched" : findings.length > 0 ? "vulnerable" : match.outcome === "no-packages" ? "no-packages" : match.complete ? "clean" : "clean-unchecked";
  return { file: image.file, image: image.image, reference: image.reference, digest: image.sbom?.digest ?? image.resolution?.digest ?? null, state, packages: match ? vulnerablePackages(findings, groups) : [] };
}

/** The commit's own state and its images' together. */
function combined(own: ViewState, images: readonly ReportImageView[]): ViewState {
  if (own === "not-scanned" || own === "not-matched") return own;
  if (own === "vulnerable" || images.some((image) => image.state === "vulnerable")) return "vulnerable";
  if (images.every((image) => image.state === "clean" || image.state === "no-packages")) return own;
  return "clean-unchecked";
}

function view(
  observation: SbomObservation | null,
  match: SbomMatch | null,
  findings: readonly MatchFinding[],
  groups: readonly VulnerabilityGroup[],
  images: readonly ImageRead[] = [],
): ReportView {
  const baseImages = images.map((image) => imageView(image, groups));
  return {
    state: combined(stateOf(observation, match, findings), baseImages),
    sbom: observation ? { sha256: observation.sbom, scannedAt: observation.recordedAt, generator: observation.generator } : null,
    match: match
      ? { recordedAt: match.recordedAt, matcher: match.matcher, databasesSha256: match.databasesSha256, unchecked: match.unchecked, complete: match.complete }
      : null,
    packages: match ? vulnerablePackages(findings, groups) : [],
    baseImages,
  };
}

/** The commit's base images and their SBOMs' newest match runs, as gitlib knew them at `asOf`. */
function readImages(ctx: IdentityContext, commit: string | null, asOf: AsOf | undefined): ImageRead[] {
  if (commit === null) return [];
  const images = distinctImages(imagesAtCommits(ctx.db, [commit], asOf === undefined ? {} : { asOf }).get(commit)?.images ?? []);
  return images.map((image) => {
    const match = image.sbom ? latestMatch(ctx.db, image.sbom.sbom, asOf === undefined ? {} : { asOf }) : null;
    return { image, match, findings: match?.findings ?? [] };
  });
}

/** Every vulnerable package of a view, each with the base image it is in (null for the commit's own). */
const allPackages = (view: ReportView): { pkg: VulnerablePackage; baseImage: LearnedItem["baseImage"] }[] => [
  ...view.packages.map((pkg) => ({ pkg, baseImage: null })),
  ...view.baseImages.flatMap((image) => image.packages.map((pkg) => ({ pkg, baseImage: { file: image.file, image: image.image } }))),
];

/** The commit's SBOM and newest match run, as gitlib knew them at `asOf`. */
function readCommit(ctx: IdentityContext, commit: string | null, asOf: AsOf | undefined): { observation: SbomObservation | null; match: SbomMatch | null } {
  if (commit === null) return { observation: null, match: null };
  const observation = sbomsOfCommits(ctx.db, [commit], asOf === undefined ? {} : { asOf }).get(commit) ?? null;
  const match = observation ? latestMatch(ctx.db, observation.sbom, asOf === undefined ? {} : { asOf }) : null;
  return { observation, match };
}

const packageKey = (pkg: Pick<VulnerablePackage, "ecosystem" | "name" | "version">) => [pkg.ecosystem, pkg.name, pkg.version].join("\u0000");

type Placed = { pkg: VulnerablePackage; baseImage: LearnedItem["baseImage"] };
const placedKey = ({ pkg, baseImage }: Placed) => [baseImage?.file ?? "", baseImage?.image ?? "", packageKey(pkg)].join("\u0000");

/**
 * Each package's vulnerabilities in `a` that no vulnerability of the same package in the same place (the repository,
 * or the same Dockerfile's image) in `b` shares an advisory id with.
 */
function difference(a: readonly Placed[], b: readonly Placed[]): { pkg: VulnerablePackage; baseImage: LearnedItem["baseImage"]; vulnerability: PackageVulnerability }[] {
  const idsIn = new Map<string, Set<string>>();
  for (const placed of b) {
    const ids = idsIn.get(placedKey(placed)) ?? new Set<string>();
    for (const vulnerability of placed.pkg.vulnerabilities) for (const id of [...vulnerability.ids, ...vulnerability.advisories.map((note) => note.id)]) ids.add(id);
    idsIn.set(placedKey(placed), ids);
  }
  const out: { pkg: VulnerablePackage; baseImage: LearnedItem["baseImage"]; vulnerability: PackageVulnerability }[] = [];
  for (const placed of a) {
    const ids = idsIn.get(placedKey(placed)) ?? new Set<string>();
    for (const vulnerability of placed.pkg.vulnerabilities) {
      if (!vulnerability.advisories.some((note) => ids.has(note.id))) out.push({ ...placed, vulnerability });
    }
  }
  return out;
}

/** Whether an advisory was public at `time`: published by then and not withdrawn by then. */
const publicAt = (advisory: Pick<AdvisoryVersion, "published" | "withdrawn">, time: string): boolean =>
  advisory.published !== null && advisory.published <= time && (advisory.withdrawn === null || advisory.withdrawn > time);

/**
 * The report on the release `tag` of the watched clone `copy`, or null when gitlib has no such release. "Now" is
 * appsec.db's clock (a test's clock in tests).
 */
export function releaseReport(ctx: IdentityContext, copy: LocalCopyKey, tag: string): ReleaseReport | null {
  const { db } = ctx;
  const release: ReleaseView | undefined = listReleases(db, copy).find((item) => item.tag === tag);
  if (!release) return null;
  const read = readerOf(db);
  const shippedAt = release.shippedAt;
  const ref = `refs/tags/${tag}`;
  // A ship time before gitlib first saw the tag (a tag date, or a time set by hand) reads the tag as gitlib first saw it.
  const atShip = refsOf(read, copy, shippedAt).get(ref)?.commit_sha ?? firstSeenCommit(ctx, copy, ref);
  const commit = atShip ?? release.commit;
  const movedTo = atShip !== null && release.commit !== null && release.commit !== atShip ? release.commit : null;

  // gitlib knew at ship time: everything read as of the ship time.
  const then = readCommit(ctx, commit, shippedAt);
  const groupsThen = vulnerabilityGroupsAsOf(db, { asOf: shippedAt });
  const knewAtShipTime = view(then.observation, then.match, then.match?.findings ?? [], groupsThen, readImages(ctx, commit, shippedAt));

  // Known now.
  const now = readCommit(ctx, commit, undefined);
  const nowFindings = now.match?.findings ?? [];
  const nowImages = readImages(ctx, commit, undefined);
  const knownNow = view(now.observation, now.match, nowFindings, vulnerabilityGroupsAsOf(db), nowImages);

  // Publicly known at ship time, reconstructed: today's newest advisory versions, kept by their own published date.
  const allNowFindings = [...nowFindings, ...nowImages.flatMap((image) => image.findings)];
  const advisories = advisoriesAsOf(db, { ids: [...new Set(allNowFindings.map((finding) => finding.advisoryId))] });
  const byId = new Map(advisories.map((advisory) => [advisory.id, advisory]));
  const isPublic = (finding: MatchFinding) => {
    const advisory = byId.get(finding.advisoryId);
    return advisory !== undefined && publicAt(advisory, shippedAt);
  };
  const publicFindings = nowFindings.filter(isPublic);
  const undated = new Set(allNowFindings.filter((finding) => byId.get(finding.advisoryId)?.published == null).map((finding) => finding.advisoryId)).size;
  const publicGroups = groupAdvisories(advisories.filter((advisory) => publicAt(advisory, shippedAt)));
  const publicImages = nowImages.map((image) => ({ ...image, findings: image.findings.filter(isPublic) }));
  const publicAtShipTime = { ...view(now.observation, now.match, publicFindings, publicGroups, publicImages), undated };

  // Learned since shipping.
  const comparable = knewAtShipTime.state !== "not-scanned" && knewAtShipTime.state !== "not-matched";
  const published = (vulnerability: PackageVulnerability): boolean | null => {
    const dated = vulnerability.advisories.map((note) => byId.get(note.id)?.published ?? note.published).filter((date): date is string => date != null);
    if (dated.length === 0) return null;
    return dated.some((date) => date <= shippedAt);
  };
  const item = ({ pkg, baseImage, vulnerability }: { pkg: VulnerablePackage; baseImage: LearnedItem["baseImage"]; vulnerability: PackageVulnerability }, withPublic: boolean): LearnedItem => ({
    ecosystem: pkg.ecosystem,
    name: pkg.name,
    version: pkg.version,
    purl: pkg.purl,
    vulnerability,
    baseImage,
    publicAtShipTime: withPublic ? published(vulnerability) : null,
  });
  const order = (a: LearnedItem, b: LearnedItem) => compareText(a.name, b.name) || compareText(a.version, b.version) || compareText(a.vulnerability.displayId, b.vulnerability.displayId);

  const firstScannedAt = commit === null ? null : firstObservation(ctx, commit);
  return {
    copy,
    path: localCopies(read).get(copy)?.path ?? copy,
    tag,
    commit,
    movedTo,
    shippedAt,
    source: release.source,
    approximate: release.approximate,
    firstScannedAt,
    readAt: db.now().toISOString(),
    knewAtShipTime,
    publicAtShipTime,
    knownNow,
    matchFailedNow: matchFailure(ctx, knownNow),
    learnedSinceShipping: {
      comparable,
      learned: difference(allPackages(knownNow), allPackages(knewAtShipTime)).map((entry) => item(entry, true)).sort(order),
      noLongerReported: difference(allPackages(knewAtShipTime), allPackages(knownNow)).map((entry) => item(entry, false)).sort(order),
    },
  };
}

/** Why the newest match of a view's SBOM failed, when the view is not matched because of it. */
function matchFailure(ctx: IdentityContext, view: ReportView): string | null {
  if (view.state !== "not-matched" || !view.sbom) return null;
  const attempt = latestMatchAttempts(ctx.db, [view.sbom.sha256]).get(view.sbom.sha256);
  return attempt?.outcome === "failed" ? (attempt.error ?? "no reason recorded") : null;
}

/** The commit gitlib first saw `ref` of `copy` point at, or null if it never saw the ref. */
function firstSeenCommit(ctx: IdentityContext, copy: LocalCopyKey, ref: string): string | null {
  return ctx.db.read((conn) => {
    const row = conn
      .prepare("SELECT commit_sha FROM ref_observations WHERE copy = ? AND ref = ? AND gone = 0 ORDER BY id LIMIT 1")
      .get(copy, ref) as { commit_sha: string } | undefined;
    return row?.commit_sha ?? null;
  });
}

/** When gitlib first recorded an SBOM of `commit`, through any clone. */
function firstObservation(ctx: IdentityContext, commit: string): string | null {
  return ctx.db.read((conn) => {
    const row = conn
      .prepare(
        `SELECT MIN(recording.recorded_at) AS first FROM sbom_observations observation
         JOIN recordings recording ON recording.id = observation.recording_id WHERE observation.commit_sha = ?`,
      )
      .get(commit) as { first: string | null } | undefined;
    return row?.first ?? null;
  });
}
