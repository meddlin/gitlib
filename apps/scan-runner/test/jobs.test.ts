import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodeResult, ImageResult, InfrastructureResult, JobEvent, JobRequest, MatchResult, SbomResult, SecretsResult } from "../src/contract.js";
import { JobQueue, type JobContext, type JobHandlers, type JobQueueOptions } from "../src/jobs.js";
import { cleanTemps, tempDir } from "./helpers.js";

let scratch: string;
beforeEach(async () => {
  scratch = await tempDir("scratch");
});
afterEach(cleanTemps);

const SHA = "a".repeat(40);
const sbomRequest = (jobId: string, timeoutSeconds?: number): JobRequest => ({
  jobId,
  type: "sbom",
  repo: { path: "octo/demo" },
  commit: SHA,
  ...(timeoutSeconds ? { timeoutSeconds } : {}),
});

function sbomResult(jobId: string): SbomResult {
  return {
    jobId,
    type: "sbom",
    repo: { path: "octo/demo" },
    commit: SHA,
    tool: { name: "syft", version: "1.57.2" },
    format: "cyclonedx-json",
    sbom: { bomFormat: "CycloneDX" },
    skippedSymlinks: 0,
    startedAt: "2026-12-14T12:00:00.000Z",
    finishedAt: "2026-12-14T12:00:01.000Z",
  };
}

/** Handlers whose behaviour each test scripts; every call leaves a file in its job directory. */
class Handlers implements JobHandlers {
  readonly seen: { jobId: string; jobDir: string }[] = [];
  behaviour: (ctx: JobContext, jobId: string) => Promise<void> = async () => {};

  async sbom(request: Extract<JobRequest, { type: "sbom" }>, ctx: JobContext): Promise<SbomResult> {
    this.seen.push({ jobId: request.jobId, jobDir: ctx.jobDir });
    await writeFile(join(ctx.jobDir, "work.txt"), "scratch");
    await mkdir(join(ctx.jobDir, "src", "deep"), { recursive: true });
    ctx.log(`working on ${request.jobId}`);
    await this.behaviour(ctx, request.jobId);
    return sbomResult(request.jobId);
  }

  async match(): Promise<MatchResult> {
    throw new Error("not used");
  }

  async code(): Promise<CodeResult> {
    throw new Error("not used");
  }

  async infrastructure(): Promise<InfrastructureResult> {
    throw new Error("not used");
  }

  async image(): Promise<ImageResult> {
    throw new Error("not used");
  }

  async secrets(): Promise<SecretsResult> {
    throw new Error("not used");
  }
}

const untilAborted = (ctx: JobContext) =>
  new Promise<void>((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true }));

async function queue(handlers: Handlers, overrides: Partial<JobQueueOptions> = {}): Promise<JobQueue> {
  const q = new JobQueue({ handlers, scratchDir: scratch, defaultTimeoutSeconds: 60, stopGraceMs: 100, ...overrides });
  await q.init();
  return q;
}

function events(q: JobQueue, jobId: string): Promise<JobEvent[]> {
  return new Promise((resolve) => {
    const list: JobEvent[] = [];
    q.subscribe(jobId, (event) => {
      list.push(event);
      if (event.type === "done") resolve(list);
    });
  });
}

const jobDirs = () => readdir(join(scratch, "jobs"));

describe("JobQueue", () => {
  it("runs a job in its own directory, stores the result, and deletes the directory", async () => {
    const handlers = new Handlers();
    const q = await queue(handlers);
    expect(q.submit(sbomRequest("job-1"))).toEqual({ ok: true, jobId: "job-1" });
    expect(q.status("job-1")?.state).toBe("queued");
    const list = await events(q, "job-1");
    expect(list).toEqual([
      { type: "log", text: "working on job-1" },
      { type: "done", state: "succeeded" },
    ]);
    expect(handlers.seen[0]?.jobDir).toBe(join(scratch, "jobs", "job-1"));
    expect(await jobDirs()).toEqual([]);
    const status = q.status("job-1")!;
    expect(Object.keys(status).sort()).toEqual(["finishedAt", "jobId", "queuedAt", "startedAt", "state", "type"]);
    const lookup = q.result("job-1");
    expect(lookup).toMatchObject({ found: true, state: "succeeded" });
    const text = await readFile(join(scratch, "results", "job-1.json"), "utf8");
    expect(JSON.parse(text)).toEqual(sbomResult("job-1"));
  });

  it("runs one job at a time, in order", async () => {
    const handlers = new Handlers();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    handlers.behaviour = async (_ctx, jobId) => {
      order.push(`start ${jobId}`);
      if (jobId === "a") await gate;
      order.push(`end ${jobId}`);
    };
    const q = await queue(handlers);
    q.submit(sbomRequest("a"));
    q.submit(sbomRequest("b"));
    q.submit(sbomRequest("c"));
    await new Promise((r) => setTimeout(r, 50));
    expect(q.runningId()).toBe("a");
    expect(q.queued()).toBe(2);
    expect(q.status("b")?.state).toBe("queued");
    release();
    await events(q, "c");
    expect(order).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("deletes the job directory when the handler fails", async () => {
    const handlers = new Handlers();
    handlers.behaviour = async () => {
      throw new Error("syft failed: boom");
    };
    const q = await queue(handlers);
    q.submit(sbomRequest("job-1"));
    const list = await events(q, "job-1");
    expect(list.at(-1)).toEqual({ type: "done", state: "failed", error: "syft failed: boom" });
    expect(await jobDirs()).toEqual([]);
    expect(q.result("job-1")).toEqual({ found: true, state: "failed", error: "syft failed: boom" });
  });

  it("times a job out, stops it, and deletes its directory", async () => {
    const handlers = new Handlers();
    handlers.behaviour = untilAborted;
    const q = await queue(handlers, { secondMs: 20 });
    q.submit(sbomRequest("job-1", 5));
    const list = await events(q, "job-1");
    expect(list.at(-1)).toEqual({ type: "done", state: "failed", error: "Timed out after 5 seconds" });
    expect(await jobDirs()).toEqual([]);
  });

  it("moves on from a handler that ignores the stop, after the grace period", async () => {
    const handlers = new Handlers();
    handlers.behaviour = (_ctx, jobId) => (jobId === "job-1" ? new Promise(() => {}) : Promise.resolve());
    const q = await queue(handlers, { secondMs: 20 });
    q.submit(sbomRequest("job-1", 1));
    q.submit(sbomRequest("job-2"));
    await events(q, "job-2");
    expect(q.status("job-1")).toMatchObject({ state: "failed", error: "Timed out after 1 seconds" });
    expect(await jobDirs()).toEqual([]);
  });

  it("cancels a running job and a queued one", async () => {
    const handlers = new Handlers();
    handlers.behaviour = untilAborted;
    const q = await queue(handlers);
    q.submit(sbomRequest("running"));
    q.submit(sbomRequest("waiting"));
    await new Promise((r) => setTimeout(r, 50));
    expect(await q.cancel("waiting")).toMatchObject({ state: "cancelled", error: "Cancelled" });
    expect(handlers.seen.map((s) => s.jobId)).toEqual(["running"]);
    expect(await q.cancel("running")).toMatchObject({ state: "cancelled" });
    expect(await jobDirs()).toEqual([]);
    expect(await q.cancel("nope")).toBeUndefined();
  });

  it("refuses a duplicate job id and a full queue", async () => {
    const handlers = new Handlers();
    handlers.behaviour = untilAborted;
    const q = await queue(handlers, { maxQueued: 1 });
    q.submit(sbomRequest("a"));
    await new Promise((r) => setTimeout(r, 20));
    expect(q.submit(sbomRequest("a"))).toMatchObject({ ok: false, status: 409 });
    expect(q.submit(sbomRequest("b"))).toEqual({ ok: true, jobId: "b" });
    expect(q.submit(sbomRequest("c"))).toMatchObject({ ok: false, status: 503 });
    await q.cancelAll();
  });

  it("forgets the oldest finished jobs and their results", async () => {
    const q = await queue(new Handlers(), { keepFinished: 2 });
    for (const id of ["a", "b", "c"]) {
      q.submit(sbomRequest(id));
      await events(q, id);
    }
    q.submit(sbomRequest("d"));
    await events(q, "d");
    await new Promise((r) => setTimeout(r, 20));
    expect(q.status("a")).toBeUndefined();
    expect(existsSync(join(scratch, "results", "a.json"))).toBe(false);
    expect(q.status("c")?.state).toBe("succeeded");
  });

  it("clears leftovers of a previous process on start", async () => {
    await mkdir(join(scratch, "jobs", "old-job", "src"), { recursive: true });
    await mkdir(join(scratch, "results"), { recursive: true });
    await writeFile(join(scratch, "results", "old-job.json"), "{}");
    await queue(new Handlers());
    expect(await jobDirs()).toEqual([]);
    expect(await readdir(join(scratch, "results"))).toEqual([]);
  });
});
