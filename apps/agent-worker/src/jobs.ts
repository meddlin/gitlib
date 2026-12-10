// One job's lifecycle, and the bookkeeping for all of them: clone, branch, run the agent, push, open a draft PR,
// delete the clone. At most one job per agent at a time.

import { join } from "node:path";
import {
  AGENTS,
  branchFor,
  type Agent,
  type DoneEvent,
  type JobEvent,
  type JobRequest,
  type JobState,
  type JobStatus,
  type ProbeAgent,
  type UsageEvent,
} from "./contract.js";
import { agentEnv, redact, type Env } from "./env.js";
import { readAgentFile } from "./files.js";
import type { CloneResult, GitOps } from "./git.js";
import { buildTask } from "./playbook.js";
import type { Runner } from "./runners/types.js";
import type { AgentSandbox, AgentUser } from "./sandbox.js";

export interface JobManagerDeps {
  runners: Record<Agent, Runner>;
  git: GitOps;
  /** Which user each agent runs as, and the job directory's ownership (see sandbox.ts). */
  sandbox: AgentSandbox;
  /** Where clones go: `<scratchDir>/<jobId>/work/repo`. */
  scratchDir: string;
  playbook: string;
  /** The token the worker pushes with. Only checked for presence here and redacted from messages. */
  githubToken: string | undefined;
  /** The worker's environment; the agent gets an allowlisted copy of it. */
  baseEnv: NodeJS.ProcessEnv;
  now?: () => Date;
  /** How long a stopped agent gets to exit before the worker cleans up without it. */
  stopGraceMs?: number;
  /** Finished jobs kept for GET /jobs/:id. */
  keepFinished?: number;
  probeTimeoutMs?: number;
  /** Length of a minute for `limits.timeoutMinutes`; shortened in tests. */
  minuteMs?: number;
}

type Listener = (event: JobEvent) => void;
type StopReason = "cancel" | "timeout";

interface Job {
  request: JobRequest;
  state: JobState;
  startedAt: string;
  finishedAt?: string;
  prUrl?: string;
  error?: string;
  events: JobEvent[];
  listeners: Set<Listener>;
  abort: AbortController;
  stopReason?: StopReason;
  done: Promise<void>;
}

export type StartResult = { ok: true; jobId: string } | { ok: false; status: 409; error: string };

const MAX_EVENTS = 5_000;
const PR_BODY_LIMIT = 60_000;

export class JobManager {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Map<Agent, string>();
  private readonly latestUsage = new Map<ProbeAgent, UsageEvent>();
  private readonly now: () => Date;
  private readonly stopGraceMs: number;
  private readonly keepFinished: number;
  private readonly probeTimeoutMs: number;
  private readonly minuteMs: number;

  constructor(private readonly deps: JobManagerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.stopGraceMs = deps.stopGraceMs ?? 15_000;
    this.keepFinished = deps.keepFinished ?? 200;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? 120_000;
    this.minuteMs = deps.minuteMs ?? 60_000;
  }

  start(request: JobRequest): StartResult {
    if (this.jobs.has(request.jobId)) return { ok: false, status: 409, error: `Job ${request.jobId} already exists` };
    const runningId = this.running.get(request.agent);
    if (runningId) {
      return { ok: false, status: 409, error: `A ${request.agent} job is already running (${runningId})` };
    }
    let resolveDone!: () => void;
    const job: Job = {
      request,
      state: "queued",
      startedAt: this.now().toISOString(),
      events: [],
      listeners: new Set(),
      abort: new AbortController(),
      done: new Promise<void>((resolve) => (resolveDone = resolve)),
    };
    this.jobs.set(request.jobId, job);
    this.running.set(request.agent, request.jobId);
    this.prune();
    // Started on the next tick so the 202 goes out first.
    setImmediate(() => {
      this.execute(job).finally(resolveDone);
    });
    return { ok: true, jobId: request.jobId };
  }

  status(jobId: string): JobStatus | undefined {
    const job = this.jobs.get(jobId);
    return job ? toStatus(job) : undefined;
  }

  /**
   * Replays the job's events so far, then follows new ones until `done`. Returns an unsubscribe function, or
   * undefined for an unknown job.
   */
  subscribe(jobId: string, listener: Listener): (() => void) | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    for (const event of job.events) listener(event);
    if (isFinished(job.state)) return () => {};
    job.listeners.add(listener);
    return () => job.listeners.delete(listener);
  }

  /** Stops the job's agent, waits until its clone is deleted, and returns the final status. */
  async cancel(jobId: string): Promise<JobStatus | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (!isFinished(job.state)) this.stop(job, "cancel");
    await job.done;
    return toStatus(job);
  }

  busy(): Record<Agent, boolean> {
    return Object.fromEntries(AGENTS.map((agent) => [agent, this.running.has(agent)])) as Record<Agent, boolean>;
  }

  /** The newest usage reading: from the running job when there is one, otherwise from a one-turn probe. */
  async probe(agent: ProbeAgent): Promise<UsageEvent | null> {
    const runningId = this.running.get(agent);
    const fromJob = this.latestUsage.get(agent);
    if (runningId && fromJob) return fromJob;
    const runner = this.deps.runners[agent];
    if (!runner.probe) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
    try {
      const user = this.deps.sandbox.user(agent);
      const usage = await runner.probe({
        env: this.envFor(user),
        signal: controller.signal,
        ...(user ? { user } : {}),
      });
      if (usage) this.latestUsage.set(agent, usage);
      return usage;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async loggedIn(agent: ProbeAgent): Promise<boolean> {
    const runner = this.deps.runners[agent];
    if (!runner.loggedIn) return false;
    try {
      const user = this.deps.sandbox.user(agent);
      return await runner.loggedIn(this.envFor(user), user);
    } catch {
      return false;
    }
  }

  /** Cancels every unfinished job, for shutdown. */
  async cancelAll(): Promise<void> {
    await Promise.all([...this.jobs.keys()].map((id) => this.cancel(id)));
  }

  // ---- lifecycle ----

  private async execute(job: Job): Promise<void> {
    const { request } = job;
    const { git, sandbox } = this.deps;
    const signal = job.abort.signal;
    const jobDir = join(this.deps.scratchDir, request.jobId);
    const workDir = join(jobDir, "work");
    const repoDir = join(workDir, "repo");
    const bareDir = join(jobDir, "push.git");
    const summaryPath = join(workDir, "pr-summary.md");
    const branch = branchFor(request.agent, request.issue.number);
    const user = sandbox.user(request.agent);
    const timer = setTimeout(() => this.stop(job, "timeout"), request.limits.timeoutMinutes * this.minuteMs);
    timer.unref?.();
    let result: { state: JobState; prUrl?: string; error?: string };

    try {
      if (signal.aborted) throw new Stopped();
      job.state = "running";
      if (!this.deps.githubToken) throw new Error("GITLIB_AGENT_GITHUB_TOKEN is not set in the agent worker");

      this.log(job, `Cloning ${request.repo.owner}/${request.repo.name} and creating ${branch}`);
      await sandbox.prepare(jobDir, workDir);
      const clone: CloneResult = await git.clone({ repo: request.repo, dir: repoDir, branch, agent: request.agent, signal });
      if (user) await sandbox.handOver(workDir, user);
      if (signal.aborted) throw new Stopped();

      this.log(job, `Running the ${request.agent} agent${user ? ` as ${user.name}` : ""}`);
      const runner = this.deps.runners[request.agent];
      const runInput = {
        cwd: repoDir,
        playbook: this.deps.playbook,
        task: buildTask(request, summaryPath),
        maxTurns: request.limits.maxTurns,
        env: this.envFor(user),
        signal,
        log: (text: string) => this.log(job, text),
        usage: (event: UsageEvent) => this.usage(job, event),
        ...(user ? { user } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.ollamaHost ? { ollamaHost: request.ollamaHost } : {}),
      };
      const outcome = await this.untilStopped(runner.run(runInput), signal);
      // Whatever the agent left running (a server, a watcher, something meant to tamper with the push) goes now,
      // before the worker reads anything the agent wrote.
      if (user) await sandbox.killAll(user);
      if (signal.aborted) throw new Stopped();
      if (!outcome.ok) throw new Error(outcome.error);

      const ahead = await git.collect({ from: repoDir, bare: bareDir, branch, clone, user, signal });
      if (ahead === 0) throw new Error("The agent finished without committing anything");

      const summary = (await readAgentFile(summaryPath, PR_BODY_LIMIT * 4)) ?? "";
      const { title, body } = pullRequestText(request, this.clean(summary));
      this.log(job, `Pushing ${ahead} commit${ahead === 1 ? "" : "s"} to ${branch}`);
      await git.push({ repo: request.repo, bare: bareDir, branch, signal });
      if (signal.aborted) throw new Stopped();
      const prUrl = await git.openDraftPr({ repo: request.repo, branch, title, body, signal });
      this.log(job, `Opened draft PR ${prUrl}`);
      result = { state: "succeeded", prUrl };
    } catch (error) {
      if (signal.aborted && job.stopReason === "cancel") result = { state: "cancelled", error: "Cancelled" };
      else if (signal.aborted) {
        result = { state: "failed", error: `Timed out after ${request.limits.timeoutMinutes} minutes` };
      } else result = { state: "failed", error: this.clean(error instanceof Error ? error.message : String(error)) };
    } finally {
      clearTimeout(timer);
    }

    if (user) {
      try {
        await sandbox.killAll(user);
      } catch (error) {
        this.log(job, `Could not stop the agent's processes: ${this.clean(String(error))}`);
      }
    }
    try {
      await git.remove(jobDir);
    } catch (error) {
      this.log(job, `Could not delete the clone: ${this.clean(String(error))}`);
    }
    this.finish(job, result);
  }

  /** The agent's environment: the allowlisted part of the worker's, with the agent user's own HOME and name. */
  private envFor(user: AgentUser | undefined): Env {
    if (!user) return agentEnv(this.deps.baseEnv);
    return agentEnv(this.deps.baseEnv, { HOME: user.home, USER: user.name, LOGNAME: user.name });
  }

  /** The runner's outcome, or, once the job is stopped, whatever it has after a grace period. */
  private untilStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    const stopped = new Promise<never>((_, reject) => {
      const onAbort = () => setTimeout(() => reject(new Stopped()), this.stopGraceMs).unref?.();
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => {});
    return Promise.race([promise, stopped]);
  }

  private stop(job: Job, reason: StopReason): void {
    if (job.abort.signal.aborted) return;
    job.stopReason = reason;
    this.log(job, reason === "cancel" ? "Cancelling" : `Time limit of ${job.request.limits.timeoutMinutes} minutes reached`);
    job.abort.abort(reason);
  }

  private finish(job: Job, result: { state: JobState; prUrl?: string; error?: string }): void {
    job.state = result.state;
    job.finishedAt = this.now().toISOString();
    if (result.prUrl) job.prUrl = result.prUrl;
    if (result.error) job.error = result.error;
    if (this.running.get(job.request.agent) === job.request.jobId) this.running.delete(job.request.agent);
    const done: DoneEvent = { type: "done", state: result.state };
    if (result.prUrl) done.prUrl = result.prUrl;
    if (result.error) done.error = result.error;
    this.emit(job, done);
    job.listeners.clear();
  }

  private log(job: Job, text: string): void {
    this.emit(job, { type: "log", text: this.clean(text) });
  }

  private usage(job: Job, event: UsageEvent): void {
    this.latestUsage.set(event.provider, event);
    this.emit(job, event);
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

  private clean(text: string): string {
    return redact(text, [this.deps.githubToken]);
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((job) => isFinished(job.state));
    for (const job of finished.slice(0, Math.max(0, finished.length - this.keepFinished))) {
      this.jobs.delete(job.request.jobId);
    }
  }
}

class Stopped extends Error {
  constructor() {
    super("Stopped");
  }
}

function isFinished(state: JobState): boolean {
  return state === "succeeded" || state === "failed" || state === "cancelled";
}

function toStatus(job: Job): JobStatus {
  const status: JobStatus = {
    jobId: job.request.jobId,
    agent: job.request.agent,
    state: job.state,
    startedAt: job.startedAt,
  };
  if (job.prUrl) status.prUrl = job.prUrl;
  if (job.error) status.error = job.error;
  if (job.finishedAt) status.finishedAt = job.finishedAt;
  return status;
}

/** Title from the summary's first `# ` heading, falling back to the issue; the body always links the issue. */
export function pullRequestText(request: JobRequest, summary: string): { title: string; body: string } {
  const lines = summary.replace(/\r\n/g, "\n").trim().split("\n");
  const heading = lines[0]?.match(/^#\s+(.+)$/)?.[1]?.trim();
  const title = (heading || `Fix #${request.issue.number}: ${request.issue.title}`).slice(0, 200);
  const rest = (heading ? lines.slice(1) : lines).join("\n").trim();
  const description = rest || "The agent did not write a summary.";
  const footer = `\n\n---\nCloses #${request.issue.number}\n\nOpened as a draft by gitlib's \`${request.agent}\` agent. Review it before marking it ready.`;
  const body = description.slice(0, PR_BODY_LIMIT - footer.length) + footer;
  return { title, body };
}
