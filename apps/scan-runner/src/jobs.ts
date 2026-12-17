// The job queue: jobs run one at a time, in the order they arrived. Each gets its own directory under the scratch
// volume, which is deleted when the job ends, however it ends. Results are written to the scratch volume and kept for
// the most recent jobs until the web side fetches them; they do not survive a restart.

import { createReadStream, type ReadStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  CodeJobRequest,
  CodeResult,
  DoneEvent,
  ImageJobRequest,
  ImageResult,
  InfrastructureJobRequest,
  InfrastructureResult,
  JobEvent,
  JobRequest,
  JobResult,
  JobState,
  JobStatus,
  MatchJobRequest,
  MatchResult,
  SbomJobRequest,
  SbomResult,
  SecretsJobRequest,
  SecretsResult,
} from "./contract.js";
import { Stopped } from "./exec.js";

/** What a job handler gets. */
export interface JobContext {
  /** An empty directory of the job's own; deleted when the job ends. */
  jobDir: string;
  /** Fires on cancel and on timeout; tools started with it are killed. */
  signal: AbortSignal;
  log(text: string): void;
}

export interface JobHandlers {
  sbom(request: SbomJobRequest, ctx: JobContext): Promise<SbomResult>;
  match(request: MatchJobRequest, ctx: JobContext): Promise<MatchResult>;
  code(request: CodeJobRequest, ctx: JobContext): Promise<CodeResult>;
  infrastructure(request: InfrastructureJobRequest, ctx: JobContext): Promise<InfrastructureResult>;
  image(request: ImageJobRequest, ctx: JobContext): Promise<ImageResult>;
  secrets(request: SecretsJobRequest, ctx: JobContext): Promise<SecretsResult>;
}

export interface JobQueueOptions {
  handlers: JobHandlers;
  /** Job directories go to `<scratchDir>/jobs/<jobId>`, results to `<scratchDir>/results/<jobId>.json`. */
  scratchDir: string;
  defaultTimeoutSeconds: number;
  /** Jobs waiting beyond the running one; more are refused with 503. */
  maxQueued?: number;
  /** Finished jobs (and their results) kept for GET /jobs/:id. */
  keepFinished?: number;
  /** How long a stopped job's handler gets to wind down before the queue moves on without it. */
  stopGraceMs?: number;
  /** Length of a second for timeouts; shortened in tests. */
  secondMs?: number;
  now?: () => Date;
}

type Listener = (event: JobEvent) => void;
type StopReason = "cancel" | "timeout";

interface Job {
  request: JobRequest;
  state: JobState;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  events: JobEvent[];
  listeners: Set<Listener>;
  abort: AbortController;
  stopReason?: StopReason;
  hasResult: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

export type SubmitResult = { ok: true; jobId: string } | { ok: false; status: 409 | 503; error: string };

export type ResultLookup =
  | { found: false }
  | { found: true; state: JobState; error?: string; open?: () => ReadStream };

const MAX_EVENTS = 2_000;

export class JobQueue {
  private readonly jobs = new Map<string, Job>();
  private readonly waiting: Job[] = [];
  private running: Job | undefined;
  private readonly jobsDir: string;
  private readonly resultsDir: string;
  private readonly maxQueued: number;
  private readonly keepFinished: number;
  private readonly stopGraceMs: number;
  private readonly secondMs: number;
  private readonly now: () => Date;

  constructor(private readonly opts: JobQueueOptions) {
    this.jobsDir = join(opts.scratchDir, "jobs");
    this.resultsDir = join(opts.scratchDir, "results");
    this.maxQueued = opts.maxQueued ?? 100;
    this.keepFinished = opts.keepFinished ?? 100;
    this.stopGraceMs = opts.stopGraceMs ?? 10_000;
    this.secondMs = opts.secondMs ?? 1000;
    this.now = opts.now ?? (() => new Date());
  }

  /** Empties the scratch volume: job directories and results of a previous process are of no use. */
  async init(): Promise<void> {
    for (const dir of [this.jobsDir, this.resultsDir]) {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
  }

  submit(request: JobRequest): SubmitResult {
    if (this.jobs.has(request.jobId)) return { ok: false, status: 409, error: `Job ${request.jobId} already exists` };
    if (this.waiting.length >= this.maxQueued) {
      return { ok: false, status: 503, error: `The queue is full (${this.maxQueued} jobs waiting); try again later` };
    }
    let resolveDone!: () => void;
    const job: Job = {
      request,
      state: "queued",
      queuedAt: this.now().toISOString(),
      events: [],
      listeners: new Set(),
      abort: new AbortController(),
      hasResult: false,
      done: new Promise<void>((resolve) => (resolveDone = resolve)),
      resolveDone: () => resolveDone(),
    };
    this.jobs.set(request.jobId, job);
    this.waiting.push(job);
    void this.prune();
    // On the next tick, so the 202 goes out first.
    setImmediate(() => this.pump());
    return { ok: true, jobId: request.jobId };
  }

  status(jobId: string): JobStatus | undefined {
    const job = this.jobs.get(jobId);
    return job ? toStatus(job) : undefined;
  }

  /** Replays the job's events so far, then follows new ones until `done`. Undefined for an unknown job. */
  subscribe(jobId: string, listener: Listener): (() => void) | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    for (const event of job.events) listener(event);
    if (isFinished(job.state)) return () => {};
    job.listeners.add(listener);
    return () => job.listeners.delete(listener);
  }

  /** The result file of a finished job, for GET /jobs/:id/result. */
  result(jobId: string): ResultLookup {
    const job = this.jobs.get(jobId);
    if (!job) return { found: false };
    const lookup: ResultLookup = { found: true, state: job.state };
    if (job.error) lookup.error = job.error;
    if (job.hasResult) lookup.open = () => createReadStream(this.resultPath(jobId));
    return lookup;
  }

  /** Stops a running job (or drops a queued one), waits until its directory is gone, returns the final status. */
  async cancel(jobId: string): Promise<JobStatus | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (job.state === "queued") {
      this.waiting.splice(this.waiting.indexOf(job), 1);
      this.finish(job, { state: "cancelled", error: "Cancelled" });
    } else if (!isFinished(job.state)) {
      this.stop(job, "cancel");
    }
    await job.done;
    return toStatus(job);
  }

  async cancelAll(): Promise<void> {
    await Promise.all([...this.jobs.keys()].map((id) => this.cancel(id)));
  }

  runningId(): string | null {
    return this.running?.request.jobId ?? null;
  }

  queued(): number {
    return this.waiting.length;
  }

  // ---- lifecycle ----

  private pump(): void {
    if (this.running) return;
    const job = this.waiting.shift();
    if (!job) return;
    this.running = job;
    this.execute(job).finally(() => {
      this.running = undefined;
      this.pump();
    });
  }

  private async execute(job: Job): Promise<void> {
    const { request } = job;
    const signal = job.abort.signal;
    const timeoutSeconds = request.timeoutSeconds ?? this.opts.defaultTimeoutSeconds;
    const jobDir = join(this.jobsDir, request.jobId);
    job.state = "running";
    job.startedAt = this.now().toISOString();
    const timer = setTimeout(() => this.stop(job, "timeout"), timeoutSeconds * this.secondMs);
    timer.unref();
    let outcome: { state: JobState; error?: string };

    try {
      await rm(jobDir, { recursive: true, force: true });
      await mkdir(jobDir, { recursive: true, mode: 0o700 });
      const ctx: JobContext = { jobDir, signal, log: (text) => this.log(job, text) };
      const work: Promise<JobResult> = this.handle(request, ctx);
      const result = await this.untilStopped(work, signal);
      if (signal.aborted) throw new Stopped();
      await writeFile(this.resultPath(request.jobId), JSON.stringify(result), { mode: 0o600 });
      job.hasResult = true;
      outcome = { state: "succeeded" };
    } catch (error) {
      if (signal.aborted && job.stopReason === "cancel") outcome = { state: "cancelled", error: "Cancelled" };
      else if (signal.aborted) outcome = { state: "failed", error: `Timed out after ${timeoutSeconds} seconds` };
      else outcome = { state: "failed", error: describe(error) };
    } finally {
      clearTimeout(timer);
    }

    try {
      await rm(jobDir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      this.log(job, `Could not delete the job's directory: ${describe(error)}`);
    }
    this.finish(job, outcome);
  }

  private handle(request: JobRequest, ctx: JobContext): Promise<JobResult> {
    const { handlers } = this.opts;
    switch (request.type) {
      case "sbom":
        return handlers.sbom(request, ctx);
      case "match":
        return handlers.match(request, ctx);
      case "code":
        return handlers.code(request, ctx);
      case "infrastructure":
        return handlers.infrastructure(request, ctx);
      case "image":
        return handlers.image(request, ctx);
      case "secrets":
        return handlers.secrets(request, ctx);
    }
  }

  /** The handler's result, or, once the job is stopped, a Stopped error after a grace period. */
  private untilStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    const stopped = new Promise<never>((_, reject) => {
      const onAbort = () => setTimeout(() => reject(new Stopped()), this.stopGraceMs).unref();
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => {});
    promise.catch(() => {});
    return Promise.race([promise, stopped]);
  }

  private stop(job: Job, reason: StopReason): void {
    if (job.abort.signal.aborted || isFinished(job.state)) return;
    job.stopReason = reason;
    this.log(job, reason === "cancel" ? "Cancelling" : "Time limit reached");
    job.abort.abort(reason);
  }

  private finish(job: Job, outcome: { state: JobState; error?: string }): void {
    job.state = outcome.state;
    job.finishedAt = this.now().toISOString();
    if (outcome.error) job.error = outcome.error;
    const done: DoneEvent = { type: "done", state: outcome.state };
    if (outcome.error) done.error = outcome.error;
    this.emit(job, done);
    job.listeners.clear();
    job.resolveDone();
  }

  private log(job: Job, text: string): void {
    this.emit(job, { type: "log", text });
  }

  private emit(job: Job, event: JobEvent): void {
    if (job.events.length < MAX_EVENTS || event.type === "done") job.events.push(event);
    for (const listener of job.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must not break the job.
      }
    }
  }

  private resultPath(jobId: string): string {
    return join(this.resultsDir, `${jobId}.json`);
  }

  /** Forgets the oldest finished jobs beyond keepFinished, and deletes their results. */
  private async prune(): Promise<void> {
    const finished = [...this.jobs.values()].filter((job) => isFinished(job.state));
    for (const job of finished.slice(0, Math.max(0, finished.length - this.keepFinished))) {
      this.jobs.delete(job.request.jobId);
      if (job.hasResult) await rm(this.resultPath(job.request.jobId), { force: true }).catch(() => {});
    }
  }
}

function isFinished(state: JobState): boolean {
  return state === "succeeded" || state === "failed" || state === "cancelled";
}

function toStatus(job: Job): JobStatus {
  const status: JobStatus = {
    jobId: job.request.jobId,
    type: job.request.type,
    state: job.state,
    queuedAt: job.queuedAt,
  };
  if (job.startedAt) status.startedAt = job.startedAt;
  if (job.finishedAt) status.finishedAt = job.finishedAt;
  if (job.error) status.error = job.error;
  return status;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
