import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_LEASE_TTL_MS,
  AGENT_PASS_RETRY_MS,
  AgentOrchestrator,
  AgentScheduler,
  AgentStore,
  AgentWorkerError,
  isPassDue,
  nextPassAt,
  passIntervalMs,
  type AgentPassSummary,
  type AgentSchedulerHost,
  type AgentSettings,
  type StoredAgentJob,
} from "../src/index.js";
import { FakeIssueBackend, FakeWorker, REPO, issue, reading, settings } from "./agents-fixtures.js";
import { Fixture } from "./fixture.js";

const T0 = new Date("2026-12-10T12:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const HOUR = 60;

describe("isPassDue", () => {
  const S = settings({ checkEveryHours: 2 });
  const pass = (startedMinutes: number, failed = false) => ({ startedAt: at(startedMinutes).toISOString(), finishedAt: at(startedMinutes + 1).toISOString(), failed });

  it("is due with no pass yet", () => {
    expect(isPassDue(null, T0, S)).toBe(true);
    expect(nextPassAt(null, S)).toBeNull();
  });

  it("is due check_every_hours after the last pass started", () => {
    expect(isPassDue(pass(0), at(2 * HOUR - 1), S)).toBe(false);
    expect(isPassDue(pass(0), at(2 * HOUR), S)).toBe(true);
    expect(nextPassAt(pass(0), S)).toEqual(at(2 * HOUR));
    expect(isPassDue(pass(0), at(1 * HOUR), settings({ checkEveryHours: 1 }))).toBe(true);
  });

  it("retries a failed pass sooner", () => {
    expect(isPassDue(pass(0, true), at(1 + 29), S)).toBe(false);
    expect(isPassDue(pass(0, true), at(1 + AGENT_PASS_RETRY_MS / 60_000), S)).toBe(true);
    expect(nextPassAt(pass(0, true), S)).toEqual(at(31));
  });

  it("keeps check_every_hours within 1–24", () => {
    expect(passIntervalMs({ checkEveryHours: 0 })).toBe(3_600_000);
    expect(passIntervalMs({ checkEveryHours: 100 })).toBe(24 * 3_600_000);
    expect(passIntervalMs({ checkEveryHours: Number.NaN })).toBe(2 * 3_600_000);
  });

  it("treats an unreadable start time as due", () => {
    expect(isPassDue({ startedAt: "?", finishedAt: "?", failed: false }, T0, S)).toBe(true);
  });
});

describe("AgentScheduler", () => {
  let fx: Fixture;
  let store: AgentStore;
  let current: AgentSettings;
  let clock: Date;
  let passes: number;
  let reconciles: number;
  let cancels: number;
  let nextPass: () => Promise<AgentPassSummary>;

  const host = (): AgentSchedulerHost => ({
    settings: () => current,
    store,
    orchestrator: {
      runPass: () => {
        passes++;
        return nextPass();
      },
      reconcile: async () => void reconciles++,
      cancelAll: async () => {
        cancels++;
        return [] as StoredAgentJob[];
      },
    },
  });
  const scheduler = (holder: string) => new AgentScheduler(host(), { holder, now: () => clock });

  beforeEach(() => {
    fx = new Fixture();
    store = new AgentStore(path.join(fx.appHome, "gitlib.db"));
    current = settings();
    clock = T0;
    passes = 0;
    reconciles = 0;
    cancels = 0;
    nextPass = async () => ({ agents: [{ agent: "claude", outcome: "no-issue" }], warnings: [] });
  });
  afterEach(() => fx.cleanup());

  it("runs a pass when one is due, then waits for the interval", async () => {
    const web = scheduler("web");
    expect(await web.tick(T0)).toBe("ran");
    expect(store.latestPass()).toMatchObject({ startedAt: T0.toISOString(), failed: false });
    expect(await web.tick(at(1))).toBe("idle");
    expect(await web.tick(at(2 * HOUR - 1))).toBe("idle");
    expect(await web.tick(at(2 * HOUR))).toBe("ran");
    expect(passes).toBe(2);
    // Running jobs are looked after on every tick, due or not.
    expect(reconciles).toBe(4);
  });

  it("reads due-ness from stored passes, so a restart neither repeats nor skips a pass", async () => {
    expect(await scheduler("web-1").tick(T0)).toBe("ran");
    store.releaseLease("web-1");
    const restarted = scheduler("web-2");
    expect(await restarted.tick(at(5))).toBe("idle");
    expect(await restarted.tick(at(2 * HOUR))).toBe("ran");
  });

  it("lets only the lease holder run, until its lease lapses", async () => {
    const web = scheduler("web");
    const cli = scheduler("cli");
    expect(await web.tick(T0)).toBe("ran");
    expect(await cli.tick(at(1))).toBe("leased-elsewhere");
    expect(reconciles).toBe(1);
    // The web server keeps renewing; the CLI stays out even after the first TTL would have run out.
    for (let minute = 2; minute <= 10; minute++) expect(await web.tick(at(minute))).toBe("idle");
    expect(await cli.tick(at(10))).toBe("leased-elsewhere");
    // The web server dies: after the TTL the CLI takes over.
    expect(await cli.tick(new Date(at(10).getTime() + AGENT_LEASE_TTL_MS))).toBe("idle");
    expect(store.currentLease(new Date(at(10).getTime() + AGENT_LEASE_TTL_MS))?.holder).toBe("cli");
  });

  it("gives the lease back when stopped", async () => {
    const web = scheduler("web");
    await web.tick(T0);
    web.stop();
    expect(store.currentLease(at(1))).toBeNull();
    expect(await scheduler("cli").tick(at(1))).toBe("idle");
  });

  it("records a failed pass and retries it after the back-off", async () => {
    nextPass = async () => {
      throw new AgentWorkerError("The agent worker cannot be asked for work: ECONNREFUSED");
    };
    const web = scheduler("web");
    expect(await web.tick(T0)).toBe("failed");
    expect(web.state).toEqual({ lastAttemptAt: T0.toISOString(), lastError: "The agent worker cannot be asked for work: ECONNREFUSED" });
    expect(store.latestPass()).toMatchObject({ failed: true, summary: { agents: [], warnings: ["The agent worker cannot be asked for work: ECONNREFUSED"] } });
    expect(await web.tick(at(10))).toBe("idle");
    nextPass = async () => ({ agents: [], warnings: [] });
    expect(await web.tick(new Date(T0.getTime() + AGENT_PASS_RETRY_MS))).toBe("ran");
    expect(web.state.lastError).toBeNull();
  });

  it("marks a pass with an agent error as failed so it is retried sooner", async () => {
    nextPass = async () => ({ agents: [{ agent: "codex", outcome: "error", detail: "GitHub is down" }], warnings: [] });
    const web = scheduler("web");
    expect(await web.tick(T0)).toBe("ran");
    expect(store.latestPass()?.failed).toBe(true);
    expect(web.state.lastError).toBe("codex: GitHub is down");
  });

  it("rethrows a bug instead of hiding it", async () => {
    nextPass = async () => {
      throw new TypeError("undefined is not a function");
    };
    await expect(scheduler("web").tick(T0)).rejects.toThrow(TypeError);
  });

  it("when agents are off: runs nothing, releases the lease, and cancels active jobs", async () => {
    const web = scheduler("web");
    await web.tick(T0);
    current = settings({ enabled: false });
    expect(await web.tick(at(1))).toBe("disabled");
    expect(store.currentLease(at(1))).toBeNull();
    expect(cancels).toBe(0);
    store.createJob({ repo: REPO, issueNumber: 1, issueTitle: "t", issueUrl: "u", agent: "claude", trigger: "manual", usageAtStart: null }, at(1));
    expect(await web.tick(at(2))).toBe("disabled");
    expect(cancels).toBe(1);
    expect(passes).toBe(1);
  });

  it("does not run two ticks at once", async () => {
    let release!: () => void;
    nextPass = () => new Promise((resolve) => (release = () => resolve({ agents: [], warnings: [] })));
    const web = scheduler("web");
    const first = web.tick(T0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await web.tick(T0)).toBe("busy");
    release();
    expect(await first).toBe("ran");
  });
});

describe("AgentScheduler with the real orchestrator", () => {
  it("hands a labelled issue to the worker on the first tick and not again while it runs", async () => {
    const fx = new Fixture();
    try {
      const store = new AgentStore(path.join(fx.appHome, "gitlib.db"));
      const backend = new FakeIssueBackend();
      const worker = new FakeWorker();
      const current = settings({ local: { enabled: false, model: "", host: "" }, codex: { enabled: false, model: "" } });
      store.saveReading(reading({ five: 10, week: 10, at: T0.toISOString() }));
      backend.add(issue({ number: 8, labels: ["agent:claude"] }));
      const orchestrator = new AgentOrchestrator({ store, backend, worker, settings: () => current, repos: () => [REPO], now: () => T0, sleep: async () => {} });
      const web = new AgentScheduler({ settings: () => current, store, orchestrator }, { holder: "web", now: () => T0 });

      expect(await web.tick(T0)).toBe("ran");
      expect(worker.submitted.map((request) => request.issue.number)).toEqual([8]);
      expect(backend.labelsOf(REPO, 8)).toEqual(["agent:claude", "agent:working"]);
      expect(store.latestPass()?.summary.agents).toEqual([
        expect.objectContaining({ agent: "claude", outcome: "started", issueNumber: 8 }),
        { agent: "codex", outcome: "disabled" },
        { agent: "local", outcome: "disabled" },
      ]);
      expect(await web.tick(at(2 * HOUR))).toBe("ran");
      expect(worker.submitted).toHaveLength(1);

      worker.closeAll();
      await orchestrator.idle();
    } finally {
      fx.cleanup();
    }
  });
});
