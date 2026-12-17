// The `image` job (E10 step 2): an SBOM of a base image, pulled from its registry by Syft (`registry:` source, its own
// client: no Docker daemon, no socket). First the reference is resolved to the platform's manifest digest and the
// image's size (registry.ts), so an image gitlib already has, or one over the size limit, is never pulled.

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type CycloneDxDocument, type ImageJobRequest, type ImageResult } from "./contract.js";
import { formatBytes, runTool, tail, toolEnv } from "./exec.js";
import type { JobContext } from "./jobs.js";
import type { RegistryClient } from "./registry.js";
import type { ToolVersions } from "./tools.js";

export interface ImageDeps {
  registry: RegistryClient;
  /** argv prefix for syft. */
  syft: string[];
  versions: ToolVersions;
  maxOutputBytes: number;
  baseEnv: NodeJS.ProcessEnv;
  killGraceMs?: number;
  now?: () => Date;
}

export async function runImageJob(request: ImageJobRequest, ctx: JobContext, deps: ImageDeps): Promise<ImageResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { signal } = ctx;
  const ref = `${request.image}${request.reference.startsWith("sha256:") ? "@" : ":"}${request.reference}`;
  ctx.log(`Resolving ${ref} for ${request.platform}`);
  const resolved = await deps.registry.resolve(request.image, request.reference, request.platform, signal);
  const base = {
    jobId: request.jobId,
    type: "image" as const,
    image: request.image,
    reference: request.reference,
    platform: request.platform,
    digest: resolved.digest,
    indexDigest: resolved.indexDigest,
    sizeBytes: resolved.sizeBytes,
    startedAt,
  };
  ctx.log(`${ref} is ${resolved.digest} (${formatBytes(resolved.sizeBytes)})`);
  if (request.knownDigests.includes(resolved.digest)) {
    return { ...base, outcome: "known", tool: null, sbom: null, finishedAt: now().toISOString() };
  }
  if (resolved.sizeBytes > request.maxBytes) {
    ctx.log(`Larger than the limit of ${formatBytes(request.maxBytes)}: not pulled`);
    return { ...base, outcome: "too-large", tool: null, sbom: null, finishedAt: now().toISOString() };
  }

  const version = await deps.versions.syft(signal);
  // Syft unpacks the layers under TMPDIR: the job's directory on the scratch volume, deleted when the job ends.
  const work = join(ctx.jobDir, "image");
  try {
    for (const dir of ["tmp", "config", "cache"]) await mkdir(join(work, dir), { recursive: true });
    ctx.log(`Running syft ${version} on ${request.image}@${resolved.digest}`);
    const run = await runTool(deps.syft, [`registry:${request.image}@${resolved.digest}`, "-o", "cyclonedx-json", "--quiet"], {
      name: "syft",
      cwd: work,
      env: toolEnv(deps.baseEnv, {
        HOME: work,
        XDG_CONFIG_HOME: join(work, "config"),
        XDG_CACHE_HOME: join(work, "cache"),
        TMPDIR: join(work, "tmp"),
        SYFT_CHECK_FOR_APP_UPDATE: "false",
      }),
      signal,
      maxOutputBytes: deps.maxOutputBytes,
      ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
    });
    if (run.code !== 0) throw new Error(`syft failed: ${tail(run.stderr) || `exit code ${run.code}`}`);
    let sbom: unknown;
    try {
      sbom = JSON.parse(run.stdout.toString("utf8"));
    } catch {
      throw new Error("syft did not print JSON");
    }
    if (!isRecord(sbom) || sbom.bomFormat !== "CycloneDX") throw new Error("syft did not print a CycloneDX document");
    const components = Array.isArray(sbom.components) ? sbom.components.length : 0;
    ctx.log(`syft listed ${components} component(s)`);
    return { ...base, outcome: "sbom", tool: { name: "syft", version }, sbom: sbom as CycloneDxDocument, finishedAt: now().toISOString() };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
