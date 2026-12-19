// The SBOM view (E7 step 5): which SBOM a commit of a watched repository has, and the SBOMs of the base images its
// Dockerfiles name, read from what scans recorded. Nothing here scans or writes.
//
// A commit is named the way a person names one: a tag, the default branch (or "tip"), or a commit id (at least 7 hex
// characters) of a followed ref or of any commit scanned through the copy.

import { GitLibError } from "@gitlib/core";
import { getSbom, getSbomComponents, type SbomComponent, type SbomRecord } from "../dependencies/sbom.js";
import { localCopies, readerOf } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { imagesAtCommits } from "../images/store.js";
import { commitsScannedThrough, refTargetsAsOf, toRefName } from "../reports/read.js";
import { sbomsOfCommits, type SbomObservation } from "../scanning/attempts.js";
import type { RefName } from "../scanning/results.js";

/** A commit or ref that names nothing gitlib scanned, or more than one commit. The message says what to give. */
export class AppsecExportError extends GitLibError {}

/** A commit of a watched copy, as a person named it. */
export interface ResolvedCommit {
  /** What was asked for. */
  spec: string;
  commit: string;
  /** The followed refs pointing at it now (default branch first, then tags). Empty for a commit no ref points at. */
  refs: RefName[];
}

const HEX = /^[0-9a-f]{7,64}$/;

/** What a branch can be called: `gitlab/main` and `main` for `refs/remotes/gitlab/main`. */
const branchNames = (ref: string): string[] => {
  const name = toRefName(ref).name;
  return ref.startsWith("refs/remotes/") ? [name, name.slice(name.indexOf("/") + 1)] : [name];
};

/**
 * The commit `spec` names in `copy`: a tag name, the default branch's name (with or without its remote), `tip` (or `HEAD`), a full ref name, or a
 * commit id or its prefix (7 characters or more) among the followed refs' commits and the commits scanned through the
 * copy.
 */
export function resolveCommit(ctx: IdentityContext, copy: string, spec: string): ResolvedCommit {
  const read = readerOf(ctx.db);
  const wanted = spec.trim();
  const { defaultBranch, targets } = refTargetsAsOf(read, copy);
  const refsOf = (commit: string) => targets.find((target) => target.commit === commit)?.refs ?? [];
  const byRef = (ref: string) => targets.find((target) => target.refs.some((name) => name.ref === ref));
  const named =
    (wanted === "tip" || wanted === "HEAD") && defaultBranch !== null
      ? byRef(defaultBranch)
      : (byRef(wanted) ?? byRef(`refs/tags/${wanted}`) ?? (defaultBranch !== null && branchNames(defaultBranch).includes(wanted) ? byRef(defaultBranch) : undefined));
  if (named) return { spec: wanted, commit: named.commit, refs: named.refs };
  const lower = wanted.toLowerCase();
  if (HEX.test(lower)) {
    const commits = new Set([...targets.map((target) => target.commit), ...commitsScannedThrough(ctx.db, copy).map((entry) => entry.commit)]);
    const matches = [...commits].filter((commit) => commit.startsWith(lower));
    if (matches.length === 1) return { spec: wanted, commit: matches[0]!, refs: refsOf(matches[0]!) };
    if (matches.length > 1) throw new AppsecExportError(`${wanted} is the start of ${matches.length} scanned commits: give more of it.`);
  }
  throw new AppsecExportError(
    `${JSON.stringify(wanted)} names no tag, default branch or scanned commit of this repository. Give a tag, "tip", or a scanned commit's id.`,
  );
}

/** One base image a commit's Dockerfile names, and its SBOM when gitlib has one. */
export interface ImageSbomView {
  file: string;
  line: number;
  image: string;
  /** The tag or digest the FROM names. */
  reference: string;
  /** The digest it resolves to now, when resolved. */
  digest: string | null;
  platform: string | null;
  sbom: SbomRecord | null;
}

/** A commit's SBOM and its base images' SBOMs. */
export interface CommitSbom {
  copy: string;
  path: string;
  commit: string;
  refs: RefName[];
  /** The newest scan of the commit that made an SBOM, from any clone; null when it was never scanned. */
  observation: SbomObservation | null;
  sbom: SbomRecord | null;
  images: ImageSbomView[];
}

/** The SBOM of the commit `spec` names in the watched copy `copy`, and its base images' SBOMs. */
export function commitSbom(ctx: IdentityContext, copy: string, spec: string): CommitSbom {
  const resolved = resolveCommit(ctx, copy, spec);
  return sbomOfResolved(ctx, copy, resolved);
}

export function sbomOfResolved(ctx: IdentityContext, copy: string, resolved: ResolvedCommit): CommitSbom {
  const { db } = ctx;
  const observation = sbomsOfCommits(db, [resolved.commit]).get(resolved.commit) ?? null;
  const images = imagesAtCommits(db, [resolved.commit]).get(resolved.commit)?.images ?? [];
  return {
    copy,
    path: localCopies(readerOf(db)).get(copy)?.path ?? copy,
    commit: resolved.commit,
    refs: resolved.refs,
    observation,
    sbom: observation ? getSbom(db, observation.sbom) : null,
    images: images.map((image) => ({
      file: image.file,
      line: image.line,
      image: image.image,
      reference: image.reference,
      digest: image.resolution?.digest ?? null,
      platform: image.resolvedFor,
      sbom: image.sbom ? getSbom(db, image.sbom.sbom) : null,
    })),
  };
}

/** The packages of an SBOM, split as the Security tab shows them. */
export interface SbomPackages {
  sha256: string;
  /** Components with a purl that are not the repository's own: what is matched. */
  packages: SbomComponent[];
  /** Components with no readable purl: they can't be matched. */
  unmatchable: SbomComponent[];
  /** The repository's own packages, not matched. */
  projects: SbomComponent[];
}

/** The components of the SBOM stored under `sha256`, split into packages, unmatchable ones and the repository's own. */
export function sbomPackages(ctx: Pick<IdentityContext, "db">, sha256: string): SbomPackages {
  const components = getSbomComponents(ctx.db, sha256);
  return {
    sha256,
    packages: components.filter((component) => component.purl !== null && !component.project),
    unmatchable: components.filter((component) => component.purl === null && !component.project),
    projects: components.filter((component) => component.project),
  };
}

/** A commit a diff can name: the default-branch tip ("tip") and each tag. */
export interface CommitChoice {
  /** What to ask for: "tip", or the tag's name. */
  spec: string;
  label: string;
  commit: string;
}

/** The tip and the tags of `copy` (newest version first), to choose two to compare. */
export function commitChoices(ctx: IdentityContext, copy: string): CommitChoice[] {
  const { defaultBranch, targets } = refTargetsAsOf(readerOf(ctx.db), copy);
  return targets.flatMap((target) =>
    target.refs.map((ref) =>
      ref.ref === defaultBranch ? { spec: "tip", label: `${ref.name} (tip)`, commit: target.commit } : { spec: ref.name, label: ref.name, commit: target.commit },
    ),
  );
}
