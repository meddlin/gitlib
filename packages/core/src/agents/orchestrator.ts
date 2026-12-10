import { isGitLibError } from "../errors.js";
import { issueKey, pickIssue, resolveTrustedLabelers } from "./picking.js";
import type { AgentPassOutcome, AgentPassSummary, AgentStore, FinalJobState, StopReason, StoredAgentJob } from "./store.js";
import {
  AGENT_LABEL_SPECS,
  AGENT_NAMES,
  AgentJobError,
  AgentWorkerError,
  STATUS_LABELS,
  repoSlug,
  type AgentIssue,
  type AgentIssueBackend,
  type AgentName,
  type AgentRepoRef,
  type AgentSettings,
  type JobTrigger,
  type UsageProvider,
} from "./types.js";
import { mayStartAutomatic, mustStopAutomatic, type UsageReading } from "./usage.js";
import type { AgentWorker, WorkerEvent, WorkerFinalState, WorkerJobRequest } from "./worker-client.js";

/** How many times a dropped event stream is reopened before the job is left for `reconcile` to pick up. */
export const MAX_STREAM_RECONNECTS = 5;
export const STREAM_RECONNECT_DELAY_MS = 5_000;
/** gitlib's own timeout is the worker's plus this, so the worker normally reports the timeout itself. */
export const JOB_TIMEOUT_GRACE_MS = 10 * 60_000;
/** A job still `starting` after this long never reached the worker (the process died mid-start). */
export const STARTING_TIMEOUT_MS = 5 * 60_000;
const OLLAMA_TIMEOUT_MS = 5_000;
/** Longest worker error quoted in an issue comment. */
const MAX_COMMENT_ERROR = 1_000;

const AGENT_TITLES: Readonly<Record<AgentName, string>> = { claude: "Claude", codex: "Codex", local: "The local agent" };

export type GateResult = { ok: true; reading: UsageReading | null } | { ok: false; message: string; reading: UsageReading | null };

export interface AgentOrchestratorOptions {
  store: AgentStore;
  backend: AgentIssueBackend;
  worker: AgentWorker;
  /** Read on every use, so a settings change applies at once. */
  settings: () => AgentSettings;
  /** The GitHub repositories gitlib knows, for the scheduler to look through. */
  repos: () => Promise<AgentRepoRef[]> | AgentRepoRef[];
  now?: () => Date;
  /** Whether the local agent's Ollama answers. Default: `GET {host}/api/version`. */
  checkOllama?: (host: string, signal?: AbortSignal) => Promise<boolean>;
  /** Every event of every followed job, for a live view. Must not throw. */
  onEvent?: (jobId: string, event: WorkerEvent) => void;
  sleep?: (ms: number) => Promise<void>;
  reconnectDelayMs?: number;
}

/** `GET {host}/api/version` answers 2xx within a few seconds. */
export async function ollamaAnswers(host: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!host.trim()) return false;
  try {
    const timeout = AbortSignal.timeout(OLLAMA_TIMEOUT_MS);
    const response = await fetchImpl(`${host.replace(/\/+$/, "")}/api/version`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const truncate = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const parseRepo = (slug: string): AgentRepoRef => {
  const [owner = "", name = ""] = slug.split("/");
  return { owner, name };
};

/**
 * Hands issues to the worker and sees each job through: labels, usage readings, stopping at the limit, the closing
 * comment. Holds no state that matters across a restart beyond which jobs it is following; everything else is in
 * `AgentStore`, and `reconcile` picks up jobs another process (or a previous run of this one) started.
 */
export class AgentOrchestrator {
  private readonly followers = new Map<string, { controller: AbortController; done: Promise<StoredAgentJob | null> }>();
  /** Jobs between `createJob` and the worker's answer in this process. */
  private readonly starting = new Set<string>();
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly reconnectDelayMs: number;
  private readonly checkOllama: (host: string, signal?: AbortSignal) => Promise<boolean>;

  constructor(private readonly options: AgentOrchestratorOptions) {
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.reconnectDelayMs = options.reconnectDelayMs ?? STREAM_RECONNECT_DELAY_MS;
    this.checkOllama = options.checkOllama ?? ((host, signal) => ollamaAnswers(host, signal));
  }

  private get store(): AgentStore {
    return this.options.store;
  }

  private get backend(): AgentIssueBackend {
    return this.options.backend;
  }

  private get worker(): AgentWorker {
    return this.options.worker;
  }

  // ---- usage ----

  /** Stores a reading (from the Mac, a job or a probe) and stops any automatic job it puts over the limit. */
  async recordUsage(reading: UsageReading): Promise<UsageReading> {
    const merged = this.store.saveReading(reading);
    const settings = this.options.settings();
    const decision = mustStopAutomatic(merged, this.now(), settings);
    if (decision.stop) {
      const over = this.store.activeJobs().filter((job) => job.agent === merged.provider && job.trigger === "schedule");
      for (const job of over) await this.stopJob(job, "usage-limit", decision.message);
    }
    return merged;
  }

  /** The stored reading, refreshed with a probe first when it is missing or stale and `refresh` is set. */
  async usageFor(provider: UsageProvider, options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<UsageReading | null> {
    const reading = this.store.latestReading(provider);
    if (!options.refresh) return reading;
    const decision = mayStartAutomatic(reading, this.now(), this.options.settings());
    if (decision.start || !decision.probe) return reading;
    return (await this.probe(provider, options.signal)) ?? reading;
  }

  private async probe(provider: UsageProvider, signal?: AbortSignal): Promise<UsageReading | null> {
    try {
      const fresh = await this.worker.probe(provider, signal);
      return fresh ? await this.recordUsage(fresh) : null;
    } catch (error) {
      if (signal?.aborted || !isGitLibError(error)) throw error;
      return null;
    }
  }

  /**
   * May an automatic job for `agent` start now? Claude and Codex: both windows below the threshold, probing first
   * when the reading is missing or old. Local: Ollama answers. A manual send never asks.
   */
  async checkGate(agent: AgentName, signal?: AbortSignal): Promise<GateResult> {
    const settings = this.options.settings();
    if (agent === "local") {
      if (!settings.local.host.trim()) return { ok: false, message: "No Ollama host is set for the local agent.", reading: null };
      return (await this.checkOllama(settings.local.host, signal))
        ? { ok: true, reading: null }
        : { ok: false, message: `Ollama at ${settings.local.host} does not answer.`, reading: null };
    }
    let reading = this.store.latestReading(agent);
    let decision = mayStartAutomatic(reading, this.now(), settings);
    if (!decision.start && decision.probe) {
      reading = (await this.probe(agent, signal)) ?? reading;
      decision = mayStartAutomatic(reading, this.now(), settings);
      if (!decision.start && decision.probe) {
        return { ok: false, message: `${decision.message} A probe could not refresh it, so no automatic job starts.`, reading };
      }
    }
    return decision.start ? { ok: true, reading } : { ok: false, message: decision.message, reading };
  }

  // ---- starting ----

  /** The "Send to …" button: starts a job at once, with no usage gate and no label trust (the owner is asking). */
  async sendByHand(input: { repo: AgentRepoRef; issueNumber: number; agent: AgentName; signal?: AbortSignal }): Promise<StoredAgentJob> {
    this.requireEnabled(input.agent);
    const issue = await this.backend.fetchIssue(input.repo, input.issueNumber, input.signal);
    if (!issue) throw new AgentJobError(`${repoSlug(input.repo)}#${input.issueNumber} is not an issue gitlib can see.`);
    const usage = input.agent === "local" ? null : this.store.latestReading(input.agent);
    return this.startJob({ issue, agent: input.agent, trigger: "manual", usageAtStart: usage, signal: input.signal });
  }

  /**
   * Records the job, labels the issue `agent:working`, and hands it to the worker; then follows it in the background.
   * When the hand-over fails nothing ran, so the job is recorded as failed without `agent:failed` and the error is
   * thrown for the caller.
   */
  async startJob(input: {
    issue: AgentIssue;
    agent: AgentName;
    trigger: JobTrigger;
    usageAtStart: UsageReading | null;
    signal?: AbortSignal;
  }): Promise<StoredAgentJob> {
    const { issue, agent, signal } = input;
    this.requireEnabled(agent);
    const settings = this.options.settings();
    const repoInfo = await this.backend.fetchRepo(issue.repo, signal);
    const job = this.store.createJob(
      {
        repo: issue.repo,
        issueNumber: issue.number,
        issueTitle: issue.title,
        issueUrl: issue.url,
        agent,
        trigger: input.trigger,
        usageAtStart: input.usageAtStart,
      },
      this.now(),
    );
    this.starting.add(job.id);
    try {
      try {
        await this.backend.ensureLabels(issue.repo, AGENT_LABEL_SPECS, signal);
        await this.backend.addLabels(issue.repo, issue.number, [STATUS_LABELS.working], signal);
        // A new attempt replaces the outcome of an earlier one.
        for (const old of [STATUS_LABELS.failed, STATUS_LABELS.prOpen]) {
          if (issue.labels.some((label) => label.toLowerCase() === old)) await this.backend.removeLabel(issue.repo, issue.number, old, signal);
        }
      } catch (error) {
        this.store.finishJob(job.id, { state: "failed", error: `Could not label the issue: ${messageOf(error)}` }, this.now());
        await this.removeWorkingLabel(job.id, issue.repo, issue.number);
        throw error;
      }

      const request: WorkerJobRequest = {
        jobId: job.id,
        agent,
        repo: { owner: repoInfo.owner, name: repoInfo.name, cloneUrl: repoInfo.cloneUrl, defaultBranch: repoInfo.defaultBranch },
        issue: { number: issue.number, title: issue.title, body: issue.body, url: issue.url },
        limits: { maxTurns: settings.maxTurns, timeoutMinutes: settings.jobTimeoutMinutes },
      };
      const model = settings[agent].model.trim();
      if (model) request.model = model;
      if (agent === "local") request.ollamaHost = settings.local.host;

      try {
        await this.worker.submit(request, signal);
      } catch (error) {
        this.store.finishJob(job.id, { state: "failed", error: `The worker did not take the job: ${messageOf(error)}` }, this.now());
        await this.removeWorkingLabel(job.id, issue.repo, issue.number);
        throw error;
      }

      const running = this.store.markRunning(job.id, this.now());
      if (running?.state !== "running") {
        // `cancelAll` ran while the worker was being asked: the worker has a job gitlib no longer wants.
        await this.worker.cancel(job.id).catch(() => false);
        return running ?? job;
      }
      void this.follow(job.id);
      return running;
    } finally {
      this.starting.delete(job.id);
    }
  }

  private requireEnabled(agent: AgentName): void {
    const settings = this.options.settings();
    if (!settings.enabled) throw new AgentJobError("Agents are turned off.");
    if (!settings[agent].enabled) throw new AgentJobError(`The ${agent} agent is turned off.`);
  }

  // ---- following ----

  isFollowing(jobId: string): boolean {
    return this.followers.has(jobId);
  }

  /** Resolves when every job this process follows has stopped being followed. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.followers.size > 0) await Promise.all([...this.followers.values()].map((follower) => follower.done));
  }

  /**
   * Reads the job's events until it ends, storing usage and stopping it at the limit; then sets labels and comments.
   * A dropped stream is reopened a few times; after that the job is left `running` for `reconcile`. Calling it for a
   * job already followed returns the same promise.
   */
  follow(jobId: string): Promise<StoredAgentJob | null> {
    const existing = this.followers.get(jobId);
    if (existing) return existing.done;
    const controller = new AbortController();
    const done = this.followLoop(jobId, controller.signal)
      .catch((error: unknown) => {
        // A bug, not a worker problem; the job stays `running` for `reconcile`, and the process does not crash.
        console.warn(`Following agent job ${jobId} failed:`, error);
        return this.store.getJob(jobId);
      })
      .finally(() => this.followers.delete(jobId));
    this.followers.set(jobId, { controller, done });
    return done;
  }

  private async followLoop(jobId: string, signal: AbortSignal): Promise<StoredAgentJob | null> {
    for (let attempt = 0; attempt <= MAX_STREAM_RECONNECTS; attempt++) {
      if (attempt > 0) await this.sleep(this.reconnectDelayMs);
      if (signal.aborted) return this.store.getJob(jobId);
      try {
        for await (const event of this.worker.events(jobId, signal)) {
          this.options.onEvent?.(jobId, event);
          if (event.type === "usage") await this.recordUsage(event.reading);
          if (event.type === "done") return await this.finish(jobId, event);
        }
        // The stream closed without `done`: ask for the job's state instead.
        const status = await this.worker.status(jobId, signal);
        if (!status) return await this.finish(jobId, { state: "failed", prUrl: null, error: "The agent worker no longer knows this job." });
        if (status.state === "succeeded" || status.state === "failed" || status.state === "cancelled") {
          return await this.finish(jobId, { state: status.state, prUrl: status.prUrl, error: status.error });
        }
      } catch (error) {
        if (signal.aborted) return this.store.getJob(jobId);
        if (!isGitLibError(error)) throw error;
      }
      const job = this.store.getJob(jobId);
      if (!job || job.state !== "running") return job;
    }
    return this.store.getJob(jobId);
  }

  /**
   * Ends a job once, from the worker's final state. A `cancelled` job means what gitlib asked for when it stopped it:
   * at the usage limit or the timeout it failed; for a re-queue the issue goes back in the queue; with no reason on
   * record, the worker cancelled it on its own, which counts as a failure.
   */
  async finish(jobId: string, outcome: { state: WorkerFinalState; prUrl: string | null; error: string | null }): Promise<StoredAgentJob | null> {
    const current = this.store.getJob(jobId);
    if (!current) return null;
    let state: FinalJobState;
    let error: string | null | undefined;
    if (outcome.state === "succeeded" && outcome.prUrl) {
      state = "succeeded";
      error = null;
    } else if (outcome.state === "succeeded") {
      state = "failed";
      error = "The agent finished without opening a pull request.";
    } else if (outcome.state === "failed") {
      state = current.stopReason && current.stopReason !== "requeue" ? "stopped" : "failed";
      error = current.stopReason && current.stopReason !== "requeue" ? undefined : (outcome.error ?? "The job failed without saying why.");
    } else if (current.stopReason === "requeue") {
      state = "cancelled";
      error = null;
    } else if (current.stopReason) {
      state = "stopped";
      error = undefined;
    } else {
      state = "failed";
      error = outcome.error ?? "The agent worker cancelled the job.";
    }

    const { job, transitioned } = this.store.finishJob(jobId, { state, prUrl: outcome.prUrl, error }, this.now());
    if (transitioned && job) await this.applyOutcome(job);
    return job;
  }

  /** Labels and the closing comment. A failure here is recorded on the job; the job's own outcome stands. */
  private async applyOutcome(job: StoredAgentJob): Promise<void> {
    const repo = parseRepo(job.repo);
    const who = AGENT_TITLES[job.agent];
    try {
      await this.backend.removeLabel(repo, job.issueNumber, STATUS_LABELS.working);
      if (job.state === "succeeded") {
        await this.backend.addLabels(repo, job.issueNumber, [STATUS_LABELS.prOpen]);
        await this.backend.comment(repo, job.issueNumber, `${who} opened a draft pull request for this issue: ${job.prUrl}\n\n_Sent by gitlib._`);
      } else if (job.state === "failed" || job.state === "stopped") {
        await this.backend.addLabels(repo, job.issueNumber, [STATUS_LABELS.failed]);
        const why = truncate(job.error ?? "The job failed.", MAX_COMMENT_ERROR);
        await this.backend.comment(
          repo,
          job.issueNumber,
          `${who} could not finish this issue.\n\n${why}\n\nRemove the \`${STATUS_LABELS.failed}\` label to put it back in the queue.\n\n_Sent by gitlib._`,
        );
      }
      // `cancelled`: back in the queue. The opt-in label stays, and there is nothing to say on the issue.
    } catch (error) {
      if (!isGitLibError(error)) throw error;
      this.store.setLabelError(job.id, error.message, this.now());
    }
  }

  private async removeWorkingLabel(jobId: string, repo: AgentRepoRef, number: number): Promise<void> {
    try {
      await this.backend.removeLabel(repo, number, STATUS_LABELS.working);
    } catch (error) {
      if (!isGitLibError(error)) throw error;
      this.store.setLabelError(jobId, error.message, this.now());
    }
  }

  // ---- stopping ----

  /** Asks the worker to stop a job and records why; the job ends when the worker reports it (or at once if it cannot). */
  private async stopJob(job: StoredAgentJob, reason: StopReason, message: string | null): Promise<void> {
    if (!this.store.requestStop(job.id, reason, message, this.now())) return;
    let cancelled = false;
    try {
      cancelled = await this.worker.cancel(job.id);
    } catch (error) {
      if (!isGitLibError(error)) throw error;
    }
    // Nobody will hear the worker's `done`, or the worker does not know the job: end it here.
    if (!cancelled || !this.followers.has(job.id)) await this.finish(job.id, { state: "cancelled", prUrl: null, error: null });
  }

  /**
   * Turning AI off: cancels every active job and puts its issue back in the queue (`agent:working` comes off, the
   * opt-in label stays). Returns the jobs as they ended.
   */
  async cancelAll(): Promise<StoredAgentJob[]> {
    const ended: StoredAgentJob[] = [];
    for (const job of this.store.activeJobs()) {
      this.store.requestStop(job.id, "requeue", null, this.now());
      this.followers.get(job.id)?.controller.abort();
      try {
        await this.worker.cancel(job.id);
      } catch (error) {
        if (!isGitLibError(error)) throw error;
      }
      const finished = await this.finish(job.id, { state: "cancelled", prUrl: null, error: null });
      if (finished) ended.push(finished);
    }
    return ended;
  }

  /**
   * Looks after jobs nobody in this process is watching: follows running ones again (after a restart), ends ones the
   * worker forgot or that never reached it, and stops ones past their timeout.
   */
  async reconcile(signal?: AbortSignal): Promise<void> {
    const settings = this.options.settings();
    const now = this.now();
    for (const job of this.store.activeJobs()) {
      if (job.state === "starting") {
        if (!this.starting.has(job.id) && now.getTime() - Date.parse(job.createdAt) > STARTING_TIMEOUT_MS) {
          await this.finish(job.id, { state: "failed", prUrl: null, error: "The job never reached the agent worker." });
        }
        continue;
      }
      const limitMs = settings.jobTimeoutMinutes * 60_000 + JOB_TIMEOUT_GRACE_MS;
      if (job.startedAt && now.getTime() - Date.parse(job.startedAt) > limitMs) {
        await this.stopJob(job, "timeout", `Stopped after ${settings.jobTimeoutMinutes} minutes, the job timeout.`);
        continue;
      }
      if (!this.followers.has(job.id)) {
        try {
          const status = await this.worker.status(job.id, signal);
          if (!status) {
            await this.finish(job.id, { state: "failed", prUrl: null, error: "The agent worker no longer knows this job." });
            continue;
          }
          if (status.state === "succeeded" || status.state === "failed" || status.state === "cancelled") {
            await this.finish(job.id, { state: status.state, prUrl: status.prUrl, error: status.error });
            continue;
          }
        } catch (error) {
          if (!isGitLibError(error)) throw error;
          continue; // The worker is unreachable; try again next time.
        }
        void this.follow(job.id);
      }
    }
  }

  // ---- the scheduler's pass ----

  /**
   * One scheduled look for work: for each enabled agent with no job running, the oldest trusted opted-in issue, the
   * usage gate, and one job. Throws only when nothing could be done at all (the worker or GitHub unreachable).
   */
  async runPass(signal?: AbortSignal): Promise<AgentPassSummary> {
    const settings = this.options.settings();
    const summary: AgentPassSummary = { agents: [], warnings: [] };
    if (!settings.enabled) {
      summary.agents = AGENT_NAMES.map((agent) => ({ agent, outcome: "disabled" }));
      return summary;
    }

    let health;
    try {
      health = await this.worker.health(signal);
    } catch (error) {
      if (!isGitLibError(error)) throw error;
      throw new AgentWorkerError(`The agent worker cannot be asked for work: ${error.message}`, { cause: error });
    }
    const repos = await this.options.repos();
    const trusted = await resolveTrustedLabelers(settings.trustedLabelers, this.backend, signal);
    if (trusted.length === 0) summary.warnings.push("No trusted labeler is known (no trusted_labelers and no login for the GitHub token), so no label counts.");

    const active = this.store.activeJobs();
    const exclude = new Set(active.map((job) => issueKey(parseRepo(job.repo), job.issueNumber)));
    for (const agent of AGENT_NAMES) {
      summary.agents.push(await this.passFor(agent, { settings, health, repos, trusted, exclude, active, summary, signal }));
    }
    summary.warnings = [...new Set(summary.warnings)];
    return summary;
  }

  private async passFor(
    agent: AgentName,
    context: {
      settings: AgentSettings;
      health: Awaited<ReturnType<AgentWorker["health"]>>;
      repos: readonly AgentRepoRef[];
      trusted: readonly string[];
      exclude: Set<string>;
      active: readonly StoredAgentJob[];
      summary: AgentPassSummary;
      signal: AbortSignal | undefined;
    },
  ): Promise<AgentPassOutcome> {
    const { settings, health, summary, signal } = context;
    if (!settings[agent].enabled) return { agent, outcome: "disabled" };
    if (agent !== "local" && !health[agent].loggedIn) return { agent, outcome: "not-logged-in" };
    if (context.active.some((job) => job.agent === agent) || health.busy[agent]) return { agent, outcome: "busy" };
    try {
      const pick = await pickIssue({ backend: this.backend, repos: context.repos, agent, trustedLabelers: context.trusted, exclude: context.exclude, signal });
      summary.warnings.push(...pick.skipped.map((skip) => `${skip.repo}#${skip.number}: ${skip.reason}.`));
      summary.warnings.push(...pick.errors.map((problem) => `${problem.repo}: ${problem.message}`));
      if (!pick.issue) {
        return pick.errors.length > 0 && pick.errors.length >= context.repos.length
          ? { agent, outcome: "error", detail: "No repository could be asked for issues." }
          : { agent, outcome: "no-issue" };
      }
      const gate = await this.checkGate(agent, signal);
      if (!gate.ok) return { agent, outcome: "gated", detail: gate.message };
      const job = await this.startJob({ issue: pick.issue, agent, trigger: "schedule", usageAtStart: gate.reading, signal });
      context.exclude.add(issueKey(pick.issue.repo, pick.issue.number));
      return { agent, outcome: "started", jobId: job.id, repo: job.repo, issueNumber: job.issueNumber };
    } catch (error) {
      if (signal?.aborted || !isGitLibError(error)) throw error;
      return { agent, outcome: "error", detail: error.message };
    }
  }
}
