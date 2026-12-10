import {
  AgentBusyError,
  AgentGitHubError,
  AgentWorkerError,
  DEFAULT_AGENT_SETTINGS,
  repoSlug,
  type AgentIssue,
  type AgentIssueBackend,
  type AgentRepoInfo,
  type AgentRepoRef,
  type AgentSettings,
  type AgentWorker,
  type LabelEvent,
  type LabelSpec,
  type UsageProvider,
  type UsageReading,
  type WorkerEvent,
  type WorkerHealth,
  type WorkerJobRequest,
  type WorkerJobStatus,
} from "../src/index.js";

export const settings = (overrides: Partial<AgentSettings> = {}): AgentSettings => ({
  ...DEFAULT_AGENT_SETTINGS,
  enabled: true,
  trustedLabelers: ["owner"],
  local: { enabled: true, model: "qwen3-coder", host: "http://ollama:11434" },
  ...overrides,
});

export const REPO: AgentRepoRef = { owner: "meddlin", name: "gitlib" };

export function issue(options: Partial<AgentIssue> & { number: number }): AgentIssue {
  return {
    repo: REPO,
    title: `Issue ${options.number}`,
    body: "Please fix it.",
    url: `https://github.com/${repoSlug(options.repo ?? REPO)}/issues/${options.number}`,
    createdAt: "2026-12-01T00:00:00Z",
    labels: [],
    ...options,
  };
}

export const labeled = (label: string, actor: string | null, createdAt = "2026-12-01T00:00:00Z"): LabelEvent => ({ action: "labeled", label, actor, createdAt });
export const unlabeled = (label: string, actor: string | null, createdAt = "2026-12-01T00:00:00Z"): LabelEvent => ({ action: "unlabeled", label, actor, createdAt });

export function reading(options: Partial<UsageReading> & { five?: number | null; week?: number | null } = {}): UsageReading {
  const { five = 10, week = 10, ...rest } = options;
  return {
    provider: "claude",
    fiveHour: five === null ? null : { usedPercent: five, resetsAt: "2026-12-10T15:00:00Z" },
    weekly: week === null ? null : { usedPercent: week, resetsAt: "2026-12-14T00:00:00Z" },
    at: "2026-12-10T12:00:00Z",
    source: "mac",
    ...rest,
  };
}

const key = (repo: AgentRepoRef, number: number) => `${repoSlug(repo).toLowerCase()}#${number}`;

/** An in-memory GitHub: issues with labels, timelines, comments. Labels added here also change `issue.labels`. */
export class FakeIssueBackend implements AgentIssueBackend {
  readonly label = "fake-github";
  viewer: string | null = "owner";
  readonly issues = new Map<string, AgentIssue>();
  readonly timelines = new Map<string, LabelEvent[]>();
  readonly comments: { repo: string; number: number; body: string }[] = [];
  readonly ensured: string[] = [];
  readonly calls: string[] = [];
  /** Methods that throw an AgentGitHubError, by name. */
  readonly failing = new Set<string>();
  /** Repositories whose issue listing throws. */
  readonly brokenRepos = new Set<string>();

  add(item: AgentIssue, timeline: LabelEvent[] = item.labels.map((name) => labeled(name, "owner"))): AgentIssue {
    this.issues.set(key(item.repo, item.number), item);
    this.timelines.set(key(item.repo, item.number), timeline);
    return item;
  }

  labelsOf(repo: AgentRepoRef, number: number): string[] {
    return [...(this.issues.get(key(repo, number))?.labels ?? [])].sort();
  }

  private check(method: string): void {
    this.calls.push(method);
    if (this.failing.has(method)) throw new AgentGitHubError(`GitHub ${method} failed.`);
  }

  async viewerLogin(): Promise<string | null> {
    this.check("viewerLogin");
    return this.viewer;
  }

  async fetchRepo(repo: AgentRepoRef): Promise<AgentRepoInfo> {
    this.check("fetchRepo");
    return { ...repo, cloneUrl: `https://github.com/${repoSlug(repo)}.git`, defaultBranch: "main" };
  }

  async fetchIssue(repo: AgentRepoRef, number: number): Promise<AgentIssue | null> {
    this.check("fetchIssue");
    const found = this.issues.get(key(repo, number));
    return found ? { ...found, labels: [...found.labels] } : null;
  }

  async listOpenIssues(repo: AgentRepoRef, label: string): Promise<AgentIssue[]> {
    this.check("listOpenIssues");
    if (this.brokenRepos.has(repoSlug(repo))) throw new AgentGitHubError(`Listing ${repoSlug(repo)} failed.`);
    return [...this.issues.values()]
      .filter((item) => repoSlug(item.repo).toLowerCase() === repoSlug(repo).toLowerCase() && item.labels.includes(label))
      .map((item) => ({ ...item, labels: [...item.labels] }));
  }

  async fetchLabelEvents(repo: AgentRepoRef, number: number): Promise<LabelEvent[]> {
    this.check("fetchLabelEvents");
    return this.timelines.get(key(repo, number)) ?? [];
  }

  async ensureLabels(repo: AgentRepoRef, labels: readonly LabelSpec[]): Promise<void> {
    this.check("ensureLabels");
    this.ensured.push(`${repoSlug(repo)}:${labels.length}`);
  }

  async addLabels(repo: AgentRepoRef, number: number, labels: readonly string[]): Promise<void> {
    this.check("addLabels");
    const found = this.issues.get(key(repo, number));
    if (found) for (const name of labels) if (!found.labels.includes(name)) found.labels.push(name);
  }

  async removeLabel(repo: AgentRepoRef, number: number, label: string): Promise<void> {
    this.check("removeLabel");
    const found = this.issues.get(key(repo, number));
    if (found) found.labels = found.labels.filter((name) => name !== label);
  }

  async comment(repo: AgentRepoRef, number: number, body: string): Promise<void> {
    this.check("comment");
    this.comments.push({ repo: repoSlug(repo), number, body });
  }
}

/** A push-driven async queue: what a test pushes, the consumer reads; `end()` closes it. */
class Channel<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiting: ((result: IteratorResult<T>) => void) | null = null;
  private closed = false;

  push(item: T): void {
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: item, done: false });
    } else this.items.push(item);
  }

  end(): void {
    this.closed = true;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

/** A worker that records requests; each `events()` call opens a channel the test drives. */
export class FakeWorker implements AgentWorker {
  readonly submitted: WorkerJobRequest[] = [];
  readonly cancelled: string[] = [];
  readonly probes: UsageProvider[] = [];
  readonly statuses = new Map<string, WorkerJobStatus | null>();
  private readonly channels = new Map<string, Channel<WorkerEvent>[]>();
  busy: Record<"claude" | "codex" | "local", boolean> = { claude: false, codex: false, local: false };
  loggedIn = { claude: true, codex: true };
  /** What `probe` returns next. */
  probeResult: UsageReading | null = null;
  submitError: Error | null = null;
  healthError: Error | null = null;
  /** Whether `cancel` knows the job (else returns false). */
  knowsJobs = true;
  /** Cancel pushes a `done: cancelled` event to the open stream, as the real worker would. */
  cancelEmitsDone = true;

  async submit(request: WorkerJobRequest): Promise<{ jobId: string }> {
    if (this.submitError) throw this.submitError;
    if (this.busy[request.agent]) throw new AgentBusyError(`The agent worker says the ${request.agent} agent is busy with another job.`);
    this.submitted.push(request);
    this.statuses.set(request.jobId, { jobId: request.jobId, agent: request.agent, state: "running", prUrl: null, error: null, startedAt: "2026-12-10T12:00:00Z", finishedAt: null });
    return { jobId: request.jobId };
  }

  async status(jobId: string): Promise<WorkerJobStatus | null> {
    return this.statuses.get(jobId) ?? null;
  }

  /** After `closeAll`, every stream opened ends at once, as if the worker had gone away. */
  private closed = false;

  events(jobId: string, signal?: AbortSignal): AsyncIterable<WorkerEvent> {
    const channel = new Channel<WorkerEvent>();
    this.channels.set(jobId, [...(this.channels.get(jobId) ?? []), channel]);
    if (this.closed || signal?.aborted) channel.end();
    signal?.addEventListener("abort", () => channel.end(), { once: true });
    return channel;
  }

  /** Ends every stream, now and later, so no follower outlives a test. */
  closeAll(): void {
    this.closed = true;
    for (const list of this.channels.values()) for (const channel of list) channel.end();
  }

  /** The newest stream opened for a job. */
  stream(jobId: string): Channel<WorkerEvent> {
    const list = this.channels.get(jobId);
    if (!list?.length) throw new Error(`No stream open for ${jobId}`);
    return list.at(-1)!;
  }

  streamCount(jobId: string): number {
    return this.channels.get(jobId)?.length ?? 0;
  }

  async cancel(jobId: string): Promise<boolean> {
    this.cancelled.push(jobId);
    if (!this.knowsJobs) return false;
    if (this.cancelEmitsDone && this.channels.get(jobId)?.length) this.stream(jobId).push({ type: "done", state: "cancelled", prUrl: null, error: null });
    return true;
  }

  async probe(agent: UsageProvider): Promise<UsageReading | null> {
    this.probes.push(agent);
    return this.probeResult;
  }

  async health(): Promise<WorkerHealth> {
    if (this.healthError) throw this.healthError;
    return { claude: { loggedIn: this.loggedIn.claude }, codex: { loggedIn: this.loggedIn.codex }, busy: { ...this.busy } };
  }
}

export const unreachable = () => new AgentWorkerError("Could not reach the agent worker (ECONNREFUSED).");

/** Lets pending microtasks and promise chains run. */
export const flush = async (times = 20): Promise<void> => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
};
