// The `code` job: Opengrep over a clean copy of one commit, with the code rules in the image (GitLab's SAST rules; see
// rules.ts). What comes back is where each rule matched and a fingerprint of the matched lines (fingerprint.ts).
// Opengrep's JSON also carries the matched code (`extra.lines`), the values its metavariables bound (`extra.metavars`),
// a message that can quote them, and its own fingerprint (a hash that includes the file's path): none of that leaves
// the runner.

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type CodeFinding, type CodeJobRequest, type CodeResult, type FindingSeverity, type Rename } from "./contract.js";
import { runTool, tail, toolEnv } from "./exec.js";
import { assignFingerprints, CopyReader, linesHash, linesOf } from "./fingerprint.js";
import type { JobContext } from "./jobs.js";
import { removeNamed, REPO_IGNORE_FILES, type Git } from "./repo.js";
import type { RuleIndex } from "./rules.js";
import type { ToolVersions } from "./tools.js";

export interface CodeDeps {
  git: Git;
  /** argv prefix for opengrep. */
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

/** CWEs of hard-coded secrets. The image leaves those rules out (select-rules.mjs); this keeps any that slip through out too. */
const SECRET_CWES = new Set(["CWE-798", "CWE-259", "CWE-321"]);

/** Longest a rule may spend on one file, in seconds, before Opengrep gives up on that pair. */
const RULE_TIMEOUT_SECONDS = 30;

export async function runCodeJob(request: CodeJobRequest, ctx: JobContext, deps: CodeDeps): Promise<CodeResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { signal } = ctx;
  const rules = deps.rules.info("code");
  if (!rules) throw new Error("The scan runner's image has no code rules; rebuild it (see Dockerfile.scan-runner)");
  const version = await deps.versions.opengrep(signal);

  const repo = await deps.git.open(deps.reposDir, request.repo.path, signal);
  try {
    let renames: Rename[] | null = null;
    if (request.base) {
      renames = await deps.git.renames(repo, request.base, request.commit, ctx.jobDir, signal);
      ctx.log(renames === null ? `${request.base} is not in the repository; renames are not followed` : `${renames.length} file(s) renamed since ${request.base}`);
    }

    ctx.log(`Copying commit ${request.commit} of ${request.repo.path}`);
    const copy = await deps.git.copyCommit(repo, request.commit, ctx.jobDir, { signal, maxBytes: deps.maxCopyBytes });
    if (copy.skippedSymlinks > 0) ctx.log(`Left out ${copy.skippedSymlinks} symbolic link(s) that pointed outside the commit`);
    const ignored = await removeNamed(copy.dir, REPO_IGNORE_FILES);
    if (ignored.length > 0) ctx.log(`Ignored the repository's own ${ignored.join(", ")}: Opengrep's default skip list applies`);

    // Opengrep runs in an empty directory with an empty HOME, so it reads no settings from the commit or elsewhere.
    const work = join(ctx.jobDir, "opengrep");
    // Opengrep stops at once when XDG_CONFIG_HOME names a folder that is not there.
    for (const dir of ["tmp", "config", "cache"]) await mkdir(join(work, dir), { recursive: true });
    ctx.log(`Running opengrep ${version} with ${rules.count} rules (${rules.name} ${rules.version})`);
    const run = await runTool(
      deps.opengrep,
      [
        "scan",
        "--config",
        deps.rules.folder("code"),
        "--json",
        "--quiet",
        "--disable-version-check",
        "--timeout",
        String(RULE_TIMEOUT_SECONDS),
        copy.dir,
      ],
      {
        name: "opengrep",
        cwd: work,
        env: toolEnv(deps.baseEnv, { HOME: work, XDG_CONFIG_HOME: join(work, "config"), XDG_CACHE_HOME: join(work, "cache"), TMPDIR: join(work, "tmp") }),
        signal,
        maxOutputBytes: deps.maxOutputBytes,
        ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
      },
    );
    const report = parseReport(run.stdout);
    // 0: it ran (with or without findings). Anything else with no readable report is a failed run; stderr's first
    // line says why (Opengrep's messages about the scanned files go into the report, not stderr).
    if (report === null || (run.code !== 0 && run.code !== 1)) {
      throw new Error(`opengrep failed: ${firstLine(tail(run.stderr)) || `exit code ${run.code}`}`);
    }

    const { findings, errors, left } = await readFindings(report, copy.dir, deps.rules, new CopyReader(copy.dir, deps.maxOutputBytes));
    ctx.log(`opengrep found ${findings.length} finding(s)${left > 0 ? `; ${left} left out (rules about secrets, or not in the index)` : ""}`);
    return {
      jobId: request.jobId,
      type: "code",
      repo: { path: request.repo.path },
      commit: request.commit,
      tool: { name: "opengrep", version },
      rules,
      findings: findings.map(({ service: _service, ...finding }) => finding),
      errors,
      base: renames === null ? null : (request.base ?? null),
      renames,
      skippedSymlinks: copy.skippedSymlinks,
      startedAt,
      finishedAt: now().toISOString(),
    };
  } finally {
    for (const dir of ["src", "git", "git-renames", "opengrep"]) await rm(join(ctx.jobDir, dir), { recursive: true, force: true });
  }
}

const firstLine = (text: string): string => (text.split("\n").find((line) => line.trim() !== "") ?? "").slice(0, 300);

function parseReport(stdout: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout.toString("utf8"));
    return isRecord(value) && Array.isArray(value.results) ? value : null;
  } catch {
    return null;
  }
}

const asStrings = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** "CWE-95", from "CWE-95" or "CWE-95: Improper neutralization…". */
const cweIds = (value: unknown): string[] => [...new Set(asStrings(value).flatMap((text) => /\bCWE-\d+\b/.exec(text)?.[0] ?? []))];

/** The severity a rule gives (`metadata.security-severity`, then Opengrep's own level), on gitlib's scale. */
export function codeSeverity(metadata: Record<string, unknown>, level: unknown): FindingSeverity {
  const label = typeof metadata["security-severity"] === "string" ? metadata["security-severity"].toLowerCase() : "";
  if (label === "critical" || label === "high" || label === "medium" || label === "low") return label;
  if (label === "info" || label === "informational") return "info";
  if (level === "ERROR") return "high";
  if (level === "WARNING") return "medium";
  if (level === "INFO") return "low";
  return "info";
}

/** A path Opengrep printed, as a path in the repository: relative to the copy, no leading slash. */
export function repoPath(path: string, copyDir: string): string {
  const prefix = copyDir.endsWith("/") ? copyDir : `${copyDir}/`;
  return (path.startsWith(prefix) ? path.slice(prefix.length) : path).replace(/^\/+/, "");
}

const lineOf = (value: unknown): { line: number; col: number } | null =>
  isRecord(value) && typeof value.line === "number" && typeof value.col === "number" ? { line: value.line, col: value.col } : null;

/**
 * Opengrep's results as gitlib's findings: the rule's own id and stable ids from the index, its metadata, where it
 * matched, and the fingerprint read from the copy. Results of rules about secrets, of rules the index does not know or
 * of another kind, and with no location are left out (`left`). `errors` counts Opengrep's errors by type.
 */
export async function readFindings(
  report: Record<string, unknown>,
  copyDir: string,
  index: RuleIndex,
  reader: CopyReader,
  kind: "code" | "compose" = "code",
): Promise<{ findings: (CodeFinding & { service: string | null })[]; errors: Record<string, number>; left: number }> {
  const errors: Record<string, number> = {};
  for (const error of Array.isArray(report.errors) ? report.errors : []) {
    const type = isRecord(error) && typeof error.type === "string" ? error.type : "Error";
    errors[type] = (errors[type] ?? 0) + 1;
  }

  let left = 0;
  const kept: { finding: Omit<CodeFinding, "fingerprint"> & { service: string | null }; hash: string }[] = [];
  for (const result of report.results as unknown[]) {
    if (!isRecord(result) || typeof result.check_id !== "string" || typeof result.path !== "string" || !isRecord(result.extra)) {
      left++;
      continue;
    }
    const rule = index.ruleOf(result.check_id);
    const start = lineOf(result.start);
    const end = lineOf(result.end);
    const metadata = isRecord(result.extra.metadata) ? result.extra.metadata : {};
    const cwe = cweIds(metadata.cwe);
    if (!rule || rule.kind !== kind || !start || !end || cwe.some((id) => SECRET_CWES.has(id))) {
      left++;
      continue;
    }
    const file = repoPath(result.path, copyDir);
    const text = await reader.read(file);
    // A file the runner cannot read again (too large, say) hashes as empty: its findings then differ only by order.
    const hash = linesHash(text === null ? "" : linesOf(text, start.line, end.line));
    const service = isRecord(result.extra.metavars) && isRecord(result.extra.metavars.$SERVICE) ? result.extra.metavars.$SERVICE.abstract_content : null;
    kept.push({
      hash,
      finding: {
        rule: rule.id,
        ruleAliases: rule.aliases,
        title: typeof metadata.shortDescription === "string" && metadata.shortDescription.trim() !== "" ? metadata.shortDescription.trim() : rule.id,
        severity: codeSeverity(metadata, result.extra.severity),
        file,
        startLine: start.line,
        endLine: end.line,
        startColumn: start.col,
        endColumn: end.col,
        cwe,
        owasp: asStrings(metadata.owasp),
        references: [...new Set([...asStrings(metadata.references), ...asStrings(metadata["source-rule-url"])].filter((url) => /^https:\/\//.test(url)))],
        // Compose rules name the service they matched in: a name from the file, not code around a secret.
        service: kind === "compose" && typeof service === "string" && /^[A-Za-z0-9._-]{1,200}$/.test(service) ? service : null,
      },
    });
  }

  const fingerprints = assignFingerprints(
    kept.map(({ finding, hash }) => ({ file: finding.file, rule: finding.rule, startLine: finding.startLine, startColumn: finding.startColumn, hash })),
  );
  const findings = kept.map(({ finding }, i) => ({ ...finding, fingerprint: fingerprints[i]! }));
  findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.startLine - b.startLine || a.startColumn - b.startColumn || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0)));
  return { findings, errors, left };
}
