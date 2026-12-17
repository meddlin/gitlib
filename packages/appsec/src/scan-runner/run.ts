// Running one scanner job from start to result: what the scan scheduler and "Scan now" (E5) build on.

import path from "node:path";
import {
  isSafeRepoPath,
  type CodeJobRequest,
  type CodeResult,
  type DoneEvent,
  type ImageJobRequest,
  type ImageResult,
  type InfrastructureJobRequest,
  type InfrastructureResult,
  type JobRequest,
  type JobResult,
  type MatchJobRequest,
  type MatchResult,
  type SbomJobRequest,
  type SbomResult,
  type SecretsJobRequest,
  type SecretsResult,
} from "./contract.js";
import { ScanJobFailedError, ScanRunnerError, type ScanRunner } from "./client.js";

/** Where the web container mounts GITLIB_REPOS. The runner mounts the same folder (at /repos), read-only. */
export const WEB_REPOS_DIR = "/home/node/git";

/**
 * The folder the runner mounts at /repos, as this process sees it: GITLIB_SCAN_REPOS_DIR, else `WEB_REPOS_DIR`. Only
 * set it when gitlib runs outside its container (development) against a runner that mounts some other folder.
 */
export function scanReposDirFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const raw = env["GITLIB_SCAN_REPOS_DIR"]?.trim();
  if (!raw) return WEB_REPOS_DIR;
  if (!path.posix.isAbsolute(raw)) throw new ScanRunnerError(`GITLIB_SCAN_REPOS_DIR must be an absolute path, like ${WEB_REPOS_DIR}.`);
  return raw;
}

/**
 * A repository's path as the runner names it: relative to the repos folder both containers mount. Null when the
 * repository is not inside `reposDir`, or its path is one the runner refuses (see `isSafeRepoPath`).
 */
export function runnerRepoPath(absolutePath: string, reposDir: string = WEB_REPOS_DIR): string | null {
  const relative = path.posix.relative(path.posix.normalize(reposDir), path.posix.normalize(absolutePath));
  return isSafeRepoPath(relative) ? relative : null;
}

export interface RunScanJobOptions {
  signal?: AbortSignal;
  /** Each line the runner logs for the job, as it happens. */
  onLog?: (text: string) => void;
  /** How often to follow the job's events again when the stream ends before `done` (a dropped connection). */
  maxReconnects?: number;
}

const DEFAULT_RECONNECTS = 3;
const CANCEL_TIMEOUT_MS = 5_000;

/**
 * Hands a job to the runner, follows it to the end and returns its result. Throws ScanJobFailedError when the job
 * fails or is cancelled, and ScanRunnerError when the runner cannot be reached or loses the job. When `signal` aborts,
 * the job is cancelled on the runner (best effort) and the abort is rethrown.
 */
export async function runScanJob(runner: ScanRunner, request: SbomJobRequest, options?: RunScanJobOptions): Promise<SbomResult>;
export async function runScanJob(runner: ScanRunner, request: MatchJobRequest, options?: RunScanJobOptions): Promise<MatchResult>;
export async function runScanJob(runner: ScanRunner, request: CodeJobRequest, options?: RunScanJobOptions): Promise<CodeResult>;
export async function runScanJob(runner: ScanRunner, request: InfrastructureJobRequest, options?: RunScanJobOptions): Promise<InfrastructureResult>;
export async function runScanJob(runner: ScanRunner, request: ImageJobRequest, options?: RunScanJobOptions): Promise<ImageResult>;
export async function runScanJob(runner: ScanRunner, request: SecretsJobRequest, options?: RunScanJobOptions): Promise<SecretsResult>;
export async function runScanJob(runner: ScanRunner, request: JobRequest, options?: RunScanJobOptions): Promise<JobResult>;
export async function runScanJob(runner: ScanRunner, request: JobRequest, options: RunScanJobOptions = {}): Promise<JobResult> {
  const { signal, onLog } = options;
  const { jobId } = request;
  try {
    // Inside the try: an abort while the request is in flight may still leave the job on the runner.
    await runner.submit(request, signal);
    const done = await followToDone(runner, jobId, options);
    if (done.state !== "succeeded") throw new ScanJobFailedError(jobId, done.state, done.error ?? null);
    const result = await runner.result(jobId, signal);
    if (!result) throw new ScanRunnerError(`The scan runner finished job ${jobId} but no longer has its result (did it restart?).`);
    if (result.type !== request.type) throw new ScanRunnerError(`The scan runner sent a ${result.type} result for ${request.type} job ${jobId}.`);
    return result;
  } catch (error) {
    if (signal?.aborted) {
      onLog?.("Cancelling the job on the scan runner.");
      await runner.cancel(jobId, AbortSignal.timeout(CANCEL_TIMEOUT_MS)).catch(() => null);
    }
    throw error;
  }
}

/** Follows the job's events until `done`, reconnecting when the stream ends early and the job is still going. */
async function followToDone(runner: ScanRunner, jobId: string, options: RunScanJobOptions): Promise<DoneEvent> {
  const { signal, onLog } = options;
  const reconnects = options.maxReconnects ?? DEFAULT_RECONNECTS;
  // Each connection replays the job's events from the start; skip the log lines already passed on.
  let seen = 0;
  for (let attempt = 0; ; attempt++) {
    let index = 0;
    for await (const event of runner.events(jobId, signal)) {
      if (event.type === "done") return event;
      if (index++ >= seen) {
        seen = index;
        onLog?.(event.text);
      }
    }
    signal?.throwIfAborted();
    const status = await runner.status(jobId, signal);
    if (!status) throw new ScanRunnerError(`The scan runner no longer knows job ${jobId} (did it restart?).`);
    if (status.state !== "queued" && status.state !== "running") {
      return status.error ? { type: "done", state: status.state, error: status.error } : { type: "done", state: status.state };
    }
    if (attempt >= reconnects) throw new ScanRunnerError(`Lost the event stream of job ${jobId} on the scan runner ${attempt + 1} times; it is still ${status.state}.`);
  }
}
