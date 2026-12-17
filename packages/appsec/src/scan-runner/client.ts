// The web side's client for the scan runner (apps/scan-runner), modelled on the agent worker's client in core
// (`packages/core/src/agents/worker-client.ts`). It speaks the HTTP contract in contract.ts; tests use a fake runner.

import { GitLibError, readNdjson } from "@gitlib/core";
import { isRecord, type HealthResponse, type JobEvent, type JobRequest, type JobResult, type JobState, type JobStatus, type OsvStatus } from "./contract.js";
import { JOB_STATES, parseHealth, parseJobEvent, parseJobResult, parseJobStatus, parseOsvStatus } from "./parse.js";

/** Where `web` reaches the runner on the Compose network. GITLIB_SCAN_RUNNER_URL overrides it. */
export const DEFAULT_SCAN_RUNNER_URL = "http://scan-runner:4200";

/** The runner could not be reached, refused a request, or sent something gitlib cannot read. */
export class ScanRunnerError extends GitLibError {}

/** The runner refused a job: it already has one with that id (409), or its queue is full (503). */
export class ScanRunnerBusyError extends ScanRunnerError {}

/**
 * The runner refused a job as a bad request (400): a request it cannot read, or a job type it does not have because
 * it was built before that type existed (`unknownType`).
 */
export class ScanRunnerRejectedError extends ScanRunnerError {
  constructor(
    message: string,
    readonly unknownType: boolean,
  ) {
    super(message);
  }
}

/** A job ended without a result. `reason` is the runner's explanation, when it gave one. */
export class ScanJobFailedError extends ScanRunnerError {
  constructor(
    readonly jobId: string,
    readonly state: Exclude<JobState, "succeeded">,
    readonly reason: string | null,
  ) {
    super(
      state === "failed" || state === "cancelled"
        ? `Scan job ${jobId} ${state}${reason ? `: ${reason}` : "."}`
        : `Scan job ${jobId} has not finished (${state}).`,
    );
  }
}

/** What gitlib needs from the scan runner; `ScanRunnerClient` speaks HTTP, tests use a fake. */
export interface ScanRunner {
  /** Hands over a job. Throws ScanRunnerBusyError when the runner refuses it for its id or a full queue. */
  submit(request: JobRequest, signal?: AbortSignal): Promise<{ jobId: string }>;
  /** The job as the runner sees it; null when the runner does not know it (it restarted, or never had it). */
  status(jobId: string, signal?: AbortSignal): Promise<JobStatus | null>;
  /** The job's events so far and as they happen, until `done` or until the runner closes the stream. */
  events(jobId: string, signal?: AbortSignal): AsyncIterable<JobEvent>;
  /**
   * The result of a job that succeeded; null when the runner does not know the job. Throws ScanJobFailedError when the
   * job failed, was cancelled or has not finished.
   */
  result(jobId: string, signal?: AbortSignal): Promise<JobResult | null>;
  /** Asks the runner to cancel; the job's status afterwards, or null when it does not know the job. */
  cancel(jobId: string, signal?: AbortSignal): Promise<JobStatus | null>;
  /** Tool versions, the queue and each OSV database snapshot. Runs every tool once, so it takes a moment. */
  health(signal?: AbortSignal): Promise<HealthResponse>;
  /** Asks the runner to check OSV's change feeds now; the snapshot status at that moment. */
  refreshOsv(signal?: AbortSignal): Promise<OsvStatus>;
}

export interface ScanRunnerClientOptions {
  fetch?: typeof fetch;
  /** For status, cancel, health and refresh. */
  timeoutMs?: number;
  /** For submitting a job and fetching its result, which carry whole SBOMs and reports (up to tens of MB). */
  transferTimeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 120_000;

/** Why a `fetch` failed, in words: undici hides the useful part (ECONNREFUSED, ENOTFOUND, ...) in `cause`. */
function describeFetchError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string") return cause.code;
  if (typeof cause?.message === "string") return cause.message;
  return error instanceof Error ? error.message : String(error);
}

/** The scan runner's HTTP API, on the Compose network (`http://scan-runner:4200` unless configured otherwise). */
export class ScanRunnerClient implements ScanRunner {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly transferTimeoutMs: number;

  constructor(baseUrl: string = DEFAULT_SCAN_RUNNER_URL, options: ScanRunnerClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS;
  }

  async submit(request: JobRequest, signal?: AbortSignal): Promise<{ jobId: string }> {
    const response = await this.request("POST", "/jobs", { body: request, signal, timeoutMs: this.transferTimeoutMs });
    if (response.status === 409 || response.status === 503) {
      throw new ScanRunnerBusyError(`The scan runner refused job ${request.jobId}${await this.errorDetail(response)}.`);
    }
    if (response.status === 400) {
      const detail = await this.errorDetail(response);
      throw new ScanRunnerRejectedError(`The scan runner refused job ${request.jobId} (400)${detail}.`, /type must be one of/.test(detail));
    }
    await this.requireOk(response, `refused job ${request.jobId}`);
    const body = await this.json(response);
    if (!isRecord(body) || typeof body.jobId !== "string") throw new ScanRunnerError("The scan runner accepted the job but sent no job id.");
    return { jobId: body.jobId };
  }

  async status(jobId: string, signal?: AbortSignal): Promise<JobStatus | null> {
    const response = await this.request("GET", `/jobs/${encodeURIComponent(jobId)}`, { signal });
    if (response.status === 404) return discard(response, null);
    await this.requireOk(response, `could not report job ${jobId}`);
    return this.read(response, parseJobStatus, "a job status");
  }

  async *events(jobId: string, signal?: AbortSignal): AsyncGenerator<JobEvent> {
    const response = await this.request("GET", `/jobs/${encodeURIComponent(jobId)}/events`, { signal, stream: true });
    if (response.status === 404) {
      await response.body?.cancel();
      throw new ScanRunnerError(`The scan runner does not know job ${jobId}.`);
    }
    await this.requireOk(response, `could not stream the events of job ${jobId}`);
    if (!response.body) return;
    for await (const line of readNdjson(response.body)) {
      const event = parseJobEvent(line);
      if (event) yield event;
    }
  }

  async result(jobId: string, signal?: AbortSignal): Promise<JobResult | null> {
    const response = await this.request("GET", `/jobs/${encodeURIComponent(jobId)}/result`, { signal, timeoutMs: this.transferTimeoutMs });
    if (response.status === 404) return discard(response, null);
    if (response.status === 409) {
      // Not finished, or finished without a result: the body says which.
      const body = await response.json().catch(() => null);
      const state = isRecord(body) && JOB_STATES.includes(body.state as JobState) ? (body.state as JobState) : null;
      if (state && state !== "succeeded") {
        throw new ScanJobFailedError(jobId, state, reasonFrom(isRecord(body) ? body.error : null, jobId, state));
      }
      throw new ScanRunnerError(`The scan runner has no result for job ${jobId} (409).`);
    }
    await this.requireOk(response, `could not send the result of job ${jobId}`);
    const result = await this.read(response, parseJobResult, "a job result");
    if (result.jobId !== jobId) throw new ScanRunnerError(`The scan runner sent the result of job ${result.jobId} when asked for ${jobId}.`);
    return result;
  }

  async cancel(jobId: string, signal?: AbortSignal): Promise<JobStatus | null> {
    const response = await this.request("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, { signal });
    if (response.status === 404) return discard(response, null);
    await this.requireOk(response, `could not cancel job ${jobId}`);
    return this.read(response, parseJobStatus, "a job status");
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const response = await this.request("GET", "/health", { signal });
    await this.requireOk(response, "could not report its health");
    return this.read(response, parseHealth, "a health report");
  }

  async refreshOsv(signal?: AbortSignal): Promise<OsvStatus> {
    const response = await this.request("POST", "/osv/refresh", { signal });
    await this.requireOk(response, "could not start an OSV refresh");
    return this.read(response, parseOsvStatus, "an OSV status");
  }

  private async request(
    method: "GET" | "POST",
    pathname: string,
    options: { body?: unknown; signal?: AbortSignal | undefined; stream?: boolean; timeoutMs?: number },
  ): Promise<Response> {
    // The event stream lasts as long as the job, so only the caller's signal ends it.
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timeout = options.stream ? null : AbortSignal.timeout(timeoutMs);
    const signals = [options.signal, timeout].filter((item): item is AbortSignal => item !== null && item !== undefined);
    try {
      return await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method,
        headers: options.body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const why = timeout?.aborted ? `no answer within ${timeoutMs / 1000} seconds` : describeFetchError(error);
      throw new ScanRunnerError(`Could not reach the scan runner at ${this.baseUrl} (${why}).`, { cause: error });
    }
  }

  private async errorDetail(response: Response): Promise<string> {
    try {
      const body: unknown = await response.json();
      if (isRecord(body) && typeof body.error === "string") return `: ${body.error}`;
    } catch {
      // No JSON body; the status says enough.
    }
    return "";
  }

  private async requireOk(response: Response, what: string): Promise<void> {
    if (response.ok) return;
    throw new ScanRunnerError(`The scan runner ${what} (${response.status})${await this.errorDetail(response)}.`);
  }

  private async json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      throw new ScanRunnerError("The scan runner sent a response that is not JSON.", { cause: error });
    }
  }

  private async read<T>(response: Response, parse: (value: unknown) => T | null, what: string): Promise<T> {
    const parsed = parse(await this.json(response));
    if (parsed === null) throw new ScanRunnerError(`The scan runner sent ${what} gitlib cannot read.`);
    return parsed;
  }
}

async function discard<T>(response: Response, value: T): Promise<T> {
  await response.body?.cancel();
  return value;
}

/** The runner's 409 message is "Job <id> failed: <reason>"; keep only the reason. */
function reasonFrom(error: unknown, jobId: string, state: JobState): string | null {
  if (typeof error !== "string" || error === "") return null;
  const prefix = `Job ${jobId} ${state}: `;
  if (error.startsWith(prefix)) return error.slice(prefix.length);
  return error === `Job ${jobId} is ${state}` ? null : error;
}
