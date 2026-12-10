// The worker's HTTP API, reachable only from gitlib's web container over the Compose network (no host port).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseJobRequest, parseProbeRequest, type HealthResponse, type ProbeResponse } from "./contract.js";
import type { JobManager } from "./jobs.js";

const BODY_LIMIT = 1024 * 1024;

export function createWorkerServer(jobs: JobManager): Server {
  return createServer((req, res) => {
    handle(jobs, req, res).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : "Internal error" });
      else res.end();
    });
  });
}

async function handle(jobs: JobManager, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://worker");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "GET";

  // Liveness for Docker's healthcheck. Cheap, unlike /health, which runs both CLIs to check their logins.
  if (path === "/livez") return sendJson(res, 200, { ok: true });

  if (path === "/health") {
    if (method !== "GET") return methodNotAllowed(res);
    const [claude, codex] = await Promise.all([jobs.loggedIn("claude"), jobs.loggedIn("codex")]);
    const body: HealthResponse = { claude: { loggedIn: claude }, codex: { loggedIn: codex }, busy: jobs.busy() };
    return sendJson(res, 200, body);
  }

  if (path === "/jobs") {
    if (method !== "POST") return methodNotAllowed(res);
    const body = await readJson(req);
    if (!body.ok) return sendJson(res, 400, { error: body.error });
    const parsed = parseJobRequest(body.value);
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
    const started = jobs.start(parsed.value);
    if (!started.ok) return sendJson(res, started.status, { error: started.error });
    return sendJson(res, 202, { jobId: started.jobId });
  }

  if (path === "/probe") {
    if (method !== "POST") return methodNotAllowed(res);
    const body = await readJson(req);
    if (!body.ok) return sendJson(res, 400, { error: body.error });
    const parsed = parseProbeRequest(body.value);
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
    const response: ProbeResponse = { usage: await jobs.probe(parsed.value.agent) };
    return sendJson(res, 200, response);
  }

  const match = path.match(/^\/jobs\/([^/]+)(\/events|\/cancel)?$/);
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
    return streamEvents(jobs, jobId, req, res);
  }

  return notFound(res);
}

/** NDJSON: every event so far, then new ones as they happen; the response ends after the `done` event. */
function streamEvents(jobs: JobManager, jobId: string, req: IncomingMessage, res: ServerResponse): void {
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

async function readJson(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > BODY_LIMIT) return { ok: false, error: "Request body too large" };
    chunks.push(buf);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, error: "Request body must be JSON" };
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
