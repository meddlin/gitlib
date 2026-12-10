import type { JobRequest, UsageEvent } from "../src/contract.js";
import type { CloneResult, GitOps } from "../src/git.js";
import { JobManager, type JobManagerDeps } from "../src/jobs.js";
import type { ProbeInput, RunInput, RunOutcome, Runner } from "../src/runners/types.js";
import type { AgentSandbox, AgentUser } from "../src/sandbox.js";
import type { Agent } from "../src/contract.js";
import type { Env } from "../src/env.js";

export const TOKEN = "ghp_secretTOKENvalue1234567890";

export function jobRequest(overrides: Partial<JobRequest> = {}): JobRequest {
  return {
    jobId: "job-1",
    agent: "claude",
    repo: { owner: "octo", name: "demo", cloneUrl: "https://github.com/octo/demo.git", defaultBranch: "main" },
    issue: { number: 42, title: "Button is broken", body: "Clicking it does nothing.", url: "https://github.com/octo/demo/issues/42" },
    limits: { maxTurns: 30, timeoutMinutes: 45 },
    ...overrides,
  };
}

/** A runner whose behaviour each test scripts. Records every input it was given. */
export class FakeRunner implements Runner {
  readonly inputs: RunInput[] = [];
  readonly probes: ProbeInput[] = [];
  readonly loginChecks: { env: Env; user: AgentUser | undefined }[] = [];
  behaviour: (input: RunInput) => Promise<RunOutcome> = async () => ({ ok: true });
  probeResult: UsageEvent | null = null;
  loggedInResult = true;

  run(input: RunInput): Promise<RunOutcome> {
    this.inputs.push(input);
    return this.behaviour(input);
  }

  async probe(input: ProbeInput): Promise<UsageEvent | null> {
    this.probes.push(input);
    return this.probeResult;
  }

  async loggedIn(env: Env, user?: AgentUser): Promise<boolean> {
    this.loginChecks.push({ env, user });
    return this.loggedInResult;
  }
}

/** Waits until the signal fires, then reports the stop like a real runner. */
export function untilAborted(input: RunInput): Promise<RunOutcome> {
  return new Promise((resolve) => {
    if (input.signal.aborted) resolve({ ok: false, error: "Stopped" });
    input.signal.addEventListener("abort", () => resolve({ ok: false, error: "Stopped" }), { once: true });
  });
}

export const USERS: Record<Agent, AgentUser> = {
  claude: { name: "agent-claude", uid: 1001, gid: 1001, home: "/home/agents/claude" },
  codex: { name: "agent-codex", uid: 1002, gid: 1002, home: "/home/agents/codex" },
  local: { name: "agent-local", uid: 1003, gid: 1003, home: "/home/agents/local" },
};

/** Records what the job manager asks of the sandbox, in the same call log as FakeGit. */
export class FakeSandbox implements AgentSandbox {
  failKill: string | undefined;
  constructor(
    readonly calls: string[],
    readonly users: Partial<Record<Agent, AgentUser>> = USERS,
  ) {}

  user(agent: Agent): AgentUser | undefined {
    return this.users[agent];
  }

  async prepare(jobDir: string, workDir: string): Promise<void> {
    this.calls.push(`prepare ${jobDir} ${workDir}`);
  }

  async handOver(dir: string, user: AgentUser): Promise<void> {
    this.calls.push(`handOver ${dir} ${user.name}`);
  }

  async killAll(user: AgentUser): Promise<void> {
    this.calls.push(`killAll ${user.name}`);
    if (this.failKill) throw new Error(this.failKill);
  }
}

export class FakeGit implements GitOps {
  readonly calls: string[] = [];
  readonly removed: string[] = [];
  ahead = 1;
  prUrl = "https://github.com/octo/demo/pull/7";
  failPush: string | undefined;
  lastPr: { title: string; body: string; branch: string } | undefined;

  async clone(input: Parameters<GitOps["clone"]>[0]): Promise<CloneResult> {
    this.calls.push(`clone ${input.repo.cloneUrl} ${input.branch}`);
    return { baseSha: "abc123" };
  }

  async collect(input: Parameters<GitOps["collect"]>[0]): Promise<number> {
    this.calls.push(`collect ${input.from} -> ${input.bare} as ${input.user?.name ?? "worker"}`);
    return this.ahead;
  }

  async push(input: Parameters<GitOps["push"]>[0]): Promise<void> {
    this.calls.push(`push ${input.branch} from ${input.bare}`);
    if (this.failPush) throw new Error(this.failPush);
  }

  async openDraftPr(input: Parameters<GitOps["openDraftPr"]>[0]): Promise<string> {
    this.calls.push(`pr ${input.branch}`);
    this.lastPr = { title: input.title, body: input.body, branch: input.branch };
    return this.prUrl;
  }

  async remove(dir: string): Promise<void> {
    this.calls.push("remove");
    this.removed.push(dir);
  }
}

export interface Harness {
  jobs: JobManager;
  git: FakeGit;
  sandbox: FakeSandbox;
  runners: { claude: FakeRunner; codex: FakeRunner; local: FakeRunner };
}

export function harness(
  overrides: Partial<JobManagerDeps> = {},
  users: Partial<Record<Agent, AgentUser>> = USERS,
): Harness {
  const runners = { claude: new FakeRunner(), codex: new FakeRunner(), local: new FakeRunner() };
  const git = new FakeGit();
  const sandbox = new FakeSandbox(git.calls, users);
  const jobs = new JobManager({
    runners,
    git,
    sandbox,
    scratchDir: "/scratch",
    playbook: "PLAYBOOK TEXT",
    githubToken: TOKEN,
    baseEnv: {
      PATH: "/usr/bin",
      HOME: "/home/node",
      GITLIB_AGENT_GITHUB_TOKEN: TOKEN,
      GH_TOKEN: TOKEN,
      GITLIB_GITHUB_TOKEN: "other-token",
      SOME_RANDOM_SECRET: "nope",
    },
    stopGraceMs: 50,
    ...overrides,
  });
  return { jobs, git, sandbox, runners };
}

/** Resolves with the job's events once its `done` event arrives. */
export function collect(jobs: JobManager, jobId: string): Promise<import("../src/contract.js").JobEvent[]> {
  return new Promise((resolve, reject) => {
    const events: import("../src/contract.js").JobEvent[] = [];
    const unsubscribe = jobs.subscribe(jobId, (event) => {
      events.push(event);
      if (event.type === "done") resolve(events);
    });
    if (!unsubscribe) reject(new Error(`unknown job ${jobId}`));
  });
}
