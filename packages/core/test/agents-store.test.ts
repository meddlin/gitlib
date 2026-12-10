import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentBusyError, AgentStore, DependabotStore, KEEP_AGENT_PASSES, type NewAgentJob } from "../src/index.js";
import { REPO, reading } from "./agents-fixtures.js";
import { Fixture } from "./fixture.js";

let fx: Fixture;
let store: AgentStore;
beforeEach(() => {
  fx = new Fixture();
  store = new AgentStore(path.join(fx.appHome, "gitlib.db"));
});
afterEach(() => fx.cleanup());

const T0 = new Date("2026-12-10T12:00:00Z");
const later = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const newJob = (overrides: Partial<NewAgentJob> = {}): NewAgentJob => ({
  repo: REPO,
  issueNumber: 12,
  issueTitle: "Fix the thing",
  issueUrl: "https://github.com/meddlin/gitlib/issues/12",
  agent: "claude",
  trigger: "schedule",
  usageAtStart: reading({ five: 20, week: 30 }),
  ...overrides,
});

describe("jobs", () => {
  it("records a job as starting, with the usage the gate saw", () => {
    const job = store.createJob(newJob(), T0);
    expect(job).toMatchObject({
      repo: "meddlin/gitlib",
      issueNumber: 12,
      agent: "claude",
      trigger: "schedule",
      state: "starting",
      prUrl: null,
      error: null,
      stopReason: null,
      createdAt: T0.toISOString(),
      startedAt: null,
    });
    expect(job.usageAtStart?.fiveHour?.usedPercent).toBe(20);
    expect(store.getJob(job.id)).toEqual(job);
    expect(store.activeJobs().map((item) => item.id)).toEqual([job.id]);
  });

  it("allows one active job per agent and one per issue", () => {
    store.createJob(newJob(), T0);
    expect(() => store.createJob(newJob({ issueNumber: 13 }), T0)).toThrow(AgentBusyError);
    expect(() => store.createJob(newJob({ agent: "codex", repo: { owner: "MEDDLIN", name: "GitLib" } }), T0)).toThrow(/claude agent is already working on MEDDLIN\/GitLib#12/);
    expect(store.createJob(newJob({ agent: "codex", issueNumber: 13 }), T0).state).toBe("starting");
  });

  it("frees the agent once its job has finished", () => {
    const first = store.createJob(newJob(), T0);
    store.finishJob(first.id, { state: "failed", error: "boom" }, later(1));
    expect(store.createJob(newJob(), later(2)).state).toBe("starting");
  });

  it("moves starting → running once, and finishes a job only once", () => {
    const job = store.createJob(newJob(), T0);
    expect(store.markRunning(job.id, later(1))).toMatchObject({ state: "running", startedAt: later(1).toISOString() });
    // A second markRunning does not move startedAt.
    expect(store.markRunning(job.id, later(2))?.startedAt).toBe(later(1).toISOString());

    const first = store.finishJob(job.id, { state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/99" }, later(5));
    expect(first.transitioned).toBe(true);
    expect(first.job).toMatchObject({ state: "succeeded", prUrl: "https://github.com/meddlin/gitlib/pull/99", finishedAt: later(5).toISOString() });
    const second = store.finishJob(job.id, { state: "failed", error: "late" }, later(6));
    expect(second.transitioned).toBe(false);
    expect(second.job?.state).toBe("succeeded");
    expect(store.activeJobs()).toEqual([]);
  });

  it("keeps the first stop reason and its message for the end of the job", () => {
    const job = store.createJob(newJob(), T0);
    expect(store.requestStop(job.id, "usage-limit", "Stopped at 70%.", later(1))).toBe(true);
    expect(store.requestStop(job.id, "requeue", null, later(2))).toBe(false);
    const { job: ended } = store.finishJob(job.id, { state: "stopped" }, later(3));
    expect(ended).toMatchObject({ state: "stopped", stopReason: "usage-limit", error: "Stopped at 70%." });
    // No stop request is taken for a job that has ended.
    expect(store.requestStop(job.id, "timeout", null, later(4))).toBe(false);
  });

  it("clears the error when a finish says null", () => {
    const job = store.createJob(newJob(), T0);
    store.requestStop(job.id, "requeue", "whatever", T0);
    expect(store.finishJob(job.id, { state: "cancelled", error: null }, later(1)).job?.error).toBeNull();
  });

  it("lists the newest jobs first, and per issue", () => {
    const a = store.createJob(newJob({ issueNumber: 1 }), T0);
    store.finishJob(a.id, { state: "failed", error: "x" }, later(1));
    const b = store.createJob(newJob({ issueNumber: 2 }), later(2));
    store.setLabelError(b.id, "GitHub down", later(3));
    expect(store.listJobs().map((job) => job.issueNumber)).toEqual([2, 1]);
    expect(store.listJobs({ repo: { owner: "Meddlin", name: "GITLIB" }, issueNumber: 1 }).map((job) => job.id)).toEqual([a.id]);
    expect(store.getJob(b.id)?.labelError).toBe("GitHub down");
  });
});

describe("usage readings", () => {
  it("keeps the latest reading per provider, merging partial ones", () => {
    expect(store.latestReading("claude")).toBeNull();
    store.saveReading(reading({ five: 10, week: 30, at: "2026-12-10T11:00:00Z" }));
    store.saveReading(reading({ provider: "codex", five: 5, week: 5 }));
    const merged = store.saveReading(reading({ five: 45, week: null, at: "2026-12-10T12:00:00Z", source: "job" }));
    expect(merged).toMatchObject({ provider: "claude", source: "job", at: "2026-12-10T11:00:00Z" });
    expect(store.latestReading("claude")).toEqual(merged);
    expect(store.latestReading("claude")?.weekly?.usedPercent).toBe(30);
    expect(store.latestReading("codex")?.fiveHour?.usedPercent).toBe(5);
  });
});

describe("passes", () => {
  it("returns the newest pass and keeps a bounded history", () => {
    expect(store.latestPass()).toBeNull();
    for (let i = 0; i < KEEP_AGENT_PASSES + 3; i++) {
      store.savePass({ startedAt: later(i).toISOString(), finishedAt: later(i).toISOString(), failed: i % 2 === 0, summary: { agents: [{ agent: "claude", outcome: "no-issue" }], warnings: [] } });
    }
    const last = store.latestPass();
    expect(last).toMatchObject({ startedAt: later(KEEP_AGENT_PASSES + 2).toISOString(), failed: true });
    expect(last?.summary.agents).toEqual([{ agent: "claude", outcome: "no-issue" }]);
  });
});

describe("lease", () => {
  it("lets one holder have it, renew it, and give it back", () => {
    expect(store.acquireLease("web", T0, 5 * 60_000)).toEqual({ acquired: true });
    const refused = store.acquireLease("cli", later(1), 5 * 60_000);
    expect(refused).toMatchObject({ acquired: false, heldBy: { holder: "web" } });
    // Renewing keeps the original takenAt and moves the expiry.
    expect(store.acquireLease("web", later(4), 5 * 60_000)).toEqual({ acquired: true });
    expect(store.currentLease(later(4))).toEqual({ holder: "web", takenAt: T0.toISOString(), expiresAt: later(9).toISOString() });
    expect(store.acquireLease("cli", later(6), 5 * 60_000).acquired).toBe(false);

    store.releaseLease("cli"); // not the holder: nothing happens
    expect(store.currentLease(later(6))?.holder).toBe("web");
    store.releaseLease("web");
    expect(store.currentLease(later(6))).toBeNull();
    expect(store.acquireLease("cli", later(6), 5 * 60_000).acquired).toBe(true);
  });

  it("lapses, so a crashed holder does not block the scheduler", () => {
    store.acquireLease("crashed", T0, 5 * 60_000);
    expect(store.currentLease(later(5))).toBeNull();
    expect(store.acquireLease("web", later(5), 5 * 60_000)).toEqual({ acquired: true });
    expect(store.currentLease(later(5))).toMatchObject({ holder: "web", takenAt: later(5).toISOString() });
  });

  it("is separate from the Dependabot lease in the same database", () => {
    const dependabot = new DependabotStore(store.dbPath);
    expect(dependabot.acquireLease("web", T0, 60_000).acquired).toBe(true);
    expect(store.acquireLease("cli", T0, 60_000).acquired).toBe(true);
  });
});
