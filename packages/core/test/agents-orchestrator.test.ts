import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentBusyError,
  AgentJobError,
  AgentOrchestrator,
  AgentStore,
  JOB_TIMEOUT_GRACE_MS,
  STARTING_TIMEOUT_MS,
  type AgentSettings,
  type StoredAgentJob,
} from "../src/index.js";
import { FakeIssueBackend, FakeWorker, REPO, flush, issue, labeled, reading, settings, unreachable } from "./agents-fixtures.js";
import { Fixture } from "./fixture.js";

let fx: Fixture;
let store: AgentStore;
let backend: FakeIssueBackend;
let worker: FakeWorker;
let current: AgentSettings;
let clock: Date;
let ollamaUp: boolean;
let orchestrator: AgentOrchestrator;

const make = () =>
  new AgentOrchestrator({
    store,
    backend,
    worker,
    settings: () => current,
    repos: () => [REPO],
    now: () => clock,
    checkOllama: async () => ollamaUp,
    sleep: async () => {},
    reconnectDelayMs: 0,
  });

beforeEach(() => {
  fx = new Fixture();
  store = new AgentStore(path.join(fx.appHome, "gitlib.db"));
  backend = new FakeIssueBackend();
  worker = new FakeWorker();
  current = settings();
  clock = new Date("2026-12-10T12:10:00Z");
  ollamaUp = true;
  orchestrator = make();
});
afterEach(async () => {
  // End every stream a test left open so no follower outlives the database.
  worker.closeAll();
  await orchestrator.idle();
  fx.cleanup();
});

/** A fresh, low reading for `provider`. */
const lowUsage = (provider: "claude" | "codex" = "claude") => store.saveReading(reading({ provider, five: 10, week: 10, at: clock.toISOString() }));

async function started(job: StoredAgentJob): Promise<string> {
  await flush();
  expect(orchestrator.isFollowing(job.id)).toBe(true);
  return job.id;
}

describe("sending by hand", () => {
  it("labels the issue, hands the job to the worker, and on a PR swaps the labels and comments", async () => {
    backend.add(issue({ number: 12, labels: ["bug", "agent:failed"] }));
    current = settings({ claude: { enabled: true, model: "claude-opus-5-5" } });
    const job = await orchestrator.sendByHand({ repo: REPO, issueNumber: 12, agent: "claude" });
    expect(job).toMatchObject({ state: "running", trigger: "manual", agent: "claude", repo: "meddlin/gitlib", issueNumber: 12 });
    expect(backend.labelsOf(REPO, 12)).toEqual(["agent:working", "bug"]);
    expect(backend.ensured).toEqual(["meddlin/gitlib:6"]);
    expect(worker.submitted).toEqual([
      {
        jobId: job.id,
        agent: "claude",
        repo: { owner: "meddlin", name: "gitlib", cloneUrl: "https://github.com/meddlin/gitlib.git", defaultBranch: "main" },
        issue: { number: 12, title: "Issue 12", body: "Please fix it.", url: "https://github.com/meddlin/gitlib/issues/12" },
        limits: { maxTurns: 60, timeoutMinutes: 45 },
        model: "claude-opus-5-5",
      },
    ]);

    await started(job);
    worker.stream(job.id).push({ type: "log", text: "working" });
    worker.stream(job.id).push({ type: "done", state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/40", error: null });
    await orchestrator.idle();

    expect(store.getJob(job.id)).toMatchObject({ state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/40", error: null });
    expect(backend.labelsOf(REPO, 12)).toEqual(["agent:pr-open", "bug"]);
    expect(backend.comments).toHaveLength(1);
    expect(backend.comments[0]?.body).toContain("Claude opened a draft pull request for this issue: https://github.com/meddlin/gitlib/pull/40");
  });

  it("is not gated by usage and needs no opt-in label", async () => {
    store.saveReading(reading({ five: 99, week: 99, at: clock.toISOString() }));
    backend.add(issue({ number: 3, labels: [] }));
    const job = await orchestrator.sendByHand({ repo: REPO, issueNumber: 3, agent: "claude" });
    expect(job.state).toBe("running");
    expect(job.usageAtStart?.fiveHour?.usedPercent).toBe(99);
    expect(worker.probes).toEqual([]);
  });

  it("sends the local agent's Ollama host and model", async () => {
    backend.add(issue({ number: 3 }));
    await orchestrator.sendByHand({ repo: REPO, issueNumber: 3, agent: "local" });
    expect(worker.submitted[0]).toMatchObject({ agent: "local", model: "qwen3-coder", ollamaHost: "http://ollama:11434" });
  });

  it("refuses when agents or that agent are off, or the issue does not exist", async () => {
    backend.add(issue({ number: 3 }));
    current = settings({ enabled: false });
    await expect(orchestrator.sendByHand({ repo: REPO, issueNumber: 3, agent: "claude" })).rejects.toThrow(AgentJobError);
    current = settings({ codex: { enabled: false, model: "" } });
    await expect(orchestrator.sendByHand({ repo: REPO, issueNumber: 3, agent: "codex" })).rejects.toThrow("codex agent is turned off");
    current = settings();
    await expect(orchestrator.sendByHand({ repo: REPO, issueNumber: 99, agent: "claude" })).rejects.toThrow("not an issue gitlib can see");
    expect(store.listJobs()).toEqual([]);
  });

  it("refuses a second job for a busy agent before touching GitHub", async () => {
    backend.add(issue({ number: 1 }));
    backend.add(issue({ number: 2 }));
    await orchestrator.sendByHand({ repo: REPO, issueNumber: 1, agent: "codex" });
    await expect(orchestrator.sendByHand({ repo: REPO, issueNumber: 2, agent: "codex" })).rejects.toThrow(AgentBusyError);
    expect(backend.labelsOf(REPO, 2)).toEqual([]);
  });

  it("when the worker says busy (409), records the job as failed and takes agent:working off without agent:failed", async () => {
    backend.add(issue({ number: 5, labels: ["agent:claude"] }));
    worker.busy.claude = true;
    await expect(orchestrator.sendByHand({ repo: REPO, issueNumber: 5, agent: "claude" })).rejects.toThrow(AgentBusyError);
    const [job] = store.listJobs();
    expect(job).toMatchObject({ state: "failed" });
    expect(job?.error).toContain("did not take the job");
    expect(backend.labelsOf(REPO, 5)).toEqual(["agent:claude"]);
    expect(backend.comments).toEqual([]);
  });

  it("when GitHub refuses the label, nothing is sent to the worker", async () => {
    backend.add(issue({ number: 5 }));
    backend.failing.add("addLabels");
    await expect(orchestrator.sendByHand({ repo: REPO, issueNumber: 5, agent: "claude" })).rejects.toThrow("GitHub addLabels failed.");
    expect(worker.submitted).toEqual([]);
    expect(store.listJobs()[0]).toMatchObject({ state: "failed", error: "Could not label the issue: GitHub addLabels failed." });
  });
});

describe("following a job", () => {
  async function running(number = 12, trigger: "manual" | "schedule" = "manual"): Promise<string> {
    backend.add(issue({ number, labels: ["agent:claude"] }));
    const job =
      trigger === "manual"
        ? await orchestrator.sendByHand({ repo: REPO, issueNumber: number, agent: "claude" })
        : await orchestrator.startJob({ issue: (await backend.fetchIssue(REPO, number))!, agent: "claude", trigger: "schedule", usageAtStart: null });
    return started(job);
  }

  it("on failure adds agent:failed and comments the reason", async () => {
    const id = await running();
    worker.stream(id).push({ type: "done", state: "failed", prUrl: null, error: "The tests did not pass." });
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "failed", error: "The tests did not pass." });
    expect(backend.labelsOf(REPO, 12)).toEqual(["agent:claude", "agent:failed"]);
    expect(backend.comments[0]?.body).toContain("Claude could not finish this issue.\n\nThe tests did not pass.");
    expect(backend.comments[0]?.body).toContain("Remove the `agent:failed` label");
  });

  it("counts success without a pull request as a failure", async () => {
    const id = await running();
    worker.stream(id).push({ type: "done", state: "succeeded", prUrl: null, error: null });
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "failed", error: "The agent finished without opening a pull request." });
  });

  it("stores usage from the job and stops an automatic job at the limit", async () => {
    const id = await running(12, "schedule");
    worker.stream(id).push({ type: "usage", reading: reading({ five: 50, week: 20, at: clock.toISOString(), source: "job" }) });
    await flush();
    expect(worker.cancelled).toEqual([]);
    worker.stream(id).push({ type: "usage", reading: reading({ five: 71, week: null, at: clock.toISOString(), source: "job" }) });
    await orchestrator.idle();

    expect(store.latestReading("claude")).toMatchObject({ fiveHour: { usedPercent: 71 }, weekly: { usedPercent: 20 }, source: "job" });
    expect(worker.cancelled).toEqual([id]);
    const job = store.getJob(id);
    expect(job).toMatchObject({ state: "stopped", stopReason: "usage-limit" });
    expect(job?.error).toContain("5-hour usage reached 71%");
    expect(backend.labelsOf(REPO, 12)).toEqual(["agent:claude", "agent:failed"]);
    expect(backend.comments[0]?.body).toContain("Stopped at the usage limit");
  });

  it("does not stop a manual job at the limit", async () => {
    const id = await running();
    worker.stream(id).push({ type: "usage", reading: reading({ five: 95, at: clock.toISOString(), source: "job" }) });
    await flush();
    expect(worker.cancelled).toEqual([]);
    expect(store.getJob(id)?.state).toBe("running");
  });

  it("a Mac reading over the limit stops a running automatic job too", async () => {
    const id = await running(12, "schedule");
    await orchestrator.recordUsage(reading({ week: 80, at: clock.toISOString(), source: "mac" }));
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "stopped", stopReason: "usage-limit" });
  });

  it("asks for the state when the stream closes without done, and reopens it while the job runs", async () => {
    const id = await running();
    worker.stream(id).end();
    await flush();
    expect(worker.streamCount(id)).toBe(2);
    worker.statuses.set(id, { jobId: id, agent: "claude", state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/41", error: null, startedAt: "x", finishedAt: "y" });
    worker.stream(id).end();
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/41" });
  });

  it("fails the job when the worker no longer knows it", async () => {
    const id = await running();
    worker.statuses.delete(id);
    worker.stream(id).end();
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "failed", error: "The agent worker no longer knows this job." });
  });

  it("records a failure to label at the end without changing the outcome", async () => {
    const id = await running();
    backend.failing.add("comment");
    worker.stream(id).push({ type: "done", state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/1", error: null });
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "succeeded", labelError: "GitHub comment failed." });
  });

  it("treats a cancel nobody at gitlib asked for as a failure", async () => {
    const id = await running();
    worker.stream(id).push({ type: "done", state: "cancelled", prUrl: null, error: null });
    await orchestrator.idle();
    expect(store.getJob(id)).toMatchObject({ state: "failed", error: "The agent worker cancelled the job." });
  });
});

describe("cancelAll", () => {
  it("cancels running jobs and puts their issues back in the queue", async () => {
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    backend.add(issue({ number: 2, labels: ["agent:codex"] }));
    const a = await orchestrator.sendByHand({ repo: REPO, issueNumber: 1, agent: "claude" });
    const b = await orchestrator.sendByHand({ repo: REPO, issueNumber: 2, agent: "codex" });
    await flush();

    const ended = await orchestrator.cancelAll();
    await orchestrator.idle();
    expect(ended.map((job) => [job.id, job.state])).toEqual([
      [a.id, "cancelled"],
      [b.id, "cancelled"],
    ]);
    expect(worker.cancelled).toEqual([a.id, b.id]);
    expect(store.getJob(a.id)).toMatchObject({ state: "cancelled", stopReason: "requeue", error: null });
    // Back in the queue: agent:working is gone, the opt-in label stays, and nothing is said on the issue.
    expect(backend.labelsOf(REPO, 1)).toEqual(["agent:claude"]);
    expect(backend.labelsOf(REPO, 2)).toEqual(["agent:codex"]);
    expect(backend.comments).toEqual([]);
    expect(store.activeJobs()).toEqual([]);
  });

  it("still re-queues when the worker cannot be reached", async () => {
    backend.add(issue({ number: 1, labels: ["agent:local"] }));
    const job = await orchestrator.sendByHand({ repo: REPO, issueNumber: 1, agent: "local" });
    worker.cancel = async () => {
      throw unreachable();
    };
    await orchestrator.cancelAll();
    await orchestrator.idle();
    expect(store.getJob(job.id)?.state).toBe("cancelled");
    expect(backend.labelsOf(REPO, 1)).toEqual(["agent:local"]);
  });
});

describe("reconcile", () => {
  it("follows a running job after a restart", async () => {
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    const job = await orchestrator.sendByHand({ repo: REPO, issueNumber: 1, agent: "claude" });
    await flush();
    const first = worker.stream(job.id);
    const restarted = make();
    expect(restarted.isFollowing(job.id)).toBe(false);
    await restarted.reconcile();
    await flush();
    expect(restarted.isFollowing(job.id)).toBe(true);
    worker.stream(job.id).push({ type: "done", state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/2", error: null });
    await restarted.idle();
    // The first follower then sees its stream close and the job finished.
    worker.statuses.set(job.id, { jobId: job.id, agent: "claude", state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/2", error: null, startedAt: "x", finishedAt: "y" });
    first.end();
    await orchestrator.idle();
    expect(store.getJob(job.id)?.state).toBe("succeeded");
    // Two followers saw the end, but labels and the comment were set once.
    expect(backend.comments).toHaveLength(1);
  });

  it("finishes a job the worker already finished while nobody followed it", async () => {
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    const job = await orchestrator.sendByHand({ repo: REPO, issueNumber: 1, agent: "claude" });
    worker.statuses.set(job.id, { jobId: job.id, agent: "claude", state: "failed", prUrl: null, error: "out of turns", startedAt: "x", finishedAt: "y" });
    await make().reconcile();
    expect(store.getJob(job.id)).toMatchObject({ state: "failed", error: "out of turns" });
  });

  it("stops a job past its timeout", async () => {
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    const job = await orchestrator.sendByHand({ repo: REPO, issueNumber: 1, agent: "claude" });
    await flush();
    clock = new Date(clock.getTime() + current.jobTimeoutMinutes * 60_000 + JOB_TIMEOUT_GRACE_MS + 1);
    await orchestrator.reconcile();
    await orchestrator.idle();
    expect(worker.cancelled).toEqual([job.id]);
    expect(store.getJob(job.id)).toMatchObject({ state: "stopped", stopReason: "timeout", error: "Stopped after 45 minutes, the job timeout." });
    expect(backend.labelsOf(REPO, 1)).toEqual(["agent:claude", "agent:failed"]);
  });

  it("fails a job that never reached the worker", async () => {
    const job = store.createJob({ repo: REPO, issueNumber: 1, issueTitle: "t", issueUrl: "u", agent: "codex", trigger: "schedule", usageAtStart: null }, clock);
    await orchestrator.reconcile();
    expect(store.getJob(job.id)?.state).toBe("starting");
    clock = new Date(clock.getTime() + STARTING_TIMEOUT_MS + 1);
    await orchestrator.reconcile();
    expect(store.getJob(job.id)).toMatchObject({ state: "failed", error: "The job never reached the agent worker." });
  });
});

describe("the usage gate", () => {
  it("starts with a fresh low reading and does not probe", async () => {
    lowUsage();
    expect(await orchestrator.checkGate("claude")).toMatchObject({ ok: true });
    expect(worker.probes).toEqual([]);
  });

  it("probes when the reading is missing or stale, and stores what the probe found", async () => {
    worker.probeResult = reading({ five: 5, week: 5, at: clock.toISOString(), source: "probe" });
    expect(await orchestrator.checkGate("claude")).toMatchObject({ ok: true });
    expect(worker.probes).toEqual(["claude"]);
    expect(store.latestReading("claude")?.source).toBe("probe");
  });

  it("does not start when the probe brings nothing or fails", async () => {
    store.saveReading(reading({ five: 1, week: 1, at: "2026-12-10T08:00:00Z" }));
    const result = await orchestrator.checkGate("claude");
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.message).toContain("A probe could not refresh it");
    worker.probe = async () => {
      throw unreachable();
    };
    expect(await orchestrator.checkGate("codex")).toMatchObject({ ok: false });
  });

  it("does not start over the threshold", async () => {
    store.saveReading(reading({ provider: "codex", five: 10, week: 60, at: clock.toISOString() }));
    const result = await orchestrator.checkGate("codex");
    expect(!result.ok && result.message).toContain("weekly usage is at 60%");
  });

  it("gates the local agent on Ollama answering", async () => {
    expect(await orchestrator.checkGate("local")).toEqual({ ok: true, reading: null });
    ollamaUp = false;
    expect(await orchestrator.checkGate("local")).toMatchObject({ ok: false, message: "Ollama at http://ollama:11434 does not answer." });
    current = settings({ local: { enabled: true, model: "m", host: "" } });
    expect(await orchestrator.checkGate("local")).toMatchObject({ ok: false, message: "No Ollama host is set for the local agent." });
  });
});

describe("runPass", () => {
  it("starts one job per agent from the oldest trusted opted-in issue", async () => {
    lowUsage("claude");
    lowUsage("codex");
    backend.add(issue({ number: 1, labels: ["agent:claude"], createdAt: "2026-12-03T00:00:00Z" }));
    backend.add(issue({ number: 2, labels: ["agent:claude"], createdAt: "2026-12-02T00:00:00Z" }));
    backend.add(issue({ number: 3, labels: ["agent:codex"], createdAt: "2026-12-01T00:00:00Z" }), [labeled("agent:codex", "stranger")]);
    backend.add(issue({ number: 4, labels: ["agent:local"] }));

    const summary = await orchestrator.runPass();
    expect(summary.agents).toEqual([
      expect.objectContaining({ agent: "claude", outcome: "started", repo: "meddlin/gitlib", issueNumber: 2 }),
      { agent: "codex", outcome: "no-issue" },
      expect.objectContaining({ agent: "local", outcome: "started", issueNumber: 4 }),
    ]);
    expect(summary.warnings).toEqual(['meddlin/gitlib#3: "agent:codex" was not added by a trusted labeler.']);
    expect(store.activeJobs().map((job) => [job.agent, job.trigger, job.issueNumber])).toEqual([
      ["claude", "schedule", 2],
      ["local", "schedule", 4],
    ]);
    expect(store.activeJobs()[0]?.usageAtStart?.fiveHour?.usedPercent).toBe(10);
  });

  it("never gives one issue to two agents in a pass", async () => {
    lowUsage("claude");
    lowUsage("codex");
    backend.add(issue({ number: 1, labels: ["agent:claude", "agent:codex"] }));
    const summary = await orchestrator.runPass();
    expect(summary.agents.map((item) => item.outcome)).toEqual(["started", "no-issue", "no-issue"]);
  });

  it("skips agents that are off, not logged in, or busy, and reports a gate", async () => {
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    backend.add(issue({ number: 2, labels: ["agent:codex"] }));
    backend.add(issue({ number: 3, labels: ["agent:local"] }));
    current = settings({ claude: { enabled: false, model: "" } });
    worker.loggedIn.codex = false;
    worker.busy.local = true;
    expect((await orchestrator.runPass()).agents.map((item) => item.outcome)).toEqual(["disabled", "not-logged-in", "busy"]);

    current = settings();
    worker.loggedIn.codex = true;
    worker.busy.local = false;
    store.saveReading(reading({ five: 65, at: clock.toISOString() }));
    ollamaUp = false;
    const summary = await orchestrator.runPass();
    expect(summary.agents.map((item) => item.outcome)).toEqual(["gated", "gated", "gated"]);
    expect(backend.labelsOf(REPO, 1)).toEqual(["agent:claude"]);
    expect(worker.submitted).toEqual([]);
  });

  it("does nothing for an agent whose job is still running", async () => {
    lowUsage();
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    backend.add(issue({ number: 2, labels: ["agent:claude"], createdAt: "2026-12-05T00:00:00Z" }));
    await orchestrator.runPass();
    const second = await orchestrator.runPass();
    expect(second.agents[0]).toEqual({ agent: "claude", outcome: "busy" });
    expect(worker.submitted).toHaveLength(1);
  });

  it("trusts the token's login when no labelers are configured, and nobody when there is none", async () => {
    lowUsage();
    backend.add(issue({ number: 1, labels: ["agent:claude"] }));
    current = settings({ trustedLabelers: [] });
    backend.viewer = null;
    const none = await orchestrator.runPass();
    expect(none.agents[0]).toEqual({ agent: "claude", outcome: "no-issue" });
    expect(none.warnings[0]).toContain("No trusted labeler is known");
    backend.viewer = "OWNER";
    expect((await orchestrator.runPass()).agents[0]).toMatchObject({ outcome: "started" });
  });

  it("throws when the worker cannot be asked at all, and reports an agent whose repositories all failed", async () => {
    worker.healthError = unreachable();
    await expect(orchestrator.runPass()).rejects.toThrow("The agent worker cannot be asked for work");
    worker.healthError = null;
    backend.brokenRepos.add("meddlin/gitlib");
    const summary = await orchestrator.runPass();
    expect(summary.agents[0]).toEqual({ agent: "claude", outcome: "error", detail: "No repository could be asked for issues." });
  });

  it("reports every agent as disabled when agents are off", async () => {
    current = settings({ enabled: false });
    expect((await orchestrator.runPass()).agents.map((item) => item.outcome)).toEqual(["disabled", "disabled", "disabled"]);
  });
});
