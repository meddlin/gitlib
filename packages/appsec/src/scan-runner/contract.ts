// The HTTP contract between gitlib's web server and the scan runner. Both sides import this one file: the runner
// (apps/scan-runner) through `@gitlib/appsec/scan-runner-contract`, and the web side's client (`client.ts` here). It
// imports nothing, so the runner's bundle takes in this file and none of the rest of @gitlib/appsec. All times are
// ISO 8601 strings.
//
// A job is one scanner run. Each job type has its own request and result shape. Later types (infrastructure)
// are added as new members of JOB_TYPES, JobRequest and JobResult; the existing shapes stay as they are, so a web side
// built against this file keeps working. A runner built before a type existed answers its requests with 400.

export const JOB_TYPES = ["sbom", "match", "secrets", "code"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** The longest a job may run, whatever it asks for. */
export const MAX_TIMEOUT_SECONDS = 3600;

interface JobRequestBase {
  /** Chosen by the caller; 1-128 of [A-Za-z0-9_-]. */
  jobId: string;
  /** Overrides the runner's default time limit (1 to MAX_TIMEOUT_SECONDS). */
  timeoutSeconds?: number;
}

/** Make a CycloneDX SBOM of one commit of a repository in the repos folder. */
export interface SbomJobRequest extends JobRequestBase {
  type: "sbom";
  /** The repository's path relative to the repos folder (GITLIB_REPOS), e.g. "octo/demo". */
  repo: { path: string };
  /** Full commit id: 40 (SHA-1) or 64 (SHA-256) lowercase hex characters. */
  commit: string;
}

/** Match a CycloneDX SBOM against the runner's OSV database snapshots. */
export interface MatchJobRequest extends JobRequestBase {
  type: "match";
  /** A CycloneDX JSON document, for example the `sbom` of an sbom job's result. */
  sbom: CycloneDxDocument;
}

/**
 * Scan the code of one commit of a repository in the repos folder with Opengrep and the rules in the runner's image,
 * from a clean copy of the commit. The runner sends back where each finding is and a fingerprint of the code it
 * matched, never the code itself.
 */
export interface CodeJobRequest extends JobRequestBase {
  type: "code";
  /** The repository's path relative to the repos folder, as for an sbom job. */
  repo: { path: string };
  commit: string;
  /**
   * A commit of the same repository scanned before (the copy's previous code scan). The files renamed between it and
   * `commit` come back as `renames`, so a finding in a renamed file keeps its issue. One the repository no longer has
   * is ignored (`renames` is then null).
   */
  base?: string;
}

/**
 * Look for committed secrets with Gitleaks in the history of a repository in the repos folder: every commit reachable
 * from one of `include` and from none of `exclude`. The runner hashes each secret it finds with the secret-hashing key
 * and sends back the hash, never the secret or the code around it.
 */
export interface SecretsJobRequest extends JobRequestBase {
  type: "secrets";
  /** The repository's path relative to the repos folder, as for an sbom job. */
  repo: { path: string };
  /** Full commit ids whose history is scanned (at least one). */
  include: string[];
  /** Full commit ids whose history is left out: what was scanned before. Ones the repository no longer has are ignored. */
  exclude: string[];
  /**
   * The id of the secret-hashing key the caller holds (`secretKeyId`, 16 hex characters). The job fails if the
   * runner's key is a different one, so no hash is made with a key the caller does not know.
   */
  keyId: string;
}

export type JobRequest = SbomJobRequest | MatchJobRequest | CodeJobRequest | SecretsJobRequest;

/** A CycloneDX JSON document. Only `bomFormat` is checked; the rest is passed to the scanner as it is. */
export type CycloneDxDocument = { bomFormat: "CycloneDX" } & Record<string, unknown>;

/**
 * The component property the runner adds to the scanned repository's own packages (a lockfile's root project, a
 * workspace member, a package built from a directory of the tree), its value saying how it knew. gitlib keeps them in
 * the SBOM and does not match them against advisories, which name public packages.
 */
export const PROJECT_PROPERTY = "gitlib:package:project";

/** The scanner that made a result, as the scanner itself reports its version. */
export interface ToolInfo {
  name: string;
  version: string;
}

export interface SbomResult {
  jobId: string;
  type: "sbom";
  repo: { path: string };
  commit: string;
  /** `{ name: "syft", version: "1.57.2" }`. */
  tool: ToolInfo;
  format: "cyclonedx-json";
  /**
   * Syft's CycloneDX output, with `PROJECT_PROPERTY` added to the repository's own packages. Its `serialNumber` and
   * `metadata.timestamp` change on every run, so compare SBOMs of the same commit without them.
   */
  sbom: CycloneDxDocument;
  /** Symbolic links in the commit that pointed outside it (absolute, or through ".."): left out of the scanned copy. */
  skippedSymlinks: number;
  startedAt: string;
  finishedAt: string;
}

/**
 * One ecosystem's OSV database snapshot: OSV's `all.zip` for that ecosystem as it was downloaded at one moment.
 * `ecosystem` + `sha256` identify it; `downloadedAt` says when the runner got it.
 */
export interface OsvDatabase {
  /** OSV's ecosystem name, e.g. "npm", "PyPI", "crates.io". */
  ecosystem: string;
  /** SHA-256 of the snapshot's all.zip, lowercase hex. */
  sha256: string;
  sizeBytes: number;
  downloadedAt: string;
  sourceUrl: string;
  /**
   * The newest entry of OSV's change feed (`modified_id.csv`) read just before the download: advisories modified up
   * to about this time are in the snapshot. Null when the feed could not be read.
   */
  feedNewest: { modified: string; id: string } | null;
}

/** An ecosystem in the SBOM that had no database in this run, so none of its packages were checked. */
export interface UncheckedEcosystem {
  ecosystem: string;
  reason: string;
}

/**
 * - `vulnerabilities`: at least one package has a known advisory.
 * - `clean`: the packages that were checked have none (see `unchecked` for those that were not).
 * - `no-packages`: the SBOM lists no packages OSV-Scanner can look up.
 */
export type MatchOutcome = "vulnerabilities" | "clean" | "no-packages";

export interface MatchResult {
  jobId: string;
  type: "match";
  /** `{ name: "osv-scanner", version: "2.7.1" }`. */
  tool: ToolInfo;
  /**
   * Every database snapshot OSV-Scanner could read during this run, one per ecosystem. None of them changes while a
   * run is going: a refresh that finishes mid-run applies to the next run.
   */
  databases: OsvDatabase[];
  /** Ecosystems the SBOM needed that had no database in this run. Empty when every package was checked. */
  unchecked: UncheckedEcosystem[];
  outcome: MatchOutcome;
  /**
   * OSV-Scanner's `--format json` output, which includes each advisory's full OSV record. With outcome `no-packages`
   * OSV-Scanner prints nothing and this is `{ "results": [] }`.
   */
  report: Record<string, unknown>;
  startedAt: string;
  finishedAt: string;
}

/** How severe a scanner says a code or infrastructure finding is, on one scale. */
export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** The rules a scanner ran with, as the runner's image carries them. */
export interface RulesInfo {
  /** e.g. "gitlab-sast-rules". */
  name: string;
  /** e.g. "v2.10.3". */
  version: string;
  /** The commit of the rules' repository they were taken from, or null for rules written for gitlib. */
  commit: string | null;
  /** How many rules ran. */
  count: number;
}

/** A file renamed between a job's `base` and its commit (git's rename detection). */
export interface Rename {
  from: string;
  to: string;
}

/**
 * Where a rule matched in one commit, and a fingerprint of the code it matched. Never the code, the matched text, the
 * scanner's message about this match (it can quote the code) or anything else read from the file.
 */
export interface CodeFinding {
  /** The rule's own id, e.g. "javascript_eval_rule-eval-with-expression" (without the folder Opengrep puts in front). */
  rule: string;
  /** Other ids the rules give the same rule (GitLab's `primary_id`s), which stay the same when a rule is renamed. */
  ruleAliases: string[];
  /** What the rule finds, from its metadata (the same for every match): e.g. "Improper neutralization of … ('Eval Injection')". */
  title: string;
  severity: FindingSeverity;
  /** As a path in the repository, no leading slash. */
  file: string;
  /** 1-based, as the scanner reports them. */
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  /**
   * SHA-256 (hex) over the matched lines with every whitespace character removed, and over the number of earlier
   * matches of the same rule on the same text in the same file (so two identical matches differ). No line numbers: a
   * finding that only moves keeps its fingerprint.
   */
  fingerprint: string;
  /** CWE ids from the rule, e.g. ["CWE-95"]. */
  cwe: string[];
  /** OWASP Top 10 categories from the rule. */
  owasp: string[];
  /** Links the rule gives for reading more. */
  references: string[];
}

export interface CodeResult {
  jobId: string;
  type: "code";
  repo: { path: string };
  commit: string;
  /** `{ name: "opengrep", version: "2.1.0" }`. */
  tool: ToolInfo;
  rules: RulesInfo;
  findings: CodeFinding[];
  /**
   * Files the scanner could not read or parse, and other errors it reported, by kind: e.g. `{ "Syntax error": 3 }`.
   * The files and the scanner's messages are left out, since a message can quote the code.
   */
  errors: Record<string, number>;
  /** The base the request named, when the repository had it. */
  base: string | null;
  /** Files renamed between `base` and `commit`; null without a base. */
  renames: Rename[] | null;
  /** Symbolic links in the commit that pointed outside it: left out of the scanned copy. */
  skippedSymlinks: number;
  startedAt: string;
  finishedAt: string;
}

/**
 * One place Gitleaks found a secret. Only what is needed to find the place again and to tell secrets apart: never the
 * secret (Gitleaks' `Secret`), the text it matched (`Match`), the line, or the commit's author or message.
 */
export interface SecretFinding {
  /** The Gitleaks rule that matched, e.g. "github-pat". */
  rule: string;
  /** The rule's description, e.g. "Uncovered a GitHub Personal Access Token...". */
  description: string;
  /** HMAC-SHA256 of the secret with the secret-hashing key, 64 lowercase hex characters. */
  secretHash: string;
  /** The commit that added it. */
  commit: string;
  /**
   * The file, as a path in the repository. When the path itself contains the secret it is replaced by
   * `WITHHELD_PATH`.
   */
  file: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  /** Shannon entropy of the secret, as Gitleaks computed it. */
  entropy: number;
  /** The commit's date as Gitleaks reports it (ISO 8601): a source time, for showing only. Null when it gave none. */
  commitDate: string | null;
  tags: string[];
  /**
   * Gitleaks' own fingerprint, `commit:file:rule:line`. It changes when the line moves, so it is data about the
   * occurrence, never what an issue is keyed by.
   */
  fingerprint: string;
}

/** What a secrets finding says instead of a file path that contains the secret. */
export const WITHHELD_PATH = "(path withheld: it contains the secret)";

export interface SecretsResult {
  jobId: string;
  type: "secrets";
  repo: { path: string };
  include: string[];
  /** The excluded commits the repository has, which bounded the scan. */
  exclude: string[];
  /** Excluded commits the repository does not have (its history was rewritten, say): not used as bounds. */
  missingExclude: string[];
  /** `{ name: "gitleaks", version: "8.30.1" }`. */
  tool: ToolInfo;
  /** The id of the key the hashes were made with. */
  keyId: string;
  /** How many commits the scan covered. */
  commits: number;
  findings: SecretFinding[];
  startedAt: string;
  finishedAt: string;
}

export type JobResult = SbomResult | MatchResult | CodeResult | SecretsResult;

export interface JobStatus {
  jobId: string;
  type: JobType;
  state: JobState;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface LogEvent {
  type: "log";
  text: string;
}

export interface DoneEvent {
  type: "done";
  state: JobState;
  error?: string;
}

export type JobEvent = LogEvent | DoneEvent;

export interface OsvEcosystemStatus {
  ecosystem: string;
  /** The snapshot the next match run uses, or null if there is none yet. */
  database: OsvDatabase | null;
  /** When OSV's change feed was last checked for this ecosystem. */
  checkedAt: string | null;
  lastError: string | null;
}

export interface OsvStatus {
  /** Hours between checks of an ecosystem's change feed; 0 = only download ecosystems that are missing. */
  refreshHours: number;
  refreshing: boolean;
  ecosystems: OsvEcosystemStatus[];
}

/** The runner's secret-hashing key, as it reads it now. */
export interface SecretKeyStatus {
  /** The key's id (`secretKeyId`), or null when the runner cannot read a key. */
  id: string | null;
  /** Why it cannot, in words; null when it can. */
  error: string | null;
}

export interface HealthResponse {
  /** The running job's id, or null. Jobs run one at a time. */
  running: string | null;
  queued: number;
  /**
   * Each tool's version, or null if it could not be run. `gitleaks` is missing from runners built before secret
   * scanning, `opengrep` from those built before code scanning.
   */
  tools: { git: string | null; syft: string | null; osvScanner: string | null; gitleaks?: string | null; opengrep?: string | null };
  /** The rules each scanner runs with. Missing from runners built before code scanning. */
  rules?: { code: RulesInfo | null };
  osv: OsvStatus;
  /** Missing from runners built before secret scanning. */
  secretKey?: SecretKeyStatus;
}

// ---- validation ----

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KEY_ID = /^[0-9a-f]{16}$/;

/**
 * At most this many commits in a secrets job's `include` and `exclude` together. Gitleaks takes them as one argument
 * (`--log-opts`), and Linux refuses an argument longer than 128 KiB.
 */
export const MAX_SECRET_REVISIONS = 2000;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A full commit id: 40 or 64 lowercase hex characters, nothing else. */
export function isCommitId(value: unknown): value is string {
  return typeof value === "string" && COMMIT.test(value);
}

/**
 * A path relative to the repos folder that cannot climb out of it on its own: no leading "/", no "." or ".."
 * segments, no empty segments, no control characters. Symbolic links are checked against the disk when the job runs.
 */
export function isSafeRepoPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  if (value.startsWith("/")) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function parseJobRequest(input: unknown): Parsed<JobRequest> {
  const fail = (error: string): Parsed<JobRequest> => ({ ok: false, error });
  if (!isRecord(input)) return fail("body must be a JSON object");

  const { jobId, type, timeoutSeconds } = input;
  if (typeof jobId !== "string" || !SAFE_ID.test(jobId)) return fail("jobId must be 1-128 of [A-Za-z0-9_-]");
  if (typeof type !== "string" || !(JOB_TYPES as readonly string[]).includes(type)) {
    return fail(`type must be one of ${JOB_TYPES.join(", ")}`);
  }
  let timeout: number | undefined;
  if (timeoutSeconds !== undefined && timeoutSeconds !== null) {
    if (
      typeof timeoutSeconds !== "number" ||
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > MAX_TIMEOUT_SECONDS
    ) {
      return fail(`timeoutSeconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
    }
    timeout = timeoutSeconds;
  }
  const base = timeout === undefined ? { jobId } : { jobId, timeoutSeconds: timeout };

  if (type === "secrets") {
    const { repo, include, exclude, keyId } = input;
    if (!isRecord(repo) || !isSafeRepoPath(repo.path)) {
      return fail('repo.path must be a path inside the repos folder, like "owner/name" (no "..", no leading "/")');
    }
    if (!Array.isArray(include) || include.length === 0 || !include.every(isCommitId)) {
      return fail("include must be a list of one or more full commit ids");
    }
    if (!Array.isArray(exclude) || !exclude.every(isCommitId)) return fail("exclude must be a list of full commit ids");
    if (include.length + exclude.length > MAX_SECRET_REVISIONS) {
      return fail(`include and exclude may name at most ${MAX_SECRET_REVISIONS} commits together`);
    }
    if (typeof keyId !== "string" || !KEY_ID.test(keyId)) return fail("keyId must be 16 lowercase hex characters");
    return {
      ok: true,
      value: { ...base, type, repo: { path: repo.path }, include: [...new Set(include)], exclude: [...new Set(exclude)], keyId },
    };
  }

  if (type === "code") {
    const { repo, commit, base: since } = input;
    if (!isRecord(repo) || !isSafeRepoPath(repo.path)) {
      return fail('repo.path must be a path inside the repos folder, like "owner/name" (no "..", no leading "/")');
    }
    if (!isCommitId(commit)) return fail("commit must be a full commit id: 40 or 64 lowercase hex characters");
    if (since !== undefined && since !== null && !isCommitId(since)) return fail("base must be a full commit id");
    return { ok: true, value: { ...base, type, repo: { path: repo.path }, commit, ...(isCommitId(since) && since !== commit ? { base: since } : {}) } };
  }

  if (type === "sbom") {
    const { repo, commit } = input;
    if (!isRecord(repo) || !isSafeRepoPath(repo.path)) {
      return fail('repo.path must be a path inside the repos folder, like "owner/name" (no "..", no leading "/")');
    }
    if (!isCommitId(commit)) return fail("commit must be a full commit id: 40 or 64 lowercase hex characters");
    return { ok: true, value: { ...base, type, repo: { path: repo.path }, commit } };
  }

  const { sbom } = input;
  if (!isRecord(sbom) || sbom.bomFormat !== "CycloneDX") return fail('sbom must be a CycloneDX JSON object ("bomFormat": "CycloneDX")');
  if (sbom.components !== undefined && !Array.isArray(sbom.components)) return fail("sbom.components must be an array");
  return { ok: true, value: { ...base, type: "match", sbom: sbom as CycloneDxDocument } };
}
