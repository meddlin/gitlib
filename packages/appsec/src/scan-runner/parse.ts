// Reads what the scan runner sends back, for the web side. Each parser either returns the shape from contract.ts or
// returns null, so the client can say which answer it could not read. Unknown extra fields are dropped; the scanner
// documents (`sbom`, `report`) are kept as they came, since they are the scanners' own output.

import {
  JOB_TYPES,
  isCommitId,
  isRecord,
  type CycloneDxDocument,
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
  type SbomResult,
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

/** The body of `GET /jobs/:id/result`. */
export function parseJobResult(value: unknown): JobResult | null {
  if (!isRecord(value)) return null;
  if (value.type === "sbom") return parseSbomResult(value);
  if (value.type === "match") return parseMatchResult(value);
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

/** The body of `GET /health`. */
export function parseHealth(value: unknown): HealthResponse | null {
  if (!isRecord(value) || !isCount(value.queued) || !isRecord(value.tools)) return null;
  const running = stringOrNull(value.running);
  const git = stringOrNull(value.tools.git);
  const syft = stringOrNull(value.tools.syft);
  const osvScanner = stringOrNull(value.tools.osvScanner);
  const osv = parseOsvStatus(value.osv);
  if (running === undefined || git === undefined || syft === undefined || osvScanner === undefined || !osv) return null;
  return { running, queued: value.queued, tools: { git, syft, osvScanner }, osv };
}
