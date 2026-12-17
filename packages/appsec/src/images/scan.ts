// The base-image step of a scan pass (E10 step 2). After the pass has scanned the watched copies, the base images their
// tips and tags name are resolved on their registries and SBOMed through the runner's `image` job, within limits:
//
// - each image reference (image, tag or digest, platform) is asked about at most once a day (IMAGE_RESOLVE_INTERVAL_MS);
//   a reference pinned by digest that resolved is never asked again;
// - each platform manifest digest gets one SBOM, ever: the runner is told which digests gitlib has;
// - an image larger than the limit (GITLIB_SCAN_MAX_IMAGE_MB, 1 GiB by default) is resolved but not pulled;
// - at most MAX_IMAGES_PER_PASS references per pass; the rest wait for the next pass;
// - one process at a time (a lease on "images", shared with the CLI).
//
// Each attempt is a `scan` recording with `scanner: "image"` (not tied to a copy); a new SBOM is matched at once, like a
// commit's. The SBOMs then show as dependency issues of every commit whose Dockerfiles name the image (issues/occurrences.ts).

import { randomBytes } from "node:crypto";
import { AppsecDisabledError, type Actor, type AppsecDatabase } from "../db/database.js";
import { matchSbom } from "../dependencies/matching.js";
import { normaliseSbom, writeSbom } from "../dependencies/sbom.js";
import { copyLineages, readerOf, watchedCopies } from "../identities/read.js";
import { ScanJobFailedError, ScanRunnerRejectedError, type ScanRunner } from "../scan-runner/client.js";
import type { ImageResult } from "../scan-runner/contract.js";
import { runScanJob } from "../scan-runner/run.js";
import { refTargets } from "../scanning/scan.js";
import { IMAGE_SBOMS } from "./schema.js";
import {
  imageKey,
  imageResolutions,
  imageSboms,
  imagesAtCommits,
  imagesOfCommits,
  platformOf,
  referenceOf,
  writeImageResolution,
  type ImageSettings,
} from "./store.js";

/** A tag is asked about again once its last answer is this old. */
export const IMAGE_RESOLVE_INTERVAL_MS = 24 * 60 * 60_000;
/** At most this many image references are asked about in one pass. */
export const MAX_IMAGES_PER_PASS = 10;
/** The lease that keeps two processes from pulling images at once. */
export const IMAGES_LEASE = "images";
const LEASE_TTL_MS = 30 * 60_000;

export const imageJobId = (image: string): string =>
  `image-${image.replace(/[^a-z0-9]+/g, "-").slice(-40)}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

/** An image reference due to be asked about. */
export interface DueImage {
  image: string;
  reference: string;
  platform: string;
  /** Some followed commit that names it is a default-branch tip. */
  atTip: boolean;
}

/** The image references the watched copies' tips and tags name now, due by the rules above; tips first. */
export function dueImages(db: AppsecDatabase, settings: Pick<ImageSettings, "platform">, now: Date = db.now()): { due: DueImage[]; total: number } {
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const wanted = new Map<string, DueImage>();
  for (const copy of [...watchedCopies(read).keys()].filter((key) => lineages.has(key))) {
    const lineage = lineages.get(copy)!;
    const targets = refTargets(read, copy);
    const named = imagesOfCommits(db, targets.map((target) => target.commit));
    for (const target of targets) {
      const tip = target.refs.includes(lineage.default_branch);
      for (const image of named.get(target.commit)?.images ?? []) {
        const entry: DueImage = { image: image.image, reference: referenceOf(image), platform: platformOf(image, settings), atTip: tip };
        const key = imageKey(entry.image, entry.reference, entry.platform);
        const known = wanted.get(key);
        wanted.set(key, known ? { ...known, atTip: known.atTip || tip } : entry);
      }
    }
  }
  const resolutions = imageResolutions(db);
  const cutoff = now.getTime() - IMAGE_RESOLVE_INTERVAL_MS;
  const due = [...wanted.entries()]
    .filter(([key, entry]) => {
      const last = resolutions.get(key);
      if (!last) return true;
      // A digest that resolved never changes; anything else is asked again once a day.
      if (last.outcome !== "failed" && entry.reference.startsWith("sha256:")) return false;
      return Date.parse(last.recordedAt) <= cutoff;
    })
    .map(([, entry]) => entry)
    .sort((a, b) => Number(b.atTip) - Number(a.atTip) || (a.image < b.image ? -1 : a.image > b.image ? 1 : a.reference < b.reference ? -1 : 1));
  return { due, total: wanted.size };
}

export interface ImageScanSummary {
  /** References asked about. */
  resolved: { image: string; reference: string; platform: string; digest: string | null; outcome: "sbom" | "known" | "too-large" | "failed"; error: string | null }[];
  /** New SBOMs made, and how their matching went. */
  sboms: { image: string; digest: string; sbom: string; matched: boolean }[];
  /** References left for a later pass (over the per-pass limit). */
  remaining: number;
  /** Why the step stopped early (the runner could not be reached, or another process holds the lease), or null. */
  stopped: string | null;
}

export interface ImageScanContext {
  db: AppsecDatabase;
  runner: ScanRunner;
  settings: ImageSettings;
  actor: Actor;
  matchActor: Actor;
  /** Kept in each recording's detail. */
  detail: Record<string, unknown>;
  signal?: AbortSignal;
  onEvent?: (event: ImageScanSummary["resolved"][number]) => void;
  max?: number;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Resolves and SBOMs the base images that are due (see the top of this file), then matches the new SBOMs. */
export async function scanBaseImages(ctx: ImageScanContext): Promise<ImageScanSummary> {
  const { db } = ctx;
  const { due } = dueImages(db, ctx.settings);
  const summary: ImageScanSummary = { resolved: [], sboms: [], remaining: 0, stopped: null };
  if (due.length === 0) return summary;
  const max = ctx.max ?? MAX_IMAGES_PER_PASS;
  summary.remaining = Math.max(0, due.length - max);

  const holder = `${ctx.actor}:${process.pid}:${randomBytes(4).toString("hex")}`;
  const lease = db.acquireLease(IMAGES_LEASE, holder, LEASE_TTL_MS);
  if (!lease.acquired) return { ...summary, remaining: due.length, stopped: `${lease.heldBy.holder.split(":").slice(0, 2).join(":")} is scanning base images` };
  try {
    for (const item of due.slice(0, max)) {
      ctx.signal?.throwIfAborted();
      db.renewLease(IMAGES_LEASE, holder, LEASE_TTL_MS);
      const stop = await scanOne(ctx, item, summary);
      if (stop) {
        summary.stopped = stop;
        summary.remaining += due.slice(0, max).length - summary.resolved.length;
        break;
      }
    }
  } finally {
    try {
      db.releaseLease(IMAGES_LEASE, holder);
    } catch {
      // Appsec switched off: the lease lapses on its own.
    }
  }

  for (const made of summary.sboms) {
    try {
      await matchSbom(db, ctx.runner, made.sbom, { actor: ctx.matchActor, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      made.matched = true;
    } catch (error) {
      if (error instanceof AppsecDisabledError) throw error;
      // Matched again by the daily re-match (image SBOMs at current refs are in it).
    }
  }
  return summary;
}

/** One reference: a `scan` recording around the runner's image job. Returns why the step must stop, or null. */
async function scanOne(ctx: ImageScanContext, item: DueImage, summary: ImageScanSummary): Promise<string | null> {
  const { db, runner } = ctx;
  const jobId = imageJobId(item.image);
  const detail = { ...ctx.detail, scanner: "image", image: item.image, reference: item.reference, platform: item.platform, jobId };
  const start = db.start({ kind: "scan", actor: ctx.actor, source: "registry", detail });
  const known = [...imageSboms(db).values()].filter((sbom) => sbom.image === item.image).map((sbom) => sbom.digest).slice(-1000);

  let result: ImageResult;
  try {
    result = await runScanJob(
      runner,
      { jobId, type: "image", image: item.image, reference: item.reference, platform: item.platform, maxBytes: ctx.settings.maxBytes, knownDigests: known },
      ctx.signal ? { signal: ctx.signal } : {},
    );
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    const text = message(error);
    const forJob = error instanceof ScanJobFailedError || error instanceof ScanRunnerRejectedError;
    db.finish(start, "failed", {
      detail: { ...detail, error: text, failure: forJob ? "job" : "runner" },
      // What the registry said (not found, needs a login) is remembered, so the reference waits a day.
      ...(forJob
        ? {
            write: (facts) =>
              writeImageResolution(facts, {
                image: item.image,
                reference: item.reference,
                platform: item.platform,
                outcome: "failed",
                digest: null,
                indexDigest: null,
                sizeBytes: null,
                // The runner's own reason (not found, needs a login), without the job id around it.
                error: ((error instanceof ScanJobFailedError ? error.reason : null) ?? text).slice(0, 500),
              }),
          }
        : {}),
    });
    const entry = { image: item.image, reference: item.reference, platform: item.platform, digest: null, outcome: "failed" as const, error: text };
    summary.resolved.push(entry);
    ctx.onEvent?.(entry);
    if (ctx.signal?.aborted) throw error;
    if (error instanceof ScanRunnerRejectedError && error.unknownType) return "The scan runner cannot scan base images: rebuild it.";
    return forJob ? null : `The scan runner could not be reached: ${text}`;
  }

  const sbom = result.outcome === "sbom" && result.sbom ? normaliseSbom(result.sbom) : null;
  db.finish(start, "ok", {
    source: result.tool ? `${result.tool.name} ${result.tool.version}` : "registry",
    detail: { ...detail, digest: result.digest, outcome: result.outcome, sizeBytes: result.sizeBytes, ...(sbom ? { sbom: sbom.sha256, components: sbom.components.length } : {}) },
    write: (facts) => {
      writeImageResolution(facts, {
        image: item.image,
        reference: item.reference,
        platform: item.platform,
        outcome: result.outcome === "too-large" ? "too-large" : "ok",
        digest: result.digest,
        indexDigest: result.indexDigest,
        sizeBytes: result.sizeBytes,
        error: null,
      });
      if (sbom && result.tool) {
        writeSbom(facts, sbom, result.tool);
        facts.insert(IMAGE_SBOMS.table, {
          digest: result.digest,
          image: item.image,
          platform: item.platform,
          sbom_sha256: sbom.sha256,
          size_bytes: result.sizeBytes,
          generator: result.tool.name,
          generator_version: result.tool.version,
          job_id: jobId,
          started_at: result.startedAt,
          finished_at: result.finishedAt,
        });
      }
    },
  });
  const entry = { image: item.image, reference: item.reference, platform: item.platform, digest: result.digest, outcome: result.outcome, error: null };
  summary.resolved.push(entry);
  ctx.onEvent?.(entry);
  if (sbom) summary.sboms.push({ image: item.image, digest: result.digest, sbom: sbom.sha256, matched: false });
  return null;
}

/** The base-image SBOMs at watched copies' tips and tags now: the daily re-match takes them with commits' SBOMs. */
export function imageSbomsAtCurrentRefs(db: AppsecDatabase): string[] {
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const commits = [...watchedCopies(read).keys()].filter((copy) => lineages.has(copy)).flatMap((copy) => refTargets(read, copy).map((target) => target.commit));
  const out = new Set<string>();
  for (const found of imagesAtCommits(db, commits).values()) for (const image of found.images) if (image.sbom) out.add(image.sbom.sbom);
  return [...out].sort();
}
