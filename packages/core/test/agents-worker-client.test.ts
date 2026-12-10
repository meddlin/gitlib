import { describe, expect, it } from "vitest";
import {
  AgentBusyError,
  AgentWorkerError,
  WorkerClient,
  parseProbeResponse,
  parseWorkerEvent,
  parseWorkerHealth,
  parseWorkerJobStatus,
  readNdjson,
  type WorkerEvent,
  type WorkerJobRequest,
} from "../src/index.js";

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
    if (!route) return new Response("not found", { status: 404 });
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

const REQUEST: WorkerJobRequest = {
  jobId: "job-1",
  agent: "claude",
  repo: { owner: "meddlin", name: "gitlib", cloneUrl: "https://github.com/meddlin/gitlib.git", defaultBranch: "main" },
  issue: { number: 12, title: "Fix it", body: "It is broken.", url: "https://github.com/meddlin/gitlib/issues/12" },
  limits: { maxTurns: 60, timeoutMinutes: 45 },
  model: "claude-opus-5-5",
};

describe("WorkerClient", () => {
  it("POST /jobs sends the request as given and reads 202 { jobId }", async () => {
    const { fetch, seen } = fakeFetch({ "POST /jobs": () => json({ jobId: "job-1" }, 202) });
    const client = new WorkerClient("http://agent-worker:8080/", { fetch });
    expect(await client.submit(REQUEST)).toEqual({ jobId: "job-1" });
    expect(seen).toEqual([{ url: "http://agent-worker:8080/jobs", method: "POST", body: REQUEST }]);
  });

  it("turns 409 into AgentBusyError and other failures into AgentWorkerError", async () => {
    const busy = new WorkerClient("http://w", { fetch: fakeFetch({ "POST /jobs": () => json({ error: "busy" }, 409) }).fetch });
    await expect(busy.submit(REQUEST)).rejects.toThrow(AgentBusyError);
    const broken = new WorkerClient("http://w", { fetch: fakeFetch({ "POST /jobs": () => json({ error: "disk full" }, 500) }).fetch });
    await expect(broken.submit(REQUEST)).rejects.toThrow("The agent worker refused the job (500): disk full.");
    const noId = new WorkerClient("http://w", { fetch: fakeFetch({ "POST /jobs": () => json({}, 202) }).fetch });
    await expect(noId.submit(REQUEST)).rejects.toThrow(AgentWorkerError);
  });

  it("reports an unreachable worker in words", async () => {
    const refused = (async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }) as unknown as typeof fetch;
    await expect(new WorkerClient("http://w", { fetch: refused }).health()).rejects.toThrow("Could not reach the agent worker (ECONNREFUSED).");
  });

  it("GET /jobs/:id reads the status, and null for an unknown job", async () => {
    const status = { jobId: "job-1", agent: "codex", state: "succeeded", prUrl: "https://github.com/o/r/pull/3", startedAt: "2026-12-10T12:00:00Z", finishedAt: "2026-12-10T12:30:00Z" };
    const { fetch, seen } = fakeFetch({ "GET /jobs/job-1": () => json(status) });
    const client = new WorkerClient("http://w", { fetch });
    expect(await client.status("job-1")).toEqual({ ...status, error: null });
    expect(await client.status("other")).toBeNull();
    expect(seen[0]?.url).toBe("http://w/jobs/job-1");
  });

  it("GET /jobs/:id/events yields each NDJSON event, across chunk boundaries", async () => {
    const lines = [
      '{"type":"log","text":"cloning"}\n{"type":"us',
      'age","provider":"claude","fiveHour":{"usedPercent":41,"resetsAt":"2026-12-10T15:00:00Z"},"at":"2026-12-10T12:05:00Z"}\n',
      "\n",
      "not json\n",
      '{"type":"mystery"}\n',
      '{"type":"done","state":"succeeded","prUrl":"https://github.com/o/r/pull/7"}',
    ];
    const client = new WorkerClient("http://w", { fetch: fakeFetch({ "GET /jobs/job-1/events": () => chunked(lines) }).fetch });
    const events: WorkerEvent[] = [];
    for await (const event of client.events("job-1")) events.push(event);
    expect(events).toEqual([
      { type: "log", text: "cloning" },
      {
        type: "usage",
        reading: { provider: "claude", fiveHour: { usedPercent: 41, resetsAt: "2026-12-10T15:00:00.000Z" }, weekly: null, at: "2026-12-10T12:05:00.000Z", source: "job" },
      },
      { type: "done", state: "succeeded", prUrl: "https://github.com/o/r/pull/7", error: null },
    ]);
  });

  it("refuses to stream events for an unknown job", async () => {
    const client = new WorkerClient("http://w", { fetch: fakeFetch({}).fetch });
    await expect(async () => {
      for await (const _ of client.events("nope")) void _;
    }).rejects.toThrow("does not know job nope");
  });

  it("POST /jobs/:id/cancel says whether the worker knew the job", async () => {
    const { fetch, seen } = fakeFetch({ "POST /jobs/job-1/cancel": () => json({ ok: true }) });
    const client = new WorkerClient("http://w", { fetch });
    expect(await client.cancel("job-1")).toBe(true);
    expect(await client.cancel("job-2")).toBe(false);
    expect(seen.map((item) => item.method)).toEqual(["POST", "POST"]);
  });

  it("POST /probe sends { agent } and reads { usage: <event> } or { usage: null }", async () => {
    const usage = { type: "usage", provider: "codex", fiveHour: { usedPercent: 12, resetsAt: 1_765_382_400 }, weekly: { usedPercent: 50, resetsAt: null }, at: "2026-12-10T12:00:00Z" };
    const expected = {
      provider: "codex",
      fiveHour: { usedPercent: 12, resetsAt: new Date(1_765_382_400_000).toISOString() },
      weekly: { usedPercent: 50, resetsAt: null },
      at: "2026-12-10T12:00:00.000Z",
      source: "probe",
    };
    // The worker's shape (apps/agent-worker contract.ts `ProbeResponse`).
    const { fetch, seen } = fakeFetch({ "POST /probe": () => json({ usage }) });
    expect(await new WorkerClient("http://w", { fetch }).probe("codex")).toEqual(expected);
    expect(seen[0]?.body).toEqual({ agent: "codex" });
    const none = new WorkerClient("http://w", { fetch: fakeFetch({ "POST /probe": () => json({ usage: null }) }).fetch });
    expect(await none.probe("claude")).toBeNull();
    // A bare usage event is accepted too.
    const bare = new WorkerClient("http://w", { fetch: fakeFetch({ "POST /probe": () => json(usage) }).fetch });
    expect(await bare.probe("codex")).toEqual(expected);
  });

  it("GET /health reads logins and busy agents", async () => {
    const health = { claude: { loggedIn: true }, codex: { loggedIn: false }, busy: { claude: false, codex: false, local: true } };
    const client = new WorkerClient("http://w", { fetch: fakeFetch({ "GET /health": () => json(health) }).fetch });
    expect(await client.health()).toEqual(health);
  });
});

describe("contract parsers", () => {
  it("reads each event shape and drops anything else", () => {
    expect(parseWorkerEvent({ type: "log", text: "" })).toEqual({ type: "log", text: "" });
    expect(parseWorkerEvent({ type: "log" })).toBeNull();
    expect(parseWorkerEvent({ type: "done", state: "failed", error: "tests failed" })).toEqual({ type: "done", state: "failed", prUrl: null, error: "tests failed" });
    expect(parseWorkerEvent({ type: "done", state: "cancelled" })).toEqual({ type: "done", state: "cancelled", prUrl: null, error: null });
    expect(parseWorkerEvent({ type: "done", state: "running" })).toBeNull();
    // A usage event needs a known provider, a time and at least one window.
    expect(parseWorkerEvent({ type: "usage", provider: "local", fiveHour: { usedPercent: 1 }, at: "2026-12-10T12:00:00Z" })).toBeNull();
    expect(parseWorkerEvent({ type: "usage", provider: "claude", at: "2026-12-10T12:00:00Z" })).toBeNull();
    expect(parseWorkerEvent({ type: "usage", provider: "claude", weekly: { usedPercent: 3 } })).toBeNull();
    expect(parseWorkerEvent({ type: "usage", provider: "claude", weekly: { usedPercent: 3 }, at: "2026-12-10T12:00:00Z" })).toMatchObject({
      type: "usage",
      reading: { fiveHour: null, weekly: { usedPercent: 3, resetsAt: null } },
    });
    expect(parseWorkerEvent(null)).toBeNull();
    expect(parseWorkerEvent([1])).toBeNull();
  });

  it("refuses a status, health report or probe answer of the wrong shape", () => {
    expect(() => parseWorkerJobStatus({ jobId: "j", agent: "claude", state: "exploded", startedAt: "x" })).toThrow(AgentWorkerError);
    expect(() => parseWorkerJobStatus({ jobId: "j", agent: "gpt", state: "queued", startedAt: "x" })).toThrow(AgentWorkerError);
    expect(parseWorkerJobStatus({ jobId: "j", agent: "local", state: "queued", startedAt: "x", prUrl: "" })).toMatchObject({ state: "queued", prUrl: null, finishedAt: null });
    expect(() => parseWorkerHealth({ claude: { loggedIn: true }, codex: { loggedIn: true }, busy: { claude: false } })).toThrow(AgentWorkerError);
    expect(() => parseWorkerHealth({ claude: {}, codex: { loggedIn: true }, busy: { claude: false, codex: false, local: false } })).toThrow(AgentWorkerError);
    expect(() => parseProbeResponse({ hello: 1 })).toThrow(AgentWorkerError);
    expect(() => parseProbeResponse({ usage: { type: "log", text: "x" } })).toThrow(AgentWorkerError);
    expect(() => parseProbeResponse({ usage: "70%" })).toThrow(AgentWorkerError);
  });

  it("readNdjson handles a final line without a newline and multibyte text split across chunks", async () => {
    const bytes = new TextEncoder().encode('{"text":"héllo"}\n{"text":"wörld"}');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split inside the two-byte "é".
        controller.enqueue(bytes.slice(0, 11));
        controller.enqueue(bytes.slice(11));
        controller.close();
      },
    });
    const out: unknown[] = [];
    for await (const item of readNdjson(stream)) out.push(item);
    expect(out).toEqual([{ text: "héllo" }, { text: "wörld" }]);
  });
});
