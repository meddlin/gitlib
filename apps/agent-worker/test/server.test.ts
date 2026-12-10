import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { JobEvent } from "../src/contract.js";
import { createWorkerServer } from "../src/server.js";
import { harness, jobRequest, untilAborted, type Harness } from "./fakes.js";

let server: Server | undefined;

async function start(h: Harness): Promise<string> {
  server = createWorkerServer(h.jobs);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function readNdjson(res: Response): Promise<JobEvent[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JobEvent);
}

describe("HTTP contract", () => {
  it("POST /jobs → 202 { jobId }; GET /jobs/:id has the status shape; events end with done", async () => {
    const h = harness();
    const base = await start(h);

    const res = await post(`${base}/jobs`, jobRequest());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId: "job-1" });

    const events = await fetch(`${base}/jobs/job-1/events`);
    expect(events.headers.get("content-type")).toMatch(/application\/x-ndjson/);
    const list = await readNdjson(events);
    expect(list.at(-1)).toEqual({ type: "done", state: "succeeded", prUrl: "https://github.com/octo/demo/pull/7" });
    for (const event of list) expect(["log", "usage", "done"]).toContain(event.type);

    const status = await (await fetch(`${base}/jobs/job-1`)).json();
    expect(Object.keys(status).sort()).toEqual(["agent", "finishedAt", "jobId", "prUrl", "startedAt", "state"]);
    expect(status).toMatchObject({ jobId: "job-1", agent: "claude", state: "succeeded" });
    expect(new Date(status.startedAt).toISOString()).toBe(status.startedAt);
    expect(new Date(status.finishedAt).toISOString()).toBe(status.finishedAt);
  });

  it("a second job for a busy agent gets 409", async () => {
    const h = harness();
    h.runners.claude.behaviour = untilAborted;
    const base = await start(h);
    expect((await post(`${base}/jobs`, jobRequest())).status).toBe(202);
    const second = await post(`${base}/jobs`, jobRequest({ jobId: "job-2" }));
    expect(second.status).toBe(409);
    expect(await second.json()).toHaveProperty("error");
    await post(`${base}/jobs/job-1/cancel`, {});
  });

  it("rejects malformed job requests with 400", async () => {
    const base = await start(harness());
    const bad = [
      {},
      { ...jobRequest(), agent: "gpt" },
      { ...jobRequest(), jobId: "../etc" },
      { ...jobRequest(), repo: { ...jobRequest().repo, cloneUrl: "git@github.com:octo/demo.git" } },
      { ...jobRequest(), repo: { ...jobRequest().repo, defaultBranch: "--upload-pack=evil" } },
      { ...jobRequest(), limits: { maxTurns: 0, timeoutMinutes: 10 } },
      { ...jobRequest(), agent: "local" },
    ];
    for (const body of bad) {
      const res = await post(`${base}/jobs`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const notJson = await fetch(`${base}/jobs`, { method: "POST", body: "{nope" });
    expect(notJson.status).toBe(400);
  });

  it("POST /jobs/:id/cancel stops the job and returns its status", async () => {
    const h = harness();
    h.runners.codex.behaviour = untilAborted;
    const base = await start(h);
    await post(`${base}/jobs`, jobRequest({ agent: "codex" }));
    const streaming = fetch(`${base}/jobs/job-1/events`).then(readNdjson);
    await new Promise((r) => setTimeout(r, 20));
    const res = await post(`${base}/jobs/job-1/cancel`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ jobId: "job-1", agent: "codex", state: "cancelled" });
    expect(h.git.calls.at(-1)).toBe("remove");
    expect((await streaming).at(-1)).toMatchObject({ type: "done", state: "cancelled" });
  });

  it("unknown jobs are 404", async () => {
    const base = await start(harness());
    expect((await fetch(`${base}/jobs/nope`)).status).toBe(404);
    expect((await fetch(`${base}/jobs/nope/events`)).status).toBe(404);
    expect((await post(`${base}/jobs/nope/cancel`, {})).status).toBe(404);
  });

  it("POST /probe returns { usage } with the latest reading or null", async () => {
    const h = harness();
    const reading = {
      type: "usage",
      provider: "claude",
      fiveHour: { usedPercent: 33, resetsAt: "2026-12-10T17:00:00.000Z" },
      weekly: { usedPercent: 51, resetsAt: "2026-12-15T00:00:00.000Z" },
      at: "2026-12-10T12:00:00.000Z",
    } as const;
    h.runners.claude.probeResult = reading;
    const base = await start(h);
    expect(await (await post(`${base}/probe`, { agent: "claude" })).json()).toEqual({ usage: reading });
    expect(await (await post(`${base}/probe`, { agent: "codex" })).json()).toEqual({ usage: null });
    expect((await post(`${base}/probe`, { agent: "local" })).status).toBe(400);
  });

  it("GET /health reports logins and which agents are busy", async () => {
    const h = harness();
    h.runners.codex.loggedInResult = false;
    h.runners.local.behaviour = untilAborted;
    const base = await start(h);
    await post(`${base}/jobs`, jobRequest({ agent: "local", model: "m", ollamaHost: "http://ollama:11434" }));
    const health = await (await fetch(`${base}/health`)).json();
    expect(health).toEqual({
      claude: { loggedIn: true },
      codex: { loggedIn: false },
      busy: { claude: false, codex: false, local: true },
    });
    await post(`${base}/jobs/job-1/cancel`, {});
    expect(await (await fetch(`${base}/livez`)).json()).toEqual({ ok: true });
  });
});
