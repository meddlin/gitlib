import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodeResult, HealthResponse, ImageResult, InfrastructureResult, JobEvent, JobRequest, MatchResult, OsvStatus, SbomResult, SecretsResult } from "../src/contract.js";
import { JobQueue, type JobContext, type JobHandlers } from "../src/jobs.js";
import { createRunnerServer } from "../src/server.js";
import { cleanTemps, tempDir } from "./helpers.js";

const SHA = "b".repeat(40);
let server: Server | undefined;
let refreshes = 0;

const OSV: OsvStatus = {
  refreshHours: 24,
  refreshing: false,
  ecosystems: [{ ecosystem: "npm", database: null, checkedAt: null, lastError: null }],
};

class Handlers implements JobHandlers {
  hold: Promise<void> | undefined;
  async sbom(request: Extract<JobRequest, { type: "sbom" }>, ctx: JobContext): Promise<SbomResult> {
    ctx.log("copying");
    if (this.hold) await this.hold;
    return {
      jobId: request.jobId,
      type: "sbom",
      repo: request.repo,
      commit: request.commit,
      tool: { name: "syft", version: "1.57.2" },
      format: "cyclonedx-json",
      sbom: { bomFormat: "CycloneDX", components: [] },
      skippedSymlinks: 0,
      startedAt: "2026-12-14T12:00:00.000Z",
      finishedAt: "2026-12-14T12:00:01.000Z",
    };
  }
  async match(request: Extract<JobRequest, { type: "match" }>): Promise<MatchResult> {
    throw new Error(`no database for ${request.jobId}`);
  }
  async code(request: Extract<JobRequest, { type: "code" }>): Promise<CodeResult> {
    throw new Error(`no rules for ${request.jobId}`);
  }
  async infrastructure(request: Extract<JobRequest, { type: "infrastructure" }>): Promise<InfrastructureResult> {
    throw new Error(`no trivy for ${request.jobId}`);
  }
  async image(request: Extract<JobRequest, { type: "image" }>): Promise<ImageResult> {
    throw new Error(`no registry for ${request.jobId}`);
  }
  async secrets(): Promise<SecretsResult> {
    throw new Error("not used");
  }
}

let handlers: Handlers;
let base: string;

beforeEach(async () => {
  handlers = new Handlers();
  refreshes = 0;
  const jobs = new JobQueue({ handlers, scratchDir: await tempDir("scratch"), defaultTimeoutSeconds: 60, stopGraceMs: 50 });
  await jobs.init();
  server = createRunnerServer({
    jobs,
    osv: { status: () => OSV, refresh: () => void refreshes++ },
    tools: async () => ({ git: "2.39.5", syft: "1.57.2", osvScanner: null, gitleaks: "8.30.1" }),
    secretKey: async () => ({ id: null, error: "The secret-hashing key is not at /appsec-key/secret-hash.key." }),
    maxRequestBytes: 64 * 1024,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await cleanTemps();
});

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function ndjson(res: Response): Promise<JobEvent[]> {
  return (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JobEvent);
}

const sbomJob = { jobId: "job-1", type: "sbom", repo: { path: "octo/demo" }, commit: SHA };

describe("HTTP contract", () => {
  it("POST /jobs → 202; events end with done; GET /jobs/:id and /result have the documented shapes", async () => {
    const res = await post("/jobs", sbomJob);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId: "job-1" });

    const events = await fetch(`${base}/jobs/job-1/events`);
    expect(events.headers.get("content-type")).toMatch(/application\/x-ndjson/);
    expect(await ndjson(events)).toEqual([
      { type: "log", text: "copying" },
      { type: "done", state: "succeeded" },
    ]);

    const status = await (await fetch(`${base}/jobs/job-1`)).json();
    expect(status).toMatchObject({ jobId: "job-1", type: "sbom", state: "succeeded" });
    for (const key of ["queuedAt", "startedAt", "finishedAt"]) expect(new Date(status[key]).toISOString()).toBe(status[key]);

    const result = await fetch(`${base}/jobs/job-1/result`);
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toMatch(/application\/json/);
    expect(await result.json()).toMatchObject({ jobId: "job-1", type: "sbom", tool: { name: "syft" }, sbom: { bomFormat: "CycloneDX" } });
  });

  it("GET /result is 409 until the job succeeds, with the job's error after a failure", async () => {
    let release!: () => void;
    handlers.hold = new Promise((resolve) => (release = resolve));
    await post("/jobs", sbomJob);
    const early = await fetch(`${base}/jobs/job-1/result`);
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ state: expect.stringMatching(/queued|running/) });
    release();
    await ndjson(await fetch(`${base}/jobs/job-1/events`));

    await post("/jobs", { jobId: "job-2", type: "match", sbom: { bomFormat: "CycloneDX", components: [] } });
    await ndjson(await fetch(`${base}/jobs/job-2/events`));
    const failed = await fetch(`${base}/jobs/job-2/result`);
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ error: "Job job-2 failed: no database for job-2", state: "failed" });
  });

  it("rejects malformed requests with 400 and oversized ones with 413", async () => {
    for (const body of [
      {},
      { ...sbomJob, commit: "HEAD" },
      { ...sbomJob, repo: { path: "../../etc" } },
      { ...sbomJob, type: "secrets" },
      { jobId: "m", type: "match", sbom: { spdxVersion: "2.3" } },
    ]) {
      const res = await post("/jobs", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    const notJson = await fetch(`${base}/jobs`, { method: "POST", body: "{" });
    expect(notJson.status).toBe(400);
    const huge = await post("/jobs", { jobId: "big", type: "match", sbom: { bomFormat: "CycloneDX", pad: "x".repeat(70 * 1024) } });
    expect(huge.status).toBe(413);
  });

  it("409 for a duplicate job id; 404 for unknown jobs; 405 for wrong methods", async () => {
    let release!: () => void;
    handlers.hold = new Promise((resolve) => (release = resolve));
    expect((await post("/jobs", sbomJob)).status).toBe(202);
    expect((await post("/jobs", sbomJob)).status).toBe(409);
    release();
    expect((await fetch(`${base}/jobs/nope`)).status).toBe(404);
    expect((await fetch(`${base}/jobs/nope/result`)).status).toBe(404);
    expect((await fetch(`${base}/jobs/nope/events`)).status).toBe(404);
    expect((await post("/jobs/nope/cancel", {})).status).toBe(404);
    expect((await fetch(`${base}/jobs`)).status).toBe(405);
    expect((await fetch(`${base}/osv/refresh`)).status).toBe(405);
    expect((await post("/health", {})).status).toBe(405);
    expect((await fetch(`${base}/nothing`)).status).toBe(404);
  });

  it("POST /jobs/:id/cancel returns the final status", async () => {
    handlers.hold = new Promise(() => {});
    await post("/jobs", sbomJob);
    const res = await post("/jobs/job-1/cancel", {});
    expect(res.status).toBe(200);
    // The handler ignores the stop; the queue gives up on it after the grace period.
    expect(await res.json()).toMatchObject({ jobId: "job-1", state: "cancelled", error: "Cancelled" });
  });

  it("GET /health reports the queue, the tools and the OSV snapshots; /livez is cheap", async () => {
    const health = (await (await fetch(`${base}/health`)).json()) as HealthResponse;
    expect(health).toEqual({
      running: null,
      queued: 0,
      tools: { git: "2.39.5", syft: "1.57.2", osvScanner: null, gitleaks: "8.30.1" },
      osv: OSV,
      secretKey: { id: null, error: "The secret-hashing key is not at /appsec-key/secret-hash.key." },
    });
    expect(await (await fetch(`${base}/livez`)).json()).toEqual({ ok: true });
  });

  it("POST /osv/refresh starts a check and answers at once", async () => {
    const res = await post("/osv/refresh", {});
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual(OSV);
    expect(refreshes).toBe(1);
  });
});
