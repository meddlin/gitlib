// Reading and writing base-image facts (migration 9): which images a commit names, what a reference resolved to, and
// each image's SBOM.

import type { SQLInputValue } from "node:sqlite";
import { GitLibError } from "@gitlib/core";
import type { AppsecDatabase, FactWriter } from "../db/database.js";
import type { AsOfQuery } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import type { BaseImage, UnresolvedImage } from "../scan-runner/contract.js";
import { DOCKERFILE_IMAGES, IMAGE_RESOLUTIONS, IMAGE_SBOMS } from "./schema.js";

/** Which platform base images are resolved and scanned for, and the largest image pulled. */
export interface ImageSettings {
  /** e.g. "linux/amd64": the platform the images run on. A FROM with its own --platform uses that. */
  platform: string;
  /** Images larger than this (config and layers, compressed) get no SBOM. */
  maxBytes: number;
}

export const DEFAULT_IMAGE_PLATFORM = "linux/amd64";
export const DEFAULT_MAX_IMAGE_MB = 1024;

/** GITLIB_SCAN_IMAGE_PLATFORM and GITLIB_SCAN_MAX_IMAGE_MB, or the defaults (linux/amd64, 1 GiB). */
export function imageSettingsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): ImageSettings {
  const platform = env["GITLIB_SCAN_IMAGE_PLATFORM"]?.trim() || DEFAULT_IMAGE_PLATFORM;
  if (!/^[a-z0-9]+\/[a-z0-9_]+(\/[a-z0-9]+)?$/.test(platform)) {
    throw new GitLibError(`GITLIB_SCAN_IMAGE_PLATFORM must be a platform like linux/amd64 or linux/arm64 (got "${platform}").`);
  }
  const raw = env["GITLIB_SCAN_MAX_IMAGE_MB"]?.trim();
  const mb = raw ? Number(raw) : DEFAULT_MAX_IMAGE_MB;
  if (!Number.isInteger(mb) || mb < 1 || mb > 64 * 1024) throw new GitLibError(`GITLIB_SCAN_MAX_IMAGE_MB must be a whole number from 1 to 65536 (got "${raw}").`);
  return { platform, maxBytes: mb * 1024 * 1024 };
}

/** The reference a base image is resolved by: its pinned digest, else its tag. */
export const referenceOf = (image: Pick<BaseImage, "digest" | "tag">): string => image.digest ?? image.tag ?? "latest";
/** The platform a base image is resolved for: its FROM's --platform, else gitlib's. */
export const platformOf = (image: Pick<BaseImage, "platform">, settings: Pick<ImageSettings, "platform">): string => image.platform ?? settings.platform;
export const imageKey = (image: string, reference: string, platform: string): string => `${image}\u0000${reference}\u0000${platform}`;

/** How an image shows in an issue's manifest: the Dockerfile and the image without tag or digest. */
export const imageManifest = (file: string, image: string): string => `${file} FROM ${image}`;

/** Records, in a scan's recording, the base images the commit names. */
export function writeDockerfileImages(facts: FactWriter, copy: string, commit: string, images: readonly BaseImage[], unresolved: readonly UnresolvedImage[]): void {
  facts.insert(DOCKERFILE_IMAGES.table, { copy, commit_sha: commit, images: JSON.stringify(images), unresolved: JSON.stringify(unresolved) });
}

export interface CommitImages {
  images: BaseImage[];
  unresolved: UnresolvedImage[];
  recordedAt: string;
}

/** The base images of each commit given (its newest infrastructure scan, from any copy). By commit. */
export function imagesOfCommits(db: AppsecDatabase, commits: readonly string[], options: { asOf?: string } = {}): Map<string, CommitImages> {
  if (commits.length === 0) return new Map();
  const params: SQLInputValue[] = [JSON.stringify([...new Set(commits)])];
  let asOf = "";
  if (options.asOf !== undefined) {
    asOf = "AND recording.recorded_at <= ?";
    params.push(options.asOf);
  }
  return db.read((conn) => {
    const rows = conn
      .prepare(
        `WITH ranked AS (
           SELECT fact.*, recording.recorded_at AS recorded_at,
                  ROW_NUMBER() OVER (PARTITION BY fact.commit_sha ORDER BY recording.recorded_at DESC, fact.id DESC) AS newest
           FROM dockerfile_images fact JOIN recordings recording ON recording.id = fact.recording_id
           WHERE fact.commit_sha IN (SELECT value FROM json_each(?)) ${asOf}
         )
         SELECT commit_sha, images, unresolved, recorded_at FROM ranked WHERE newest = 1`,
      )
      .all(...params) as { commit_sha: string; images: string; unresolved: string; recorded_at: string }[];
    return new Map(
      rows.map((row) => [row.commit_sha, { images: JSON.parse(row.images) as BaseImage[], unresolved: JSON.parse(row.unresolved) as UnresolvedImage[], recordedAt: row.recorded_at }]),
    );
  });
}

export interface ImageResolution {
  image: string;
  reference: string;
  platform: string;
  outcome: "ok" | "too-large" | "failed";
  digest: string | null;
  indexDigest: string | null;
  sizeBytes: number | null;
  error: string | null;
  recordedAt: string;
}

interface ResolutionRow {
  image: string;
  reference: string;
  platform: string;
  outcome: ImageResolution["outcome"];
  digest: string | null;
  index_digest: string | null;
  size_bytes: number | null;
  error: string | null;
  recorded_at: string;
}

/** The newest resolution of each image, reference and platform (as gitlib knew them at `asOf`), by `imageKey`. */
export function imageResolutions(db: AppsecDatabase, asOf?: AsOfQuery["asOf"]): Map<string, ImageResolution> {
  return new Map(
    db.readAsOf<ResolutionRow>(IMAGE_RESOLUTIONS, asOf === undefined ? {} : { asOf }).map((row) => [
      imageKey(row.image, row.reference, row.platform),
      {
        image: row.image,
        reference: row.reference,
        platform: row.platform,
        outcome: row.outcome,
        digest: row.digest,
        indexDigest: row.index_digest,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        error: row.error,
        recordedAt: row.recorded_at,
      },
    ]),
  );
}

export function writeImageResolution(facts: FactWriter, resolution: Omit<ImageResolution, "recordedAt">): void {
  facts.insert(IMAGE_RESOLUTIONS.table, {
    image: resolution.image,
    reference: resolution.reference,
    platform: resolution.platform,
    outcome: resolution.outcome,
    digest: resolution.digest,
    index_digest: resolution.indexDigest,
    size_bytes: resolution.sizeBytes,
    error: resolution.error,
  });
}

export interface ImageSbom {
  digest: string;
  image: string;
  platform: string;
  sbom: string;
  sizeBytes: number;
  generator: { name: string; version: string };
  recordedAt: string;
}

/** The SBOM of each image digest gitlib has scanned (by `asOf`), by digest. */
export function imageSboms(db: AppsecDatabase, asOf?: AsOfQuery["asOf"]): Map<string, ImageSbom> {
  return new Map(
    db
      .readAsOf<{ digest: string; image: string; platform: string; sbom_sha256: string; size_bytes: number; generator: string; generator_version: string; recorded_at: string }>(
        IMAGE_SBOMS,
        asOf === undefined ? {} : { asOf },
      )
      .map((row) => [
        row.digest,
        {
          digest: row.digest,
          image: row.image,
          platform: row.platform,
          sbom: row.sbom_sha256,
          sizeBytes: Number(row.size_bytes),
          generator: { name: row.generator, version: row.generator_version },
          recordedAt: row.recorded_at,
        },
      ]),
  );
}

/** A base image at a followed commit, with what gitlib knows of it now. */
export interface ImageAtCommit extends BaseImage {
  reference: string;
  /** The platform it was resolved for; null when it has not been resolved yet. */
  resolvedFor: string | null;
  /** Its newest good resolution (ok or too-large), or null. */
  resolution: ImageResolution | null;
  /** The newest answer, when it failed after `resolution` (or there is none). */
  failure: ImageResolution | null;
  sbom: ImageSbom | null;
}

/**
 * What a base image resolves to now: for its FROM's own --platform, else for whichever platform gitlib resolved it for
 * last (the scan's setting). A failed answer after a good one leaves the good one standing (a registry that was down
 * for a moment does not make the image's issues vanish); it is in `latest`.
 */
export function currentResolution(resolutions: ReadonlyMap<string, ImageResolution>, image: Pick<BaseImage, "image" | "digest" | "tag" | "platform">): { current: ImageResolution | null; latest: ImageResolution | null } {
  const reference = referenceOf(image);
  const matching = [...resolutions.values()].filter((item) => item.image === image.image && item.reference === reference && (image.platform === null || item.platform === image.platform));
  const newest = (items: ImageResolution[]) => items.reduce<ImageResolution | null>((best, item) => (best === null || item.recordedAt > best.recordedAt ? item : best), null);
  return { current: newest(matching.filter((item) => item.outcome !== "failed")), latest: newest(matching) };
}

/**
 * Base images once each by Dockerfile, image, reference and platform: a multi-stage Dockerfile can name one image in
 * several `FROM`s. The first (in file order) stands for the rest.
 */
export function distinctImages<T extends Pick<BaseImage, "file" | "image" | "platform"> & { reference: string }>(images: readonly T[]): T[] {
  const seen = new Set<string>();
  return images.filter((image) => {
    const key = [image.file, image.image, image.reference, image.platform ?? ""].join("\u0000");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The base images of `commits`, each with its current resolution and SBOM (as gitlib knew them at `asOf`). By commit. */
export function imagesAtCommits(
  db: AppsecDatabase,
  commits: readonly string[],
  options: { asOf?: AsOfQuery["asOf"] } = {},
): Map<string, { images: ImageAtCommit[]; unresolved: UnresolvedImage[] }> {
  const asOf = options.asOf === undefined ? undefined : isoTime(options.asOf);
  const named = imagesOfCommits(db, commits, asOf === undefined ? {} : { asOf });
  if (named.size === 0) return new Map();
  const resolutions = imageResolutions(db, asOf);
  const sboms = imageSboms(db, asOf);
  return new Map(
    [...named].map(([commit, found]) => [
      commit,
      {
        unresolved: found.unresolved,
        images: found.images.map((image) => {
          const { current, latest } = currentResolution(resolutions, image);
          const sbom = current?.digest ? (sboms.get(current.digest) ?? null) : null;
          return { ...image, reference: referenceOf(image), resolvedFor: current?.platform ?? latest?.platform ?? image.platform, resolution: current, failure: latest?.outcome === "failed" && latest !== current ? latest : null, sbom };
        }),
      },
    ]),
  );
}
