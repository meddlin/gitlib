// The `sbom` job: a CycloneDX SBOM of one commit, made by Syft from a clean copy of that commit.

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type CycloneDxDocument, type SbomJobRequest, type SbomResult } from "./contract.js";
import { runTool, tail, toolEnv } from "./exec.js";
import type { JobContext } from "./jobs.js";
import type { Git } from "./repo.js";
import type { ToolVersions } from "./tools.js";

export interface SbomDeps {
  git: Git;
  /** argv prefix for syft. */
  syft: string[];
  versions: ToolVersions;
  /** The repos folder, mounted read-only. */
  reposDir: string;
  maxOutputBytes: number;
  maxCopyBytes: number;
  baseEnv: NodeJS.ProcessEnv;
  killGraceMs?: number;
  now?: () => Date;
}

export async function runSbomJob(request: SbomJobRequest, ctx: JobContext, deps: SbomDeps): Promise<SbomResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { signal } = ctx;
  const version = await deps.versions.syft(signal);

  const repo = await deps.git.open(deps.reposDir, request.repo.path, signal);
  // Everything below lives under the job's directory; the copy is deleted here whatever happens, and the job queue
  // deletes the whole directory after that.
  try {
    ctx.log(`Copying commit ${request.commit} of ${request.repo.path}`);
    const copy = await deps.git.copyCommit(repo, request.commit, ctx.jobDir, { signal, maxBytes: deps.maxCopyBytes });
    if (copy.skippedSymlinks > 0) {
      ctx.log(`Left out ${copy.skippedSymlinks} symbolic link(s) that pointed outside the commit`);
    }

    // Syft runs in an empty directory with an empty HOME, so it reads no config file from the commit or elsewhere.
    const work = join(ctx.jobDir, "syft");
    await mkdir(join(work, "tmp"), { recursive: true });
    ctx.log(`Running syft ${version}`);
    const run = await runTool(
      deps.syft,
      [
        `dir:${copy.dir}`,
        "-o",
        "cyclonedx-json",
        "--quiet",
        `--source-name=${request.repo.path}`,
        `--source-version=${request.commit}`,
      ],
      {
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
      },
    );
    if (run.code !== 0) throw new Error(`syft failed: ${tail(run.stderr) || `exit code ${run.code}`}`);
    const sbom = parseCycloneDx(run.stdout);
    const components = Array.isArray(sbom.components) ? sbom.components.length : 0;
    ctx.log(`syft listed ${components} component(s)`);
    return {
      jobId: request.jobId,
      type: "sbom",
      repo: { path: request.repo.path },
      commit: request.commit,
      tool: { name: "syft", version },
      format: "cyclonedx-json",
      sbom,
      skippedSymlinks: copy.skippedSymlinks,
      startedAt,
      finishedAt: now().toISOString(),
    };
  } finally {
    for (const dir of ["src", "git", "syft"]) await rm(join(ctx.jobDir, dir), { recursive: true, force: true });
  }
}

function parseCycloneDx(stdout: Buffer): CycloneDxDocument {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout.toString("utf8"));
  } catch {
    throw new Error(`syft did not print JSON: ${stdout.toString("utf8", 0, 200)}`);
  }
  if (!isRecord(doc) || doc.bomFormat !== "CycloneDX") throw new Error("syft did not print a CycloneDX document");
  return doc as CycloneDxDocument;
}
