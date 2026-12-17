import { describe, expect, it } from "vitest";
import {
  DEFAULT_SCAN_RUNNER_URL,
  ScanJobFailedError,
  ScanRunnerBusyError,
  ScanRunnerClient,
  ScanRunnerError,
  checkScanRunner,
  healthProblems,
  parseHealth,
  parseJobEvent,
  parseJobResult,
  runScanJob,
  runnerRepoPath,
  scanRunnerUrlFromEnv,
  type JobEvent,
  type MatchJobRequest,
  type SbomJobRequest,
} from "../src/index.js";
import { CODE_RESULT, COMMIT, FakeScanRunner, HEALTH, MATCH_RESULT, OSV_STATUS, SBOM_RESULT } from "./scan-runner-fixtures.js";

interface Seen {
  url: string;
  method: string;
  body: unknown;
}

/** A fetch that answers from `routes` ("METHOD /path") and records what it was asked. */
function fakeFetch(routes: Record<string, () => Response>): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    seen.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${new URL(url).pathname}`];
    if (!route) return json({ error: "Not found" }, 404);
    return route();
  };
  return { fetch: impl as typeof fetch, seen };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A response whose body arrives in the given chunks, as a slow stream would. */
function chunked(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
}

const SBOM_JOB: SbomJobRequest = { jobId: "sbom-1", type: "sbom", repo: { path: "octo/demo" }, commit: COMMIT };
const MATCH_JOB: MatchJobRequest = { jobId: "match-1", type: "match", sbom: SBOM_RESULT.sbom };
const STATUS = { jobId: "sbom-1", type: "sbom", state: "running", queuedAt: "2026-12-14T12:00:00.000Z", startedAt: "2026-12-14T12:00:01.000Z" };

describe("ScanRunnerClient", () => {
  it("talks to http://scan-runner:4200 unless given another address", async () => {
    const { fetch, seen } = fakeFetch({ "GET /health": () => json(HEALTH) });
    await new ScanRunnerClient(undefined, { fetch }).health();
    await new ScanRunnerClient("http://127.0.0.1:4299/", { fetch }).health();
    expect(DEFAULT_SCAN_RUNNER_URL).toBe("http://scan-runner:4200");
    expect(seen.map((item) => item.url)).toEqual(["http://scan-runner:4200/health", "http://127.0.0.1:4299/health"]);
  });

  it("POST /jobs sends the request as given and reads 202 { jobId }", async () => {
    const { fetch, seen } = fakeFetch({ "POST /jobs": () => json({ jobId: "sbom-1" }, 202) });
    expect(await new ScanRunnerClient("http://r", { fetch }).submit(SBOM_JOB)).toEqual({ jobId: "sbom-1" });
    expect(seen).toEqual([{ url: "http://r/jobs", method: "POST", body: SBOM_JOB }]);
  });

  it("turns 409 and 503 into ScanRunnerBusyError and other refusals into ScanRunnerError", async () => {
    const answer = (status: number, error: string) =>
      new ScanRunnerClient("http://r", { fetch: fakeFetch({ "POST /jobs": () => json({ error }, status) }).fetch });
    await expect(answer(409, "Job sbom-1 already exists").submit(SBOM_JOB)).rejects.toThrow(ScanRunnerBusyError);
    await expect(answer(503, "The queue is full (100 jobs waiting); try again later").submit(SBOM_JOB)).rejects.toThrow(
      "The scan runner refused job sbom-1: The queue is full (100 jobs waiting); try again later.",
    );
    const bad = answer(400, "commit must be a full commit id");
    await expect(bad.submit(SBOM_JOB)).rejects.toThrow("The scan runner refused job sbom-1 (400): commit must be a full commit id.");
    await expect(bad.submit(SBOM_JOB)).rejects.not.toThrow(ScanRunnerBusyError);
    const noId = new ScanRunnerClient("http://r", { fetch: fakeFetch({ "POST /jobs": () => json({}, 202) }).fetch });
    await expect(noId.submit(SBOM_JOB)).rejects.toThrow("accepted the job but sent no job id");
  });

  it("reports an unreachable or silent runner in words, naming its address", async () => {
    const refused = (async () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    }) as unknown as typeof fetch;
    await expect(new ScanRunnerClient(undefined, { fetch: refused }).health()).rejects.toThrow(
      "Could not reach the scan runner at http://scan-runner:4200 (ENOTFOUND).",
    );
    const silent = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
    await expect(new ScanRunnerClient("http://r", { fetch: silent, timeoutMs: 20 }).health()).rejects.toThrow(
      "Could not reach the scan runner at http://r (no answer within 0.02 seconds).",
    );
  });

  it("lets the caller's abort through as it is", async () => {
    const controller = new AbortController();
    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as typeof fetch;
    const pending = new ScanRunnerClient("http://r", { fetch: hang }).health(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    await expect(pending).rejects.not.toThrow(ScanRunnerError);
  });

  it("GET /jobs/:id reads the status, null for an unknown job, and refuses an unreadable one", async () => {
    const { fetch, seen } = fakeFetch({ "GET /jobs/sbom-1": () => json({ ...STATUS, extra: "dropped" }), "GET /jobs/odd": () => json({ jobId: "odd" }) });
    const client = new ScanRunnerClient("http://r", { fetch });
    expect(await client.status("sbom-1")).toEqual(STATUS);
    expect(await client.status("other")).toBeNull();
    await expect(client.status("odd")).rejects.toThrow("The scan runner sent a job status gitlib cannot read.");
    expect(seen[0]?.url).toBe("http://r/jobs/sbom-1");
  });

  it("GET /jobs/:id/events yields each NDJSON event, across chunk boundaries, skipping what it cannot read", async () => {
    const lines = ['{"type":"log","text":"copying commit"}\n{"type":"lo', 'g","text":"running syft"}\n', "\n", "not json\n", '{"type":"mystery"}\n', '{"type":"done","state":"succeeded"}'];
    const client = new ScanRunnerClient("http://r", { fetch: fakeFetch({ "GET /jobs/sbom-1/events": () => chunked(lines) }).fetch });
    const events: JobEvent[] = [];
    for await (const event of client.events("sbom-1")) events.push(event);
    expect(events).toEqual([
      { type: "log", text: "copying commit" },
      { type: "log", text: "running syft" },
      { type: "done", state: "succeeded" },
    ]);
  });

  it("refuses to stream events for an unknown job", async () => {
    const client = new ScanRunnerClient("http://r", { fetch: fakeFetch({}).fetch });
    await expect(async () => {
      for await (const _ of client.events("nope")) void _;
    }).rejects.toThrow("The scan runner does not know job nope.");
  });

  it("GET /jobs/:id/result reads sbom and match results, and null for an unknown job", async () => {
    const { fetch } = fakeFetch({ "GET /jobs/sbom-1/result": () => json(SBOM_RESULT), "GET /jobs/match-1/result": () => json(MATCH_RESULT) });
    const client = new ScanRunnerClient("http://r", { fetch });
    expect(await client.result("sbom-1")).toEqual(SBOM_RESULT);
    expect(await client.result("match-1")).toEqual(MATCH_RESULT);
    expect(await client.result("gone")).toBeNull();
  });

  it("turns a 409 from /result into ScanJobFailedError with the runner's reason", async () => {
    const { fetch } = fakeFetch({
      "GET /jobs/f/result": () => json({ error: "Job f failed: syft exited with status 1", state: "failed" }, 409),
      "GET /jobs/c/result": () => json({ error: "Job c is cancelled", state: "cancelled" }, 409),
      "GET /jobs/r/result": () => json({ error: "Job r is running", state: "running" }, 409),
    });
    const client = new ScanRunnerClient("http://r", { fetch });
    const failed = await client.result("f").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ScanJobFailedError);
    expect(failed).toMatchObject({ jobId: "f", state: "failed", reason: "syft exited with status 1", message: "Scan job f failed: syft exited with status 1" });
    await expect(client.result("c")).rejects.toMatchObject({ state: "cancelled", reason: null, message: "Scan job c cancelled." });
    await expect(client.result("r")).rejects.toThrow("Scan job r has not finished (running).");
  });

  it("refuses a result it cannot read, or one for another job", async () => {
    const { fetch } = fakeFetch({
      "GET /jobs/a/result": () => json({ ...SBOM_RESULT, jobId: "a", commit: "HEAD" }),
      "GET /jobs/b/result": () => json({ ...MATCH_RESULT, jobId: "b", databases: [{ ecosystem: "npm" }] }),
      "GET /jobs/c/result": () => json({ ...SBOM_RESULT, jobId: "someone-else" }),
    });
    const client = new ScanRunnerClient("http://r", { fetch });
    await expect(client.result("a")).rejects.toThrow("The scan runner sent a job result gitlib cannot read.");
    await expect(client.result("b")).rejects.toThrow("cannot read");
    await expect(client.result("c")).rejects.toThrow("sent the result of job someone-else when asked for c");
  });

  it("POST /jobs/:id/cancel returns the status, or null for an unknown job", async () => {
    const { fetch, seen } = fakeFetch({ "POST /jobs/sbom-1/cancel": () => json({ ...STATUS, state: "cancelled", finishedAt: "2026-12-14T12:00:05.000Z" }) });
    const client = new ScanRunnerClient("http://r", { fetch });
    expect(await client.cancel("sbom-1")).toMatchObject({ state: "cancelled", finishedAt: "2026-12-14T12:00:05.000Z" });
    expect(await client.cancel("other")).toBeNull();
    expect(seen.map((item) => item.method)).toEqual(["POST", "POST"]);
  });

  it("GET /health and POST /osv/refresh read tools and snapshots", async () => {
    const { fetch, seen } = fakeFetch({ "GET /health": () => json(HEALTH), "POST /osv/refresh": () => json(OSV_STATUS, 202) });
    const client = new ScanRunnerClient("http://r", { fetch });
    expect(await client.health()).toEqual(HEALTH);
    expect(await client.refreshOsv()).toEqual(OSV_STATUS);
    expect(seen.map((item) => `${item.method} ${item.url}`)).toEqual(["GET http://r/health", "POST http://r/osv/refresh"]);
    const odd = new ScanRunnerClient("http://r", { fetch: fakeFetch({ "GET /health": () => json({ ...HEALTH, tools: { git: 1 } }) }).fetch });
    await expect(odd.health()).rejects.toThrow("The scan runner sent a health report gitlib cannot read.");
  });
});

describe("parsers", () => {
  it("keep nulls the contract allows and refuse wrong types", () => {
    expect(parseHealth({ ...HEALTH, running: "sbom-1", tools: { git: null, syft: null, osvScanner: null } })).toMatchObject({
      running: "sbom-1",
      tools: { git: null, syft: null, osvScanner: null },
    });
    expect(parseHealth({ ...HEALTH, queued: -1 })).toBeNull();
    expect(parseJobEvent({ type: "done", state: "failed", error: "boom" })).toEqual({ type: "done", state: "failed", error: "boom" });
    expect(parseJobEvent({ type: "done", state: "exploded" })).toBeNull();
    expect(parseJobResult({ ...MATCH_RESULT, outcome: "maybe" })).toBeNull();
    expect(parseJobResult({ ...MATCH_RESULT, databases: [{ ...MATCH_RESULT.databases[0], feedNewest: null }] })).toMatchObject({ databases: [{ feedNewest: null }] });
    expect(parseJobResult({ ...SBOM_RESULT, sbom: { bomFormat: "SPDX" } })).toBeNull();
  });

  it("read a code result, and refuse one whose findings carry a bad path, fingerprint or severity", () => {
    const finding = {
      rule: "javascript_eval_rule-eval-with-expression",
      ruleAliases: ["eslint.detect-eval-with-expression"],
      title: "Eval injection",
      severity: "high",
      file: "src/app.js",
      startLine: 4,
      endLine: 4,
      startColumn: 1,
      endColumn: 9,
      fingerprint: "a".repeat(64),
      cwe: ["CWE-95"],
      owasp: [],
      references: [],
    };
    const result = { ...CODE_RESULT, findings: [finding], base: COMMIT, renames: [{ from: "a.js", to: "b.js" }], errors: { "Syntax error": 2 } };
    expect(parseJobResult(result)).toEqual(result);
    expect(parseJobResult({ ...CODE_RESULT })).toEqual(CODE_RESULT);
    // Extra fields a newer runner sends are dropped, never kept: a field could carry code.
    expect(parseJobResult({ ...result, findings: [{ ...finding, lines: "eval(x)" }] })).toEqual(result);
    for (const bad of [{ file: "../etc/passwd" }, { file: "/abs" }, { fingerprint: "xyz" }, { severity: "urgent" }, { startLine: -1 }]) {
      expect(parseJobResult({ ...result, findings: [{ ...finding, ...bad }] })).toBeNull();
    }
    expect(parseJobResult({ ...result, renames: [{ from: 1 }] })).toBeNull();
    expect(parseJobResult({ ...result, errors: { x: -1 } })).toBeNull();
  });

  it("read the tools and rules a runner reports, and a runner built before code scanning", () => {
    expect(parseHealth(HEALTH)).toEqual(HEALTH);
    const { opengrep: _opengrep, ...oldTools } = HEALTH.tools;
    const { rules: _rules, ...old } = HEALTH;
    expect(parseHealth({ ...old, tools: oldTools })).toEqual({ ...old, tools: oldTools });
  });
});

describe("runScanJob", () => {
  it("submits, follows the events, and returns the structured sbom result", async () => {
    const runner = new FakeScanRunner();
    const logs: string[] = [];
    const result = await runScanJob(runner, SBOM_JOB, { onLog: (text) => logs.push(text) });
    expect(result).toEqual(SBOM_RESULT);
    expect(logs).toEqual(["running sbom"]);
    expect(runner.calls).toEqual(["submit sbom-1", "events sbom-1", "result sbom-1"]);
  });

  it("returns a match result with its database snapshots and unchecked ecosystems", async () => {
    const result = await runScanJob(new FakeScanRunner(), MATCH_JOB);
    expect(result.databases.map((db) => [db.ecosystem, db.sha256])).toEqual([["npm", "d".repeat(64)]]);
    expect(result.unchecked).toEqual([{ ecosystem: "PyPI", reason: "no database" }]);
    expect(result.outcome).toBe("vulnerabilities");
  });

  it("throws ScanJobFailedError when the job fails, without asking for a result", async () => {
    const runner = new FakeScanRunner();
    runner.script("sbom-1", { streams: [[{ type: "log", text: "copying" }, { type: "done", state: "failed", error: "commit not found" }]] });
    await expect(runScanJob(runner, SBOM_JOB)).rejects.toMatchObject({ name: "ScanJobFailedError", state: "failed", reason: "commit not found" });
    expect(runner.calls).not.toContain("result sbom-1");
  });

  it("follows the stream again when it drops, without repeating log lines", async () => {
    const runner = new FakeScanRunner();
    const first: JobEvent[] = [{ type: "log", text: "copying" }];
    runner.script("sbom-1", {
      streams: [first, [...first, { type: "log", text: "running syft" }, { type: "done", state: "succeeded" }]],
      status: { jobId: "sbom-1", type: "sbom", state: "running", queuedAt: "2026-12-14T12:00:00.000Z" },
    });
    const logs: string[] = [];
    await runScanJob(runner, SBOM_JOB, { onLog: (text) => logs.push(text) });
    expect(logs).toEqual(["copying", "running syft"]);
    expect(runner.calls).toEqual(["submit sbom-1", "events sbom-1", "status sbom-1", "events sbom-1", "result sbom-1"]);
  });

  it("gives up after the reconnects, and when the runner has forgotten the job", async () => {
    const stuck = new FakeScanRunner();
    stuck.script("sbom-1", { streams: [[]], status: { jobId: "sbom-1", type: "sbom", state: "running", queuedAt: "2026-12-14T12:00:00.000Z" } });
    await expect(runScanJob(stuck, SBOM_JOB, { maxReconnects: 1 })).rejects.toThrow("Lost the event stream of job sbom-1 on the scan runner 2 times");

    const forgetful = new FakeScanRunner();
    forgetful.script("sbom-1", { streams: [[]], status: null });
    await expect(runScanJob(forgetful, SBOM_JOB)).rejects.toThrow("The scan runner no longer knows job sbom-1 (did it restart?).");
  });

  it("uses the final status when the stream ended after the job did", async () => {
    const runner = new FakeScanRunner();
    runner.script("sbom-1", { streams: [[]], status: { jobId: "sbom-1", type: "sbom", state: "failed", queuedAt: "2026-12-14T12:00:00.000Z", error: "timed out" } });
    await expect(runScanJob(runner, SBOM_JOB)).rejects.toMatchObject({ state: "failed", reason: "timed out" });
  });

  it("refuses a result of the wrong type or one the runner no longer has", async () => {
    const wrong = new FakeScanRunner();
    wrong.script("sbom-1", { result: MATCH_RESULT });
    await expect(runScanJob(wrong, SBOM_JOB)).rejects.toThrow("sent a match result for sbom job sbom-1");
    const lost = new FakeScanRunner();
    lost.script("sbom-1", { result: null });
    await expect(runScanJob(lost, SBOM_JOB)).rejects.toThrow("no longer has its result");
  });

  it("cancels the job on the runner when the caller aborts", async () => {
    const runner = new FakeScanRunner();
    const controller = new AbortController();
    runner.script("sbom-1", { streams: [[{ type: "log", text: "copying" }]] });
    const pending = runScanJob(runner, SBOM_JOB, {
      signal: controller.signal,
      onLog: () => controller.abort(new Error("page closed")),
    });
    await expect(pending).rejects.toThrow("page closed");
    expect(runner.cancelled).toEqual(["sbom-1"]);
  });

  it("cancels too when the caller aborts while the job is being handed over", async () => {
    const runner = new FakeScanRunner();
    const controller = new AbortController();
    const submit = runner.submit.bind(runner);
    runner.submit = async (request) => {
      await submit(request);
      controller.abort(new Error("page closed"));
      throw new DOMException("aborted", "AbortError");
    };
    await expect(runScanJob(runner, SBOM_JOB, { signal: controller.signal })).rejects.toThrow("aborted");
    expect(runner.cancelled).toEqual(["sbom-1"]);
  });

  it("does not cancel anything when the runner refuses the job", async () => {
    const runner = new FakeScanRunner();
    runner.submit = async () => {
      throw new ScanRunnerBusyError("The scan runner refused job sbom-1: Job sbom-1 already exists.");
    };
    await expect(runScanJob(runner, SBOM_JOB)).rejects.toBeInstanceOf(ScanRunnerBusyError);
    expect(runner.cancelled).toEqual([]);
  });
});

describe("runnerRepoPath", () => {
  it("names a repository relative to the repos folder both containers mount", () => {
    expect(runnerRepoPath("/home/node/git/octo/demo")).toBe("octo/demo");
    expect(runnerRepoPath("/home/node/git/demo/")).toBe("demo");
    expect(runnerRepoPath("/srv/repos/a/b", "/srv/repos/")).toBe("a/b");
  });

  it("is null outside the repos folder, or for the folder itself", () => {
    expect(runnerRepoPath("/home/node/other/demo")).toBeNull();
    expect(runnerRepoPath("/home/node/git")).toBeNull();
    expect(runnerRepoPath("/home/node/git/../secrets")).toBeNull();
    expect(runnerRepoPath("/home/node/gitlib/demo")).toBeNull();
  });
});

describe("scanRunnerUrlFromEnv", () => {
  it("defaults to the runner's name on the Compose network", () => {
    expect(scanRunnerUrlFromEnv({})).toEqual({ url: "http://scan-runner:4200", fromEnv: false });
    expect(scanRunnerUrlFromEnv({ GITLIB_SCAN_RUNNER_URL: "  " })).toEqual({ url: "http://scan-runner:4200", fromEnv: false });
  });

  it("takes GITLIB_SCAN_RUNNER_URL when it is an http(s) address", () => {
    expect(scanRunnerUrlFromEnv({ GITLIB_SCAN_RUNNER_URL: "http://10.0.0.5:4200/" })).toEqual({ url: "http://10.0.0.5:4200", fromEnv: true });
    expect(() => scanRunnerUrlFromEnv({ GITLIB_SCAN_RUNNER_URL: "scan-runner:4200" })).toThrow(ScanRunnerError);
    expect(() => scanRunnerUrlFromEnv({ GITLIB_SCAN_RUNNER_URL: "file:///etc/passwd" })).toThrow("must be an http:// or https:// address");
    expect(() => scanRunnerUrlFromEnv({ GITLIB_SCAN_RUNNER_URL: "http://me:pw@scan-runner:4200" })).toThrow("without a user name");
  });
});

describe("checkScanRunner", () => {
  it("is reachable with no problems when every tool runs and every snapshot is there", async () => {
    const runner = new FakeScanRunner();
    runner.healthAnswer = { ...HEALTH, osv: { ...OSV_STATUS, ecosystems: [OSV_STATUS.ecosystems[0]!] } };
    expect(await checkScanRunner(runner)).toEqual({ reachable: true, health: runner.healthAnswer, problems: [] });
  });

  it("lists tools that do not run and ecosystems without a usable snapshot", () => {
    const problems = healthProblems({
      ...HEALTH,
      tools: { git: "2.39.5", syft: null, osvScanner: "2.7.1", gitleaks: "8.30.1" },
      osv: {
        refreshHours: 24,
        refreshing: true,
        ecosystems: [
          { ecosystem: "npm", database: MATCH_RESULT.databases[0]!, checkedAt: null, lastError: "HTTP 503" },
          { ecosystem: "Go", database: null, checkedAt: null, lastError: "HTTP 404" },
          { ecosystem: "PyPI", database: null, checkedAt: null, lastError: null },
          { ecosystem: "Maven", database: null, checkedAt: null, lastError: null },
        ],
      },
    });
    expect(problems).toEqual([
      "Syft could not be run in the scan runner.",
      "The scan runner was built before code scanning: rebuild it (scripts/deploy.sh does) to scan code.",
      "The OSV database for npm could not be refreshed (HTTP 503); the previous snapshot is still used.",
      "The OSV database for Go could not be downloaded: HTTP 404",
      "No OSV database yet for PyPI, Maven (downloading now); packages from them are reported as unchecked until one arrives.",
    ]);
  });

  it("answers unreachable with the reason instead of throwing", async () => {
    const runner = new FakeScanRunner();
    runner.healthAnswer = new ScanRunnerError("Could not reach the scan runner at http://scan-runner:4200 (ENOTFOUND).");
    expect(await checkScanRunner(runner)).toEqual({ reachable: false, error: "Could not reach the scan runner at http://scan-runner:4200 (ENOTFOUND)." });
    runner.healthAnswer = new TypeError("a bug");
    await expect(checkScanRunner(runner)).rejects.toThrow("a bug");
  });
});
