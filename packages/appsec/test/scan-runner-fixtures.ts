import type {
  CodeResult,
  HealthResponse,
  ImageResult,
  InfrastructureResult,
  JobEvent,
  JobRequest,
  JobResult,
  JobStatus,
  MatchResult,
  OsvStatus,
  SbomResult,
  ScanRunner,
  SecretFinding,
  SecretsJobRequest,
  SecretsResult,
} from "../src/index.js";

export const COMMIT = "c".repeat(40);
export const DB_SHA = "d".repeat(64);

export const SBOM_RESULT: SbomResult = {
  jobId: "sbom-1",
  type: "sbom",
  repo: { path: "octo/demo" },
  commit: COMMIT,
  tool: { name: "syft", version: "1.57.2" },
  format: "cyclonedx-json",
  sbom: { bomFormat: "CycloneDX", specVersion: "1.6", components: [{ type: "library", name: "left-pad", purl: "pkg:npm/left-pad@1.3.0" }] },
  skippedSymlinks: 0,
  startedAt: "2026-12-14T12:00:00.000Z",
  finishedAt: "2026-12-14T12:00:02.000Z",
};

export const MATCH_RESULT: MatchResult = {
  jobId: "match-1",
  type: "match",
  tool: { name: "osv-scanner", version: "2.7.1" },
  databases: [
    {
      ecosystem: "npm",
      sha256: DB_SHA,
      sizeBytes: 224_000_000,
      downloadedAt: "2026-12-14T11:00:00.000Z",
      sourceUrl: "https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip",
      feedNewest: { modified: "2026-12-14T10:59:00Z", id: "GHSA-xxxx-yyyy-zzzz" },
    },
  ],
  unchecked: [{ ecosystem: "PyPI", reason: "no database" }],
  outcome: "vulnerabilities",
  report: { results: [{ packages: [] }] },
  startedAt: "2026-12-14T12:01:00.000Z",
  finishedAt: "2026-12-14T12:01:03.000Z",
};

export const CODE_RESULT: CodeResult = {
  jobId: "code-1",
  type: "code",
  repo: { path: "octo/demo" },
  commit: COMMIT,
  tool: { name: "opengrep", version: "2.1.0" },
  rules: { name: "gitlab-sast-rules", version: "v2.10.3", commit: "0b2d308160562fa28e2c6326f44bf03d3995c6e7", count: 400 },
  findings: [],
  errors: {},
  base: null,
  renames: null,
  skippedSymlinks: 0,
  startedAt: "2026-12-14T12:00:03.000Z",
  finishedAt: "2026-12-14T12:00:04.000Z",
};
/** A secrets job's result: what the request asked for, with `findings` (none by default). */
export function secretsResult(request: SecretsJobRequest, findings: SecretFinding[] = [], commits = 1): SecretsResult {
  return {
    jobId: request.jobId,
    type: "secrets",
    repo: request.repo,
    include: request.include,
    exclude: request.exclude,
    missingExclude: [],
    tool: { name: "gitleaks", version: "8.30.1" },
    keyId: request.keyId,
    commits,
    findings,
    startedAt: "2026-12-14T12:02:00.000Z",
    finishedAt: "2026-12-14T12:02:01.000Z",
  };
}

export const INFRA_RESULT: InfrastructureResult = {
  jobId: "infra-1",
  type: "infrastructure",
  repo: { path: "octo/demo" },
  commit: COMMIT,
  tools: [
    { name: "trivy", version: "0.77.0" },
    { name: "opengrep", version: "2.1.0" },
  ],
  rules: { name: "gitlib-compose-rules", version: "1", commit: null, count: 6 },
  findings: [],
  baseImages: [],
  unresolvedImages: [],
  errors: {},
  base: null,
  renames: null,
  skippedSymlinks: 0,
  startedAt: "2026-12-14T12:00:04.000Z",
  finishedAt: "2026-12-14T12:00:05.000Z",
};

export const IMAGE_RESULT: ImageResult = {
  jobId: "image-1",
  type: "image",
  image: "docker.io/library/node",
  reference: "24-slim",
  platform: "linux/amd64",
  digest: `sha256:${"1".repeat(64)}`,
  indexDigest: `sha256:${"2".repeat(64)}`,
  sizeBytes: 80_000_000,
  outcome: "known",
  tool: null,
  sbom: null,
  startedAt: "2026-12-14T12:00:06.000Z",
  finishedAt: "2026-12-14T12:00:07.000Z",
};

export const OSV_STATUS: OsvStatus = {
  refreshHours: 24,
  refreshing: false,
  ecosystems: [
    { ecosystem: "npm", database: MATCH_RESULT.databases[0]!, checkedAt: "2026-12-14T11:00:00.000Z", lastError: null },
    { ecosystem: "PyPI", database: null, checkedAt: null, lastError: null },
  ],
};

export const HEALTH: HealthResponse = {
  running: null,
  queued: 0,
  tools: { git: "2.39.5", syft: "1.57.2", osvScanner: "2.7.1", gitleaks: "8.30.1", opengrep: "2.1.0", trivy: "0.77.0" },
  osv: OSV_STATUS,
  rules: { code: CODE_RESULT.rules, compose: INFRA_RESULT.rules },
  secretKey: { id: null, error: "The secret-hashing key is not at /appsec-key/secret-hash.key." },
};

interface FakeJob {
  request: JobRequest;
  /** Events each `events()` call yields, in order; a call past the end yields the last list again. */
  streams: JobEvent[][];
  streamCalls: number;
  status: JobStatus | null;
  result: JobResult | null;
}

/**
 * An in-memory scan runner. `script(jobId, ...)` says what a job will do before it is submitted; by default a job
 * logs one line and succeeds with the matching canned result.
 */
export class FakeScanRunner implements ScanRunner {
  readonly calls: string[] = [];
  readonly submitted: JobRequest[] = [];
  readonly cancelled: string[] = [];
  healthAnswer: HealthResponse | Error = HEALTH;
  /** Scripts a job from its request when `script()` named none for its id (job ids made at random, say). */
  scriptFor: ((request: JobRequest) => Partial<Omit<FakeJob, "request" | "streamCalls">> | undefined) | null = null;
  private readonly scripts = new Map<string, Partial<Omit<FakeJob, "request" | "streamCalls">>>();
  private readonly jobs = new Map<string, FakeJob>();

  script(jobId: string, job: Partial<Omit<FakeJob, "request" | "streamCalls">>): void {
    this.scripts.set(jobId, job);
  }

  /** Forget a job, as a restarted runner would. */
  forget(jobId: string): void {
    this.jobs.delete(jobId);
  }

  async submit(request: JobRequest): Promise<{ jobId: string }> {
    this.calls.push(`submit ${request.jobId}`);
    this.submitted.push(request);
    const canned: JobResult =
      request.type === "sbom"
        ? { ...SBOM_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit }
        : request.type === "code"
          ? { ...CODE_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit }
          : request.type === "infrastructure"
            ? { ...INFRA_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit }
            : request.type === "image"
              ? { ...IMAGE_RESULT, jobId: request.jobId, image: request.image, reference: request.reference, platform: request.platform }
              : request.type === "secrets"
                ? secretsResult(request)
                : { ...MATCH_RESULT, jobId: request.jobId };
    const script = this.scripts.get(request.jobId) ?? this.scriptFor?.(request) ?? {};
    this.jobs.set(request.jobId, {
      request,
      streams: script.streams ?? [[{ type: "log", text: `running ${request.type}` }, { type: "done", state: "succeeded" }]],
      streamCalls: 0,
      status: script.status === undefined ? { jobId: request.jobId, type: request.type, state: "succeeded", queuedAt: "2026-12-14T12:00:00.000Z" } : script.status,
      result: script.result === undefined ? canned : script.result,
    });
    return { jobId: request.jobId };
  }

  async status(jobId: string): Promise<JobStatus | null> {
    this.calls.push(`status ${jobId}`);
    return this.jobs.get(jobId)?.status ?? null;
  }

  async *events(jobId: string): AsyncGenerator<JobEvent> {
    this.calls.push(`events ${jobId}`);
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`unknown job ${jobId}`);
    const stream = job.streams[Math.min(job.streamCalls++, job.streams.length - 1)] ?? [];
    for (const event of stream) yield event;
  }

  async result(jobId: string): Promise<JobResult | null> {
    this.calls.push(`result ${jobId}`);
    return this.jobs.get(jobId)?.result ?? null;
  }

  async cancel(jobId: string): Promise<JobStatus | null> {
    this.calls.push(`cancel ${jobId}`);
    this.cancelled.push(jobId);
    return this.jobs.get(jobId)?.status ?? null;
  }

  async health(): Promise<HealthResponse> {
    this.calls.push("health");
    if (this.healthAnswer instanceof Error) throw this.healthAnswer;
    return this.healthAnswer;
  }

  async refreshOsv(): Promise<OsvStatus> {
    this.calls.push("refreshOsv");
    return OSV_STATUS;
  }
}
