import { parseUsageWindow, readTime, type UsageReading } from "./usage.js";
import { AgentBusyError, AgentWorkerError, isAgentName, isUsageProvider, type AgentName, type UsageProvider } from "./types.js";

// The HTTP contract between gitlib and the agent-worker container. Both sides are built to exactly these shapes.

export interface WorkerJobRequest {
  jobId: string;
  agent: AgentName;
  repo: { owner: string; name: string; cloneUrl: string; defaultBranch: string };
  issue: { number: number; title: string; body: string; url: string };
  limits: { maxTurns: number; timeoutMinutes: number };
  model?: string;
  ollamaHost?: string;
}

export type WorkerJobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export const WORKER_JOB_STATES: readonly WorkerJobState[] = ["queued", "running", "succeeded", "failed", "cancelled"];
export type WorkerFinalState = "succeeded" | "failed" | "cancelled";
const FINAL_STATES: readonly WorkerFinalState[] = ["succeeded", "failed", "cancelled"];

export interface WorkerJobStatus {
  jobId: string;
  agent: AgentName;
  state: WorkerJobState;
  prUrl: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type WorkerEvent =
  | { type: "log"; text: string }
  | { type: "usage"; reading: UsageReading }
  | { type: "done"; state: WorkerFinalState; prUrl: string | null; error: string | null };

export interface WorkerHealth {
  claude: { loggedIn: boolean };
  codex: { loggedIn: boolean };
  busy: Record<AgentName, boolean>;
}

/** What the orchestrator needs from the worker; `WorkerClient` speaks HTTP, tests use a fake. */
export interface AgentWorker {
  /** Hands over a job. Throws AgentBusyError when the worker says that agent is busy (409). */
  submit(request: WorkerJobRequest, signal?: AbortSignal): Promise<{ jobId: string }>;
  /** The job as the worker sees it; null when the worker does not know it (it restarted, or never had it). */
  status(jobId: string, signal?: AbortSignal): Promise<WorkerJobStatus | null>;
  /** The job's events until `done` or until the worker closes the stream. */
  events(jobId: string, signal?: AbortSignal): AsyncIterable<WorkerEvent>;
  /** Asks the worker to cancel; false when it does not know the job. */
  cancel(jobId: string, signal?: AbortSignal): Promise<boolean>;
  /** A fresh usage reading from a one-turn query, or null when the agent gave none. */
  probe(agent: UsageProvider, signal?: AbortSignal): Promise<UsageReading | null>;
  health(signal?: AbortSignal): Promise<WorkerHealth>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const optionalString = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The usage part of an event or probe answer, as a reading from `source`; null when unreadable or empty. */
export function parseWorkerUsage(value: unknown, source: "job" | "probe"): UsageReading | null {
  if (!isRecord(value) || value["type"] !== "usage" || !isUsageProvider(value["provider"])) return null;
  const at = readTime(value["at"]);
  if (!at) return null;
  const fiveHour = parseUsageWindow(value["fiveHour"]);
  const weekly = parseUsageWindow(value["weekly"]);
  if (!fiveHour && !weekly) return null;
  return { provider: value["provider"], fiveHour, weekly, at, source };
}

/** One NDJSON line of `GET /jobs/:id/events`; null for anything that is not one of the three event shapes. */
export function parseWorkerEvent(value: unknown): WorkerEvent | null {
  if (!isRecord(value)) return null;
  switch (value["type"]) {
    case "log":
      return typeof value["text"] === "string" ? { type: "log", text: value["text"] } : null;
    case "usage": {
      const reading = parseWorkerUsage(value, "job");
      return reading ? { type: "usage", reading } : null;
    }
    case "done": {
      const state = value["state"];
      if (!FINAL_STATES.includes(state as WorkerFinalState)) return null;
      return { type: "done", state: state as WorkerFinalState, prUrl: optionalString(value["prUrl"]), error: optionalString(value["error"]) };
    }
    default:
      return null;
  }
}

/** The body of `GET /jobs/:id`. Throws AgentWorkerError when it is not that shape. */
export function parseWorkerJobStatus(value: unknown): WorkerJobStatus {
  if (
    !isRecord(value) ||
    typeof value["jobId"] !== "string" ||
    !isAgentName(value["agent"]) ||
    !WORKER_JOB_STATES.includes(value["state"] as WorkerJobState) ||
    typeof value["startedAt"] !== "string"
  ) {
    throw new AgentWorkerError("The agent worker sent a job status gitlib cannot read.");
  }
  return {
    jobId: value["jobId"],
    agent: value["agent"],
    state: value["state"] as WorkerJobState,
    prUrl: optionalString(value["prUrl"]),
    error: optionalString(value["error"]),
    startedAt: value["startedAt"],
    finishedAt: optionalString(value["finishedAt"]),
  };
}

/** The body of `GET /health`. Throws AgentWorkerError when it is not that shape. */
export function parseWorkerHealth(value: unknown): WorkerHealth {
  const loggedIn = (key: string): boolean | null => {
    const part = isRecord(value) ? value[key] : null;
    return isRecord(part) && typeof part["loggedIn"] === "boolean" ? part["loggedIn"] : null;
  };
  const busy = isRecord(value) && isRecord(value["busy"]) ? value["busy"] : null;
  const claude = loggedIn("claude");
  const codex = loggedIn("codex");
  if (claude === null || codex === null || !busy || !["claude", "codex", "local"].every((agent) => typeof busy[agent] === "boolean")) {
    throw new AgentWorkerError("The agent worker sent a health report gitlib cannot read.");
  }
  return {
    claude: { loggedIn: claude },
    codex: { loggedIn: codex },
    busy: { claude: busy["claude"] as boolean, codex: busy["codex"] as boolean, local: busy["local"] as boolean },
  };
}

/**
 * The body of `POST /probe`: `{ usage: <usage event> | null }`, as the worker sends it. A bare usage event is accepted
 * too. Throws AgentWorkerError for anything else.
 */
export function parseProbeResponse(value: unknown): UsageReading | null {
  if (isRecord(value) && "usage" in value) {
    const usage = value["usage"];
    if (usage === null) return null;
    if (isRecord(usage) && usage["type"] === "usage") return parseWorkerUsage(usage, "probe");
  }
  if (isRecord(value) && value["type"] === "usage") return parseWorkerUsage(value, "probe");
  throw new AgentWorkerError("The agent worker sent a probe answer gitlib cannot read.");
}

/** Splits a byte stream into lines and parses each as JSON, skipping blank and unreadable lines. */
export async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = body.getReader();
  const parse = (line: string): { ok: true; value: unknown } | { ok: false } => {
    const text = line.trim();
    if (!text) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false };
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const parsed = parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (parsed.ok) yield parsed.value;
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    const parsed = parse(buffer);
    if (parsed.ok) yield parsed.value;
  } finally {
    reader.releaseLock();
  }
}

export interface WorkerClientOptions {
  fetch?: typeof fetch;
  /** For every request except the event stream, which stays open while the job runs. */
  timeoutMs?: number;
  /** A probe runs a one-turn query, which takes longer than the other calls. */
  probeTimeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 120_000;

/** Why a `fetch` failed, in words: undici hides the useful part (ECONNREFUSED, ENOTFOUND, ...) in `cause`. */
function describeFetchError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string") return cause.code;
  if (typeof cause?.message === "string") return cause.message;
  return error instanceof Error ? error.message : String(error);
}

/** The agent worker's HTTP API, on the Compose network (e.g. `http://agent-worker:8080`). */
export class WorkerClient implements AgentWorker {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly probeTimeoutMs: number;

  constructor(baseUrl: string, options: WorkerClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  }

  async submit(request: WorkerJobRequest, signal?: AbortSignal): Promise<{ jobId: string }> {
    const response = await this.request("POST", "/jobs", { body: request, signal });
    if (response.status === 409) {
      throw new AgentBusyError(`The agent worker says the ${request.agent} agent is busy with another job.`);
    }
    await this.requireOk(response, "refused the job");
    const body = await this.json(response);
    if (!isRecord(body) || typeof body["jobId"] !== "string") throw new AgentWorkerError("The agent worker accepted the job but sent no job id.");
    return { jobId: body["jobId"] };
  }

  async status(jobId: string, signal?: AbortSignal): Promise<WorkerJobStatus | null> {
    const response = await this.request("GET", `/jobs/${encodeURIComponent(jobId)}`, { signal });
    if (response.status === 404) return null;
    await this.requireOk(response, "could not report the job");
    return parseWorkerJobStatus(await this.json(response));
  }

  async *events(jobId: string, signal?: AbortSignal): AsyncGenerator<WorkerEvent> {
    const response = await this.request("GET", `/jobs/${encodeURIComponent(jobId)}/events`, { signal, stream: true });
    if (response.status === 404) throw new AgentWorkerError(`The agent worker does not know job ${jobId}.`);
    await this.requireOk(response, "could not stream the job's events");
    if (!response.body) return;
    for await (const line of readNdjson(response.body)) {
      const event = parseWorkerEvent(line);
      if (event) yield event;
    }
  }

  async cancel(jobId: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.request("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, { signal });
    if (response.status === 404) return false;
    await this.requireOk(response, "could not cancel the job");
    await response.body?.cancel();
    return true;
  }

  async probe(agent: UsageProvider, signal?: AbortSignal): Promise<UsageReading | null> {
    const response = await this.request("POST", "/probe", { body: { agent }, signal, timeoutMs: this.probeTimeoutMs });
    await this.requireOk(response, "could not probe usage");
    return parseProbeResponse(await this.json(response));
  }

  async health(signal?: AbortSignal): Promise<WorkerHealth> {
    const response = await this.request("GET", "/health", { signal });
    await this.requireOk(response, "could not report its health");
    return parseWorkerHealth(await this.json(response));
  }

  private async request(
    method: "GET" | "POST",
    pathname: string,
    options: { body?: unknown; signal?: AbortSignal | undefined; stream?: boolean; timeoutMs?: number },
  ): Promise<Response> {
    // The event stream lasts as long as the job, so only the caller's signal ends it.
    const timeout = options.stream ? null : AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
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
      const why = timeout?.aborted ? `no answer within ${(options.timeoutMs ?? this.timeoutMs) / 1000} seconds` : describeFetchError(error);
      throw new AgentWorkerError(`Could not reach the agent worker (${why}).`, { cause: error });
    }
  }

  private async requireOk(response: Response, what: string): Promise<void> {
    if (response.ok) return;
    let detail = "";
    try {
      const body: unknown = await response.json();
      if (isRecord(body) && typeof body["error"] === "string") detail = `: ${body["error"]}`;
    } catch {
      // No JSON body; the status says enough.
    }
    throw new AgentWorkerError(`The agent worker ${what} (${response.status})${detail}.`);
  }

  private async json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      throw new AgentWorkerError("The agent worker sent a response that is not JSON.", { cause: error });
    }
  }
}
