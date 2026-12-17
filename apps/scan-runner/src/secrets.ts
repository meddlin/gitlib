// The `secrets` job: Gitleaks over the history of a repository, between commits the web side names. Gitleaks runs
// without --redact, because a redacted secret leaves nothing to hash. Each secret is hashed here, with the
// secret-hashing key mounted read-only from the app home, and the result carries the hash and where the secret is,
// never the secret, the text Gitleaks matched, the line, or the commit's author or message. Nothing Gitleaks prints
// reaches the job's log or error message except our own words and its error lines.
//
// What the scan reads (see repo.ts): the history through a scratch bare repository of the runner's own, so the
// repository's config (diff drivers, textconv, hooks) never runs. Gitleaks runs in an empty directory with an empty
// HOME, so it reads no .gitleaks.toml or .gitleaksignore from the repository or anywhere else, and with
// --ignore-gitleaks-allow, so a `gitleaks:allow` comment committed with a secret cannot hide it: like the clean copy
// of a commit, what the repository contains cannot change what the scanner sees. Triage happens in gitlib.

import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  isCommitId,
  isRecord,
  WITHHELD_PATH,
  type SecretFinding,
  type SecretKeyStatus,
  type SecretsJobRequest,
  type SecretsResult,
} from "./contract.js";
import { runTool, toolEnv } from "./exec.js";
import type { JobContext } from "./jobs.js";
import type { Git } from "./repo.js";
import { parseSecretKey, secretHash, secretKeyId } from "./secret-hash.js";
import type { ToolVersions } from "./tools.js";

/** Where the runner reads the secret-hashing key: the appsec-key volume, mounted read-only. */
export const DEFAULT_SECRET_KEY_PATH = "/appsec-key/secret-hash.key";

/** Gitleaks' exit code when it found something; 0 means it found nothing, anything else that it failed. */
const LEAKS_EXIT_CODE = 99;

/** Secrets this short are not looked for in paths: they would match by chance. */
const MIN_SECRET_IN_PATH = 6;

export interface SecretsDeps {
  git: Git;
  /** argv prefix for gitleaks. */
  gitleaks: string[];
  versions: ToolVersions;
  /** The repos folder, mounted read-only. */
  reposDir: string;
  /** The secret-hashing key file. */
  keyPath: string;
  maxOutputBytes: number;
  baseEnv: NodeJS.ProcessEnv;
  killGraceMs?: number;
  now?: () => Date;
}

/** The key the runner can read now, or why it cannot. */
export async function readSecretKey(path: string): Promise<{ key: Buffer; id: string } | { error: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        error: `The secret-hashing key is not at ${path}. gitlib writes it the first time it scans for secrets; the scan runner reads it from the appsec-key volume (docs/runbook.md, "Secret scanning").`,
      };
    }
    if (code === "EACCES") {
      return {
        error: `The scan runner may not read the secret-hashing key at ${path}: its folder must be the appsec-key volume, which the runner's group (10001) can read (docs/runbook.md, "Secret scanning").`,
      };
    }
    return { error: `The scan runner could not read the secret-hashing key at ${path} (${code ?? "unknown error"}).` };
  }
  const key = parseSecretKey(text);
  if (!key) return { error: `The secret-hashing key at ${path} is not 64 hex characters; restore it from a backup.` };
  return { key, id: secretKeyId(key) };
}

/** For /health: the id of the key the runner reads now, or why it reads none. */
export async function secretKeyStatus(path: string): Promise<SecretKeyStatus> {
  const read = await readSecretKey(path);
  return "error" in read ? { id: null, error: read.error } : { id: read.id, error: null };
}

export async function runSecretsJob(request: SecretsJobRequest, ctx: JobContext, deps: SecretsDeps): Promise<SecretsResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { signal } = ctx;

  const read = await readSecretKey(deps.keyPath);
  if ("error" in read) throw new Error(read.error);
  if (read.id !== request.keyId) {
    throw new Error(
      `The scan runner's secret-hashing key (id ${read.id}) is not gitlib's (id ${request.keyId}): the runner must mount the appsec-key volume that gitlib writes (docs/runbook.md, "Secret scanning").`,
    );
  }
  const version = await deps.versions.gitleaks(signal);
  const repo = await deps.git.open(deps.reposDir, request.repo.path, signal);

  try {
    const history = await deps.git.prepareHistory(repo, ctx.jobDir, { include: request.include, exclude: request.exclude, signal });
    if (history.missingExclude.length > 0) {
      ctx.log(`${history.missingExclude.length} commit(s) scanned before are not in the repository any more; the scan covers their history too`);
    }
    ctx.log(`Scanning ${history.commits} commit(s) of ${request.repo.path} with gitleaks ${version}`);

    const work = join(ctx.jobDir, "gitleaks");
    await mkdir(join(work, "tmp"), { recursive: true });
    const logOpts = ["--full-history", "--diff-filter=tuxdb", ...history.include, ...history.exclude.map((commit) => `^${commit}`)].join(" ");
    const run = await runTool(
      deps.gitleaks,
      [
        "git",
        history.gitDir,
        "--log-opts",
        logOpts,
        "--report-format",
        "json",
        // The report goes to stdout, so it is only ever in memory: never on the scratch volume.
        "--report-path",
        "-",
        "--no-banner",
        "--no-color",
        "--log-level",
        "warn",
        "--exit-code",
        String(LEAKS_EXIT_CODE),
        "--ignore-gitleaks-allow",
      ],
      {
        name: "gitleaks",
        cwd: work,
        env: {
          ...toolEnv(deps.baseEnv),
          ...history.env,
          HOME: work,
          XDG_CONFIG_HOME: join(work, "config"),
          XDG_CACHE_HOME: join(work, "cache"),
          TMPDIR: join(work, "tmp"),
        },
        signal,
        maxOutputBytes: deps.maxOutputBytes,
        ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
      },
    );
    // Gitleaks logs a git failure (a bad revision, a missing object) and still exits 0 with an empty report: an error
    // line means the scan did not cover the history, whatever the exit code says.
    const errors = errorLines(run.stderr);
    if ((run.code !== 0 && run.code !== LEAKS_EXIT_CODE) || errors.length > 0) {
      throw new Error(`gitleaks failed${run.code !== 0 && run.code !== LEAKS_EXIT_CODE ? ` (exit code ${run.code})` : ""}${errors.length > 0 ? `: ${errors.join("; ")}` : ""}`);
    }

    const findings = hashFindings(run.stdout, read.key);
    ctx.log(`gitleaks found ${findings.length} secret(s) to report`);
    return {
      jobId: request.jobId,
      type: "secrets",
      repo: { path: request.repo.path },
      include: history.include,
      exclude: history.exclude,
      missingExclude: history.missingExclude,
      tool: { name: "gitleaks", version },
      keyId: read.id,
      commits: history.commits,
      findings,
      startedAt,
      finishedAt: now().toISOString(),
    };
  } finally {
    for (const dir of ["git", "gitleaks"]) await rm(join(ctx.jobDir, dir), { recursive: true, force: true });
  }
}

/**
 * Gitleaks' error lines (zerolog's console format: `9:08PM ERR [git] fatal: bad object …`), without the time, at most
 * three and 300 characters each. They name git's failure or Gitleaks' own; Gitleaks logs findings only with --verbose,
 * which the runner never passes.
 */
export function errorLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .map((line) => /^\s*(?:\d{1,2}:\d{2}(?:AM|PM)\s+)?(?:ERR|FTL)\s+(.*)$/.exec(line)?.[1]?.trim())
    .filter((line): line is string => Boolean(line))
    .slice(0, 3)
    .map((line) => line.slice(0, 300));
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const whole = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);

/**
 * Gitleaks' JSON report as findings without their secrets. Each finding's `Secret` is hashed with `key`; it and
 * everything else that can hold the secret or the code around it is dropped here. A file path that contains a secret
 * found in this scan is withheld.
 */
export function hashFindings(stdout: Buffer, key: Buffer): SecretFinding[] {
  let report: unknown;
  try {
    report = JSON.parse(stdout.toString("utf8") || "[]");
  } catch {
    // Not the report's content: it may hold secrets.
    throw new Error("gitleaks did not print a JSON report");
  }
  if (!Array.isArray(report)) throw new Error("gitleaks printed a report that is not a list of findings");

  const secrets = new Set<string>();
  const findings: (SecretFinding & { path: string; symlink: string })[] = [];
  for (const entry of report) {
    if (!isRecord(entry)) continue;
    const secret = text(entry.Secret);
    const commit = text(entry.Commit);
    const rule = text(entry.RuleID);
    // A finding with no secret has nothing to key an issue by; one outside a commit cannot come from a history scan.
    if (secret === "" || !isCommitId(commit) || rule === "") continue;
    secrets.add(secret);
    findings.push({
      rule,
      description: text(entry.Description),
      secretHash: secretHash(key, secret),
      commit,
      file: "",
      path: text(entry.File),
      symlink: text(entry.SymlinkFile),
      startLine: whole(entry.StartLine),
      endLine: whole(entry.EndLine),
      startColumn: whole(entry.StartColumn),
      endColumn: whole(entry.EndColumn),
      entropy: typeof entry.Entropy === "number" && Number.isFinite(entry.Entropy) ? entry.Entropy : 0,
      commitDate: text(entry.Date) || null,
      tags: Array.isArray(entry.Tags) ? entry.Tags.filter((tag): tag is string => typeof tag === "string") : [],
      fingerprint: "",
    });
  }

  const long = [...secrets].filter((secret) => secret.length >= MIN_SECRET_IN_PATH);
  const holdsSecret = (value: string) => long.some((secret) => value.includes(secret));
  const out = findings.map(({ path, symlink, ...finding }): SecretFinding => {
    // A finding inside a symbolic link is reported at the link's own path.
    const reported = symlink !== "" ? symlink : path;
    const file = holdsSecret(reported) ? WITHHELD_PATH : reported;
    return { ...finding, file, fingerprint: `${finding.commit}:${file}:${finding.rule}:${finding.startLine}` };
  });

  // The last check before anything leaves the runner: no secret found in this scan is in any text sent back. (Hashes,
  // commit ids and numbers are made here, not copied from what Gitleaks read; a secret that happens to be a commit id
  // must not stop the scan.)
  const sent = out.flatMap((finding) => [finding.file, finding.description, finding.rule, finding.commitDate ?? "", ...finding.tags]);
  if (sent.some(holdsSecret)) throw new Error("Refused to send back a result that would contain a secret");
  return out;
}
