import type { JobRequest, UsageEvent } from "../src/contract.js";
import type { CloneResult, GitOps } from "../src/git.js";
import { JobManager, type JobManagerDeps } from "../src/jobs.js";
import type { ProbeInput, RunInput, RunOutcome, Runner } from "../src/runners/types.js";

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
  behaviour: (input: RunInput) => Promise<RunOutcome> = async () => ({ ok: true });
  probeResult: UsageEvent | null = null;
  loggedInResult = true;

  run(input: RunInput): Promise<RunOutcome> {
    this.inputs.push(input);
    return this.behaviour(input);
  }

  async probe(_input: ProbeInput): Promise<UsageEvent | null> {
    return this.probeResult;
  }

  async loggedIn(): Promise<boolean> {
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

export class FakeGit implements GitOps {
  readonly calls: string[] = [];
  readonly removed: string[] = [];
  ahead = 1;
  prUrl = "https://github.com/octo/demo/pull/7";
  failPush: string | undefined;
  lastPr: { title: string; body: string; branch: string } | undefined;

  async clone(input: Parameters<GitOps["clone"]>[0]): Promise<CloneResult> {
    this.calls.push(`clone ${input.repo.cloneUrl} ${input.branch}`);
    return { baseSha: "abc123", trustedConfig: "[core]\n" };
  }

  async commitsAhead(): Promise<number> {
    this.calls.push("commitsAhead");
    return this.ahead;
  }

  async push(input: Parameters<GitOps["push"]>[0]): Promise<void> {
    this.calls.push(`push ${input.branch}`);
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
  runners: { claude: FakeRunner; codex: FakeRunner; local: FakeRunner };
}

export function harness(overrides: Partial<JobManagerDeps> = {}): Harness {
  const runners = { claude: new FakeRunner(), codex: new FakeRunner(), local: new FakeRunner() };
  const git = new FakeGit();
  const jobs = new JobManager({
    runners,
    git,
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
  return { jobs, git, runners };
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
