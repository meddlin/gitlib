// The runner's HTTP API. Like the agent worker it publishes no port: only containers on the Compose network reach it,
// and in practice only `web` calls it. It needs no credentials of its own and holds none.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { parseJobRequest, type HealthResponse, type OsvStatus, type SecretKeyStatus } from "./contract.js";
import type { JobQueue } from "./jobs.js";

export interface ServerDeps {
  jobs: JobQueue;
  osv: { status(): OsvStatus; refresh(): void };
  tools(): Promise<HealthResponse["tools"]>;
  /** The rules each scanner runs with. */
  rules?(): NonNullable<HealthResponse["rules"]>;
  /** Whether the secret-hashing key can be read now, and its id. */
  secretKey(): Promise<SecretKeyStatus>;
  maxRequestBytes: number;
}

export function createRunnerServer(deps: ServerDeps): Server {
  return createServer((req, res) => {
    handle(deps, req, res).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : "Internal error" });
      else res.destroy();
    });
  });
}

async function handle(deps: ServerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { jobs } = deps;
  const url = new URL(req.url ?? "/", "http://runner");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "GET";

  // Liveness for Docker's healthcheck: cheap, unlike /health, which runs every tool once.
  if (path === "/livez") return sendJson(res, 200, { ok: true });

  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(res);
    const body: HealthResponse = {
      running: jobs.runningId(),
      queued: jobs.queued(),
      tools: await deps.tools(),
      osv: deps.osv.status(),
      ...(deps.rules ? { rules: deps.rules() } : {}),
      secretKey: await deps.secretKey(),
    };
    return sendJson(res, 200, body);
  }

  if (path === "/osv/refresh") {
    if (method !== "POST") return methodNotAllowed(res);
    deps.osv.refresh();
    return sendJson(res, 202, deps.osv.status());
  }

  if (path === "/jobs") {
    if (method !== "POST") return methodNotAllowed(res);
    const body = await readJson(req, deps.maxRequestBytes);
    if (!body.ok) return sendJson(res, body.status, { error: body.error });
    const parsed = parseJobRequest(body.value);
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
    const submitted = jobs.submit(parsed.value);
    if (!submitted.ok) return sendJson(res, submitted.status, { error: submitted.error });
    return sendJson(res, 202, { jobId: submitted.jobId });
  }

  const match = path.match(/^\/jobs\/([^/]+)(\/events|\/cancel|\/result)?$/);
  if (match) {
    const jobId = decodeURIComponent(match[1] ?? "");
    const sub = match[2];
    if (!sub) {
      if (method !== "GET") return methodNotAllowed(res);
      const status = jobs.status(jobId);
      return status ? sendJson(res, 200, status) : notFound(res);
    }
    if (sub === "/cancel") {
      if (method !== "POST") return methodNotAllowed(res);
      const status = await jobs.cancel(jobId);
      return status ? sendJson(res, 200, status) : notFound(res);
    }
    if (method !== "GET") return methodNotAllowed(res);
    if (sub === "/result") return sendResult(jobs, jobId, res);
    return streamEvents(jobs, jobId, req, res);
  }

  return notFound(res);
}

/** 200 with the result JSON; 409 while the job is not done or when it did not succeed; 404 for an unknown job. */
async function sendResult(jobs: JobQueue, jobId: string, res: ServerResponse): Promise<void> {
  const lookup = jobs.result(jobId);
  if (!lookup.found) return notFound(res);
  if (!lookup.open) {
    const error = lookup.error ? `Job ${jobId} ${lookup.state}: ${lookup.error}` : `Job ${jobId} is ${lookup.state}`;
    return sendJson(res, 409, { error, state: lookup.state });
  }
  const stream = lookup.open();
  await new Promise<void>((resolve, reject) => {
    stream.once("open", () => resolve());
    stream.once("error", reject);
  }).catch(() => {
    throw new Error(`The result of job ${jobId} is no longer available`);
  });
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  await pipeline(stream, res);
}

/** NDJSON: every event so far, then new ones as they happen; the response ends after the `done` event. */
function streamEvents(jobs: JobQueue, jobId: string, req: IncomingMessage, res: ServerResponse): void {
  if (!jobs.status(jobId)) return notFound(res);
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  let ended = false;
  const unsubscribe = jobs.subscribe(jobId, (event) => {
    if (ended) return;
    res.write(`${JSON.stringify(event)}\n`);
    if (event.type === "done") {
      ended = true;
      res.end();
    }
  });
  const close = () => {
    ended = true;
    unsubscribe?.();
  };
  req.on("close", close);
  res.on("close", close);
}

async function readJson(
  req: IncomingMessage,
  limit: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return { ok: false, status: 413, error: "Request body too large" };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) return { ok: false, status: 413, error: "Request body too large" };
    chunks.push(buf);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, status: 400, error: "Request body must be JSON" };
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

function notFound(res: ServerResponse): void {
  sendJson(res, 404, { error: "Not found" });
}

function methodNotAllowed(res: ServerResponse): void {
  sendJson(res, 405, { error: "Method not allowed" });
}
