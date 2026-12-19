// The `infrastructure` job (E10 step 1): Trivy's configuration checks over a clean copy of one commit (Dockerfiles,
// Kubernetes, Terraform, Helm, CloudFormation, ARM, Ansible), gitlib's own Compose rules with Opengrep (Trivy has no
// Compose checks), and the base images the commit's Dockerfiles name. As with code, only where each check failed and a
// fingerprint of the flagged lines leave the runner: not Trivy's message (which quotes names and values from the file)
// or the lines it shows.
//
// Trivy runs offline: `--skip-check-update` uses the checks compiled into its binary (so they change with its version
// only), `--skip-version-check` and `--disable-telemetry` stop it calling home.

import { mkdir, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  isRecord,
  type BaseImage,
  type FindingSeverity,
  type InfrastructureFinding,
  type InfrastructureJobRequest,
  type InfrastructureResult,
  type Rename,
  type ToolInfo,
  type UnresolvedImage,
} from "./contract.js";
import { readFindings } from "./code.js";
import { DOCKERFILE, parseDockerfile } from "./dockerfile.js";
import { runTool, tail, toolEnv } from "./exec.js";
import { assignFingerprints, CopyReader, linesHash, linesOf } from "./fingerprint.js";
import type { JobContext } from "./jobs.js";
import { removeNamed, REPO_IGNORE_FILES, type Git } from "./repo.js";
import type { RuleIndex } from "./rules.js";
import type { ToolVersions } from "./tools.js";

export interface InfrastructureDeps {
  git: Git;
  trivy: string[];
  opengrep: string[];
  versions: ToolVersions;
  rules: RuleIndex;
  reposDir: string;
  maxOutputBytes: number;
  maxCopyBytes: number;
  baseEnv: NodeJS.ProcessEnv;
  killGraceMs?: number;
  now?: () => Date;
}

/**
 * Checks about secrets in configuration (Trivy's "Secrets passed via build-args or envs", "sensitive data in user
 * data", …) are left out: secret scanning finds the secrets themselves, and a fingerprint of the flagged lines would be
 * a hash of the secret.
 */
const SECRET_CHECK = /secret|sensitive|credential|password|private key|token/i;

const TRIVY_SEVERITY: Record<string, FindingSeverity> = { CRITICAL: "critical", HIGH: "high", MEDIUM: "medium", LOW: "low" };

export async function runInfrastructureJob(request: InfrastructureJobRequest, ctx: JobContext, deps: InfrastructureDeps): Promise<InfrastructureResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { signal } = ctx;
  const trivyVersion = await deps.versions.trivy(signal);
  const composeRules = deps.rules.info("compose");

  const repo = await deps.git.open(deps.reposDir, request.repo.path, signal);
  try {
    let renames: Rename[] | null = null;
    if (request.base) {
      renames = await deps.git.renames(repo, request.base, request.commit, ctx.jobDir, signal);
      ctx.log(renames === null ? `${request.base} is not in the repository; renames are not followed` : `${renames.length} file(s) renamed since ${request.base}`);
    }
    ctx.log(`Copying commit ${request.commit} of ${request.repo.path}`);
    const copy = await deps.git.copyCommit(repo, request.commit, ctx.jobDir, { signal, maxBytes: deps.maxCopyBytes });
    const ignored = await removeNamed(copy.dir, REPO_IGNORE_FILES);
    if (ignored.length > 0) ctx.log(`Ignored the repository's own ${ignored.join(", ")}: Opengrep's default skip list applies`);
    const reader = new CopyReader(copy.dir, deps.maxOutputBytes);
    const tools: ToolInfo[] = [{ name: "trivy", version: trivyVersion }];
    const errors: Record<string, number> = {};

    const work = join(ctx.jobDir, "infra");
    for (const dir of ["tmp", "config", "cache", "trivy-cache"]) await mkdir(join(work, dir), { recursive: true });
    const env = toolEnv(deps.baseEnv, { HOME: work, XDG_CONFIG_HOME: join(work, "config"), XDG_CACHE_HOME: join(work, "cache"), TMPDIR: join(work, "tmp") });
    const runOptions = { cwd: work, env, signal, maxOutputBytes: deps.maxOutputBytes, ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}) };

    ctx.log(`Running trivy ${trivyVersion} (built-in checks)`);
    const trivyOut = join(work, "trivy.json");
    const trivy = await runTool(
      deps.trivy,
      [
        "config",
        "--format",
        "json",
        "--output",
        trivyOut,
        "--cache-dir",
        join(work, "trivy-cache"),
        "--skip-check-update",
        "--skip-version-check",
        "--disable-telemetry",
        "--quiet",
        copy.dir,
      ],
      { name: "trivy", ...runOptions },
    );
    if (trivy.code !== 0) throw new Error(`trivy failed: ${firstLine(tail(trivy.stderr)) || `exit code ${trivy.code}`}`);
    const trivyReport = await reader.readAbsolute(trivyOut);
    const findings = await trivyFindings(trivyReport, reader);

    if (composeRules) {
      const opengrepVersion = await deps.versions.opengrep(signal);
      tools.push({ name: "opengrep", version: opengrepVersion });
      ctx.log(`Running opengrep ${opengrepVersion} with ${composeRules.count} Compose rules`);
      const run = await runTool(
        deps.opengrep,
        ["scan", "--config", deps.rules.folder("compose"), "--json", "--quiet", "--disable-version-check", "--timeout", "30", copy.dir],
        { name: "opengrep", ...runOptions },
      );
      let report: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(run.stdout.toString("utf8"));
        report = isRecord(parsed) && Array.isArray(parsed.results) ? parsed : null;
      } catch {
        report = null;
      }
      if (report === null || (run.code !== 0 && run.code !== 1)) throw new Error(`opengrep failed: ${firstLine(tail(run.stderr)) || `exit code ${run.code}`}`);
      const compose = await readFindings(report, copy.dir, deps.rules, reader, "compose");
      for (const [type, count] of Object.entries(compose.errors)) errors[type] = (errors[type] ?? 0) + count;
      for (const finding of compose.findings) {
        findings.push({
          scanner: "opengrep",
          rule: finding.rule,
          ruleAliases: finding.ruleAliases,
          title: finding.title,
          description: null,
          severity: finding.severity,
          type: "compose",
          file: finding.file,
          resource: finding.service,
          startLine: finding.startLine,
          endLine: finding.endLine,
          fingerprint: finding.fingerprint,
          references: finding.references,
        });
      }
    }

    const { baseImages, unresolvedImages } = await dockerfileImages(copy.dir, reader);
    ctx.log(`${findings.length} finding(s); ${baseImages.length} base image(s) named in Dockerfiles`);
    findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.startLine ?? 0) - (b.startLine ?? 0) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0)));
    return {
      jobId: request.jobId,
      type: "infrastructure",
      repo: { path: request.repo.path },
      commit: request.commit,
      tools,
      rules: composeRules,
      findings,
      baseImages,
      unresolvedImages,
      errors,
      base: renames === null ? null : (request.base ?? null),
      renames,
      skippedSymlinks: copy.skippedSymlinks,
      startedAt,
      finishedAt: now().toISOString(),
    };
  } finally {
    for (const dir of ["src", "git", "git-renames", "infra"]) await rm(join(ctx.jobDir, dir), { recursive: true, force: true });
  }
}

const firstLine = (text: string): string => (text.split("\n").find((line) => line.trim() !== "") ?? "").slice(0, 300);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const positive = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);

/** Trivy's failed checks as findings, with fingerprints read from the copy. */
export async function trivyFindings(reportText: string | null, reader: CopyReader): Promise<InfrastructureFinding[]> {
  if (reportText === null) throw new Error("trivy wrote no report");
  let report: unknown;
  try {
    report = JSON.parse(reportText);
  } catch {
    throw new Error("trivy's report is not JSON");
  }
  if (!isRecord(report)) throw new Error("trivy's report is not an object");
  const kept: { finding: Omit<InfrastructureFinding, "fingerprint">; hash: string | null }[] = [];
  for (const result of Array.isArray(report.Results) ? report.Results : []) {
    if (!isRecord(result) || typeof result.Target !== "string" || !Array.isArray(result.Misconfigurations)) continue;
    const file = result.Target.replace(/^\/+/, "");
    const type = typeof result.Type === "string" ? result.Type : "config";
    for (const item of result.Misconfigurations) {
      if (!isRecord(item) || item.Status !== "FAIL" || typeof item.ID !== "string") continue;
      const title = typeof item.Title === "string" && item.Title.trim() !== "" ? item.Title.trim() : item.ID;
      if (SECRET_CHECK.test(title) || SECRET_CHECK.test(String(item.Namespace ?? ""))) continue;
      const cause = isRecord(item.CauseMetadata) ? item.CauseMetadata : {};
      const startLine = positive(cause.StartLine);
      const endLine = positive(cause.EndLine) ?? startLine;
      const text = startLine === null ? null : await reader.read(file);
      const aliases = [typeof item.Namespace === "string" ? item.Namespace : null, typeof item.AVDID === "string" && item.AVDID !== item.ID ? item.AVDID : null].filter(
        (alias): alias is string => alias !== null,
      );
      const references = [...new Set([...strings(item.References), ...(typeof item.PrimaryURL === "string" ? [item.PrimaryURL] : [])])].filter((url) => url.startsWith("https://"));
      kept.push({
        hash: startLine === null ? null : linesHash(text === null ? "" : linesOf(text, startLine, endLine ?? startLine)),
        finding: {
          scanner: "trivy",
          rule: item.ID,
          ruleAliases: aliases,
          title,
          description: typeof item.Description === "string" ? item.Description.slice(0, 1000) : null,
          severity: TRIVY_SEVERITY[String(item.Severity)] ?? "info",
          type,
          file,
          resource: typeof cause.Resource === "string" && cause.Resource !== "" ? cause.Resource : null,
          startLine,
          endLine,
          references,
        },
      });
    }
  }
  const withLines = kept.filter((item) => item.hash !== null);
  const fingerprints = assignFingerprints(
    withLines.map(({ finding, hash }) => ({ file: finding.file, rule: finding.rule, startLine: finding.startLine ?? 0, startColumn: 0, hash: hash! })),
  );
  const byItem = new Map(withLines.map((item, index) => [item, fingerprints[index]!]));
  return kept.map((item) => ({ ...item.finding, fingerprint: byItem.get(item) ?? null }));
}

/** The base images every Dockerfile in the copy names. */
async function dockerfileImages(dir: string, reader: CopyReader): Promise<{ baseImages: BaseImage[]; unresolvedImages: UnresolvedImage[] }> {
  const files: string[] = [];
  const walk = async (path: string) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git" && entry.name !== "node_modules") await walk(full);
      } else if (entry.isFile() && DOCKERFILE.test(relative(dir, full))) files.push(relative(dir, full));
    }
  };
  await walk(dir);
  const baseImages: BaseImage[] = [];
  const unresolvedImages: UnresolvedImage[] = [];
  for (const file of files.sort()) {
    const text = await reader.read(file);
    if (text === null) continue;
    const parsed = parseDockerfile(text, file);
    baseImages.push(...parsed.images);
    unresolvedImages.push(...parsed.unresolved);
  }
  return { baseImages, unresolvedImages };
}
