// Reads what the scan runner sends back, for the web side. Each parser either returns the shape from contract.ts or
// returns null, so the client can say which answer it could not read. Unknown extra fields are dropped; the scanner
// documents (`sbom`, `report`) are kept as they came, since they are the scanners' own output.

import {
  FINDING_SEVERITIES,
  JOB_TYPES,
  isCommitId,
  isRecord,
  type CodeFinding,
  type CodeResult,
  type CycloneDxDocument,
  type FindingSeverity,
  type BaseImage,
  type ImageOutcome,
  type ImageResult,
  type InfrastructureFinding,
  type InfrastructureResult,
  type UnresolvedImage,
  type HealthResponse,
  type JobEvent,
  type JobResult,
  type JobState,
  type JobStatus,
  type JobType,
  type MatchOutcome,
  type MatchResult,
  type OsvDatabase,
  type OsvEcosystemStatus,
  type OsvStatus,
  type Rename,
  type RulesInfo,
  type SbomResult,
  type SecretFinding,
  type SecretKeyStatus,
  type SecretsResult,
  type ToolInfo,
  type UncheckedEcosystem,
} from "./contract.js";

export const JOB_STATES: readonly JobState[] = ["queued", "running", "succeeded", "failed", "cancelled"];
const MATCH_OUTCOMES: readonly MatchOutcome[] = ["vulnerabilities", "clean", "no-packages"];

const isString = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const stringOrNull = (value: unknown): string | null | undefined => (value === null ? null : isString(value) ? value : undefined);
const isJobState = (value: unknown): value is JobState => JOB_STATES.includes(value as JobState);
const isJobType = (value: unknown): value is JobType => (JOB_TYPES as readonly unknown[]).includes(value);

/** Every element through `parse`, or null if any one is unreadable. */
function each<T>(value: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

function parseTool(value: unknown): ToolInfo | null {
  if (!isRecord(value) || !isString(value.name) || !isString(value.version)) return null;
  return { name: value.name, version: value.version };
}

function parseCycloneDx(value: unknown): CycloneDxDocument | null {
  return isRecord(value) && value.bomFormat === "CycloneDX" ? (value as CycloneDxDocument) : null;
}

export function parseOsvDatabase(value: unknown): OsvDatabase | null {
  if (
    !isRecord(value) ||
    !isString(value.ecosystem) ||
    !isString(value.sha256) ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    !isCount(value.sizeBytes) ||
    !isString(value.downloadedAt) ||
    !isString(value.sourceUrl)
  ) {
    return null;
  }
  let feedNewest: OsvDatabase["feedNewest"] = null;
  if (value.feedNewest !== null && value.feedNewest !== undefined) {
    const feed = value.feedNewest;
    if (!isRecord(feed) || !isString(feed.modified) || !isString(feed.id)) return null;
    feedNewest = { modified: feed.modified, id: feed.id };
  }
  return {
    ecosystem: value.ecosystem,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    downloadedAt: value.downloadedAt,
    sourceUrl: value.sourceUrl,
    feedNewest,
  };
}

function parseUnchecked(value: unknown): UncheckedEcosystem | null {
  if (!isRecord(value) || !isString(value.ecosystem) || !isString(value.reason)) return null;
  return { ecosystem: value.ecosystem, reason: value.reason };
}

function parseSbomResult(value: Record<string, unknown>): SbomResult | null {
  const { jobId, repo, commit, format, skippedSymlinks, startedAt, finishedAt } = value;
  const tool = parseTool(value.tool);
  const sbom = parseCycloneDx(value.sbom);
  if (
    !isString(jobId) ||
    !isRecord(repo) ||
    !isString(repo.path) ||
    !isCommitId(commit) ||
    !tool ||
    format !== "cyclonedx-json" ||
    !sbom ||
    !isCount(skippedSymlinks) ||
    !isString(startedAt) ||
    !isString(finishedAt)
  ) {
    return null;
  }
  return { jobId, type: "sbom", repo: { path: repo.path }, commit, tool, format, sbom, skippedSymlinks, startedAt, finishedAt };
}

function parseMatchResult(value: Record<string, unknown>): MatchResult | null {
  const { jobId, outcome, report, startedAt, finishedAt } = value;
  const tool = parseTool(value.tool);
  const databases = each(value.databases, parseOsvDatabase);
  const unchecked = each(value.unchecked, parseUnchecked);
  if (
    !isString(jobId) ||
    !tool ||
    !databases ||
    !unchecked ||
    !MATCH_OUTCOMES.includes(outcome as MatchOutcome) ||
    !isRecord(report) ||
    !isString(startedAt) ||
    !isString(finishedAt)
  ) {
    return null;
  }
  return { jobId, type: "match", tool, databases, unchecked, outcome: outcome as MatchOutcome, report, startedAt, finishedAt };
}

const isLine = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const isSha256 = (value: unknown): value is string => isString(value) && /^[0-9a-f]{64}$/.test(value);
const strings = (value: unknown): string[] | null => (Array.isArray(value) && value.every(isString) ? value : null);

export function parseRulesInfo(value: unknown): RulesInfo | null {
  if (!isRecord(value) || !isString(value.name) || !isString(value.version) || !isCount(value.count)) return null;
  const commit = stringOrNull(value.commit);
  if (commit === undefined) return null;
  return { name: value.name, version: value.version, commit, count: value.count };
}

function parseRename(value: unknown): Rename | null {
  return isRecord(value) && isString(value.from) && isString(value.to) ? { from: value.from, to: value.to } : null;
}

/** A path in a repository, as findings name them: relative, no "..", no control characters. */
const isRepoFile = (value: unknown): value is string =>
  isString(value) && value !== "" && value.length <= 4096 && !value.startsWith("/") && !/[\u0000-\u001f]/.test(value) && !value.split("/").includes("..");

function parseCodeFinding(value: unknown): CodeFinding | null {
  if (!isRecord(value)) return null;
  const { rule, title, severity, file, startLine, endLine, startColumn, endColumn, fingerprint } = value;
  const ruleAliases = strings(value.ruleAliases);
  const cwe = strings(value.cwe);
  const owasp = strings(value.owasp);
  const references = strings(value.references);
  if (
    !isString(rule) ||
    rule === "" ||
    !isString(title) ||
    !FINDING_SEVERITIES.includes(severity as FindingSeverity) ||
    !isRepoFile(file) ||
    !isLine(startLine) ||
    !isLine(endLine) ||
    !isLine(startColumn) ||
    !isLine(endColumn) ||
    !isSha256(fingerprint) ||
    !ruleAliases ||
    !cwe ||
    !owasp ||
    !references
  ) {
    return null;
  }
  return {
    rule,
    ruleAliases,
    title,
    severity: severity as FindingSeverity,
    file,
    startLine,
    endLine,
    startColumn,
    endColumn,
    fingerprint,
    cwe,
    owasp,
    references,
  };
}

function parseErrorCounts(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (!isCount(count)) return null;
    out[key] = count;
  }
  return out;
}

function parseCodeResult(value: Record<string, unknown>): CodeResult | null {
  const { jobId, repo, commit, skippedSymlinks, startedAt, finishedAt } = value;
  const tool = parseTool(value.tool);
  const rules = parseRulesInfo(value.rules);
  const findings = each(value.findings, parseCodeFinding);
  const errors = parseErrorCounts(value.errors);
  const base = value.base === null || value.base === undefined ? null : isCommitId(value.base) ? value.base : undefined;
  const renames = value.renames === null || value.renames === undefined ? null : each(value.renames, parseRename);
  if (
    !isString(jobId) ||
    !isRecord(repo) ||
    !isString(repo.path) ||
    !isCommitId(commit) ||
    !tool ||
    !rules ||
    !findings ||
    !errors ||
    base === undefined ||
    (value.renames !== null && value.renames !== undefined && renames === null) ||
    !isCount(skippedSymlinks) ||
    !isString(startedAt) ||
    !isString(finishedAt)
  ) {
    return null;
  }
  return { jobId, type: "code", repo: { path: repo.path }, commit, tool, rules, findings, errors, base, renames, skippedSymlinks, startedAt, finishedAt };
}

const lineOrNull = (value: unknown): number | null | undefined => (value === null ? null : isLine(value) ? value : undefined);

function parseInfrastructureFinding(value: unknown): InfrastructureFinding | null {
  if (!isRecord(value)) return null;
  const { scanner, rule, title, severity, type, file } = value;
  const ruleAliases = strings(value.ruleAliases);
  const references = strings(value.references);
  const description = stringOrNull(value.description);
  const resource = stringOrNull(value.resource);
  const startLine = lineOrNull(value.startLine);
  const endLine = lineOrNull(value.endLine);
  const fingerprint = value.fingerprint === null ? null : isSha256(value.fingerprint) ? value.fingerprint : undefined;
  if (
    !isString(scanner) ||
    scanner === "" ||
    !isString(rule) ||
    rule === "" ||
    !isString(title) ||
    !FINDING_SEVERITIES.includes(severity as FindingSeverity) ||
    !isString(type) ||
    !isRepoFile(file) ||
    !ruleAliases ||
    !references ||
    description === undefined ||
    resource === undefined ||
    resource === "" ||
    startLine === undefined ||
    endLine === undefined ||
    fingerprint === undefined
  ) {
    return null;
  }
  return { scanner, rule, ruleAliases, title, description, severity: severity as FindingSeverity, type, file, resource, startLine, endLine, fingerprint, references };
}

const IMAGE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function parseBaseImage(value: unknown): BaseImage | null {
  if (!isRecord(value)) return null;
  const { file, line, stage, image, final } = value;
  const alias = stringOrNull(value.alias);
  const tag = stringOrNull(value.tag);
  const digest = value.digest === null ? null : isString(value.digest) && DIGEST.test(value.digest) ? value.digest : undefined;
  const platform = stringOrNull(value.platform);
  if (!isRepoFile(file) || !isLine(line) || !isCount(stage) || !isString(image) || !IMAGE.test(image) || typeof final !== "boolean") return null;
  if (alias === undefined || tag === undefined || digest === undefined || platform === undefined || (tag === null && digest === null)) return null;
  return { file, line, stage, alias, image, tag, digest, platform, final };
}

function parseUnresolvedImage(value: unknown): UnresolvedImage | null {
  return isRecord(value) && isRepoFile(value.file) && isLine(value.line) && isString(value.reason) ? { file: value.file, line: value.line, reason: value.reason } : null;
}

function parseInfrastructureResult(value: Record<string, unknown>): InfrastructureResult | null {
  const { jobId, repo, commit, skippedSymlinks, startedAt, finishedAt } = value;
  const tools = each(value.tools, parseTool);
  const rules = value.rules === null || value.rules === undefined ? null : parseRulesInfo(value.rules);
  const findings = each(value.findings, parseInfrastructureFinding);
  const baseImages = each(value.baseImages, parseBaseImage);
  const unresolvedImages = each(value.unresolvedImages, parseUnresolvedImage);
  const errors = parseErrorCounts(value.errors);
  const base = value.base === null || value.base === undefined ? null : isCommitId(value.base) ? value.base : undefined;
  const renames = value.renames === null || value.renames === undefined ? null : each(value.renames, parseRename);
  if (
    !isString(jobId) ||
    !isRecord(repo) ||
    !isString(repo.path) ||
    !isCommitId(commit) ||
    !tools ||
    (value.rules !== null && value.rules !== undefined && !rules) ||
    !findings ||
    !baseImages ||
    !unresolvedImages ||
    !errors ||
    base === undefined ||
    (value.renames !== null && value.renames !== undefined && renames === null) ||
    !isCount(skippedSymlinks) ||
    !isString(startedAt) ||
    !isString(finishedAt)
  ) {
    return null;
  }
  return {
    jobId,
    type: "infrastructure",
    repo: { path: repo.path },
    commit,
    tools,
    rules,
    findings,
    baseImages,
    unresolvedImages,
    errors,
    base,
    renames,
    skippedSymlinks,
    startedAt,
    finishedAt,
  };
}

const IMAGE_OUTCOMES: readonly ImageOutcome[] = ["sbom", "known", "too-large"];

function parseImageResult(value: Record<string, unknown>): ImageResult | null {
  const { jobId, image, reference, platform, digest, sizeBytes, outcome, startedAt, finishedAt } = value;
  const indexDigest = value.indexDigest === null ? null : isString(value.indexDigest) && DIGEST.test(value.indexDigest) ? value.indexDigest : undefined;
  const tool = value.tool === null ? null : parseTool(value.tool);
  const sbom = value.sbom === null ? null : parseCycloneDx(value.sbom);
  if (
    !isString(jobId) ||
    !isString(image) ||
    !IMAGE.test(image) ||
    !isString(reference) ||
    !isString(platform) ||
    !isString(digest) ||
    !DIGEST.test(digest) ||
    indexDigest === undefined ||
    !isCount(sizeBytes) ||
    !IMAGE_OUTCOMES.includes(outcome as ImageOutcome) ||
    (value.tool !== null && !tool) ||
    (value.sbom !== null && !sbom) ||
    (outcome === "sbom") !== (sbom !== null) ||
    !isString(startedAt) ||
    !isString(finishedAt)
  ) {
    return null;
  }
  return { jobId, type: "image", image, reference, platform, digest, indexDigest, sizeBytes, outcome: outcome as ImageOutcome, tool, sbom, startedAt, finishedAt };
}

const isHex = (value: unknown, length: number): value is string => isString(value) && value.length === length && /^[0-9a-f]+$/.test(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseSecretFinding(value: unknown): SecretFinding | null {
  if (!isRecord(value)) return null;
  const { rule, description, secretHash, commit, file, startLine, endLine, startColumn, endColumn, entropy, commitDate, tags, fingerprint } = value;
  if (
    !isString(rule) ||
    rule === "" ||
    !isString(description) ||
    !isHex(secretHash, 64) ||
    !isCommitId(commit) ||
    !isString(file) ||
    !isCount(startLine) ||
    !isCount(endLine) ||
    !isCount(startColumn) ||
    !isCount(endColumn) ||
    !isNumber(entropy) ||
    (commitDate !== null && !isString(commitDate)) ||
    !Array.isArray(tags) ||
    !tags.every(isString) ||
    !isString(fingerprint)
  ) {
    return null;
  }
  return { rule, description, secretHash, commit, file, startLine, endLine, startColumn, endColumn, entropy, commitDate, tags, fingerprint };
}

const commitList = (value: unknown): string[] | null => (Array.isArray(value) && value.every(isCommitId) ? [...value] : null);

function parseSecretsResult(value: Record<string, unknown>): SecretsResult | null {
  const { jobId, repo, keyId, commits, startedAt, finishedAt } = value;
  const tool = parseTool(value.tool);
  const include = commitList(value.include);
  const exclude = commitList(value.exclude);
  const missingExclude = commitList(value.missingExclude);
  const findings = each(value.findings, parseSecretFinding);
  if (
    !isString(jobId) ||
    !isRecord(repo) ||
    !isString(repo.path) ||
    !tool ||
    !include ||
    !exclude ||
    !missingExclude ||
    !isHex(keyId, 16) ||
    !isCount(commits) ||
    !findings ||
    !isString(startedAt) ||
    !isString(finishedAt)
  ) {
    return null;
  }
  return { jobId, type: "secrets", repo: { path: repo.path }, include, exclude, missingExclude, tool, keyId, commits, findings, startedAt, finishedAt };
}

/** The body of `GET /jobs/:id/result`. */
export function parseJobResult(value: unknown): JobResult | null {
  if (!isRecord(value)) return null;
  if (value.type === "sbom") return parseSbomResult(value);
  if (value.type === "match") return parseMatchResult(value);
  if (value.type === "code") return parseCodeResult(value);
  if (value.type === "infrastructure") return parseInfrastructureResult(value);
  if (value.type === "image") return parseImageResult(value);
  if (value.type === "secrets") return parseSecretsResult(value);
  return null;
}

/** The body of `GET /jobs/:id` and of `POST /jobs/:id/cancel`. */
export function parseJobStatus(value: unknown): JobStatus | null {
  if (!isRecord(value)) return null;
  const { jobId, type, state, queuedAt, startedAt, finishedAt, error } = value;
  if (!isString(jobId) || !isJobType(type) || !isJobState(state) || !isString(queuedAt)) return null;
  const status: JobStatus = { jobId, type, state, queuedAt };
  if (isString(startedAt)) status.startedAt = startedAt;
  if (isString(finishedAt)) status.finishedAt = finishedAt;
  if (isString(error) && error !== "") status.error = error;
  return status;
}

/** One NDJSON line of `GET /jobs/:id/events`; null for anything that is not a log or done event. */
export function parseJobEvent(value: unknown): JobEvent | null {
  if (!isRecord(value)) return null;
  if (value.type === "log") return isString(value.text) ? { type: "log", text: value.text } : null;
  if (value.type === "done") {
    if (!isJobState(value.state)) return null;
    return isString(value.error) && value.error !== "" ? { type: "done", state: value.state, error: value.error } : { type: "done", state: value.state };
  }
  return null;
}

function parseEcosystemStatus(value: unknown): OsvEcosystemStatus | null {
  if (!isRecord(value) || !isString(value.ecosystem)) return null;
  const database = value.database === null ? null : parseOsvDatabase(value.database);
  const checkedAt = stringOrNull(value.checkedAt);
  const lastError = stringOrNull(value.lastError);
  if ((value.database !== null && database === null) || checkedAt === undefined || lastError === undefined) return null;
  return { ecosystem: value.ecosystem, database, checkedAt, lastError };
}

/** The body of `POST /osv/refresh`, and the `osv` part of `GET /health`. */
export function parseOsvStatus(value: unknown): OsvStatus | null {
  if (!isRecord(value) || !isCount(value.refreshHours) || typeof value.refreshing !== "boolean") return null;
  const ecosystems = each(value.ecosystems, parseEcosystemStatus);
  if (!ecosystems) return null;
  return { refreshHours: value.refreshHours, refreshing: value.refreshing, ecosystems };
}

function parseSecretKeyStatus(value: unknown): SecretKeyStatus | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const id = stringOrNull(value.id);
  const error = stringOrNull(value.error);
  if (id === undefined || error === undefined || (id !== null && !isHex(id, 16))) return null;
  return { id, error };
}

/** The body of `GET /health`. A runner built before secret scanning sends no `gitleaks` and no `secretKey`. */
export function parseHealth(value: unknown): HealthResponse | null {
  if (!isRecord(value) || !isCount(value.queued) || !isRecord(value.tools)) return null;
  const running = stringOrNull(value.running);
  const git = stringOrNull(value.tools.git);
  const syft = stringOrNull(value.tools.syft);
  const osvScanner = stringOrNull(value.tools.osvScanner);
  const gitleaks = stringOrNull(value.tools.gitleaks);
  const osv = parseOsvStatus(value.osv);
  const secretKey = parseSecretKeyStatus(value.secretKey);
  if (running === undefined || git === undefined || syft === undefined || osvScanner === undefined || !osv || secretKey === null) return null;
  const health: HealthResponse = { running, queued: value.queued, tools: { git, syft, osvScanner }, osv };
  if (gitleaks !== undefined) health.tools.gitleaks = gitleaks;
  if (secretKey !== undefined) health.secretKey = secretKey;
  // Tools and rules runners built before code scanning do not report.
  const opengrep = stringOrNull(value.tools.opengrep);
  if (opengrep !== undefined) health.tools.opengrep = opengrep;
  const trivy = stringOrNull(value.tools.trivy);
  if (trivy !== undefined) health.tools.trivy = trivy;
  if (isRecord(value.rules)) {
    health.rules = { code: value.rules.code === null ? null : parseRulesInfo(value.rules.code) };
    if (value.rules.compose !== undefined) health.rules.compose = value.rules.compose === null ? null : parseRulesInfo(value.rules.compose);
  }
  return health;
}
