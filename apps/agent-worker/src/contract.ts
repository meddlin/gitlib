// The HTTP contract between gitlib's web server and the agent worker. The web side is built against exactly these
// shapes, so change them only together with it. All times are ISO 8601 strings.

export const AGENTS = ["claude", "codex", "local"] as const;
export type Agent = (typeof AGENTS)[number];

/** Agents whose usage comes from a subscription and can be probed. */
export const PROBE_AGENTS = ["claude", "codex"] as const;
export type ProbeAgent = (typeof PROBE_AGENTS)[number];

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobRequest {
  jobId: string;
  agent: Agent;
  repo: { owner: string; name: string; cloneUrl: string; defaultBranch: string };
  issue: { number: number; title: string; body: string; url: string };
  limits: { maxTurns: number; timeoutMinutes: number };
  model?: string;
  ollamaHost?: string;
}

export interface JobStatus {
  jobId: string;
  agent: Agent;
  state: JobState;
  prUrl?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface UsageWindow {
  usedPercent: number;
  resetsAt: string;
}

export interface UsageEvent {
  type: "usage";
  provider: ProbeAgent;
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
  at: string;
}

export interface LogEvent {
  type: "log";
  text: string;
}

export interface DoneEvent {
  type: "done";
  state: JobState;
  prUrl?: string;
  error?: string;
}

export type JobEvent = LogEvent | UsageEvent | DoneEvent;

export interface ProbeResponse {
  usage: UsageEvent | null;
}

export interface HealthResponse {
  claude: { loggedIn: boolean };
  codex: { loggedIn: boolean };
  busy: Record<Agent, boolean>;
}

// ---- validation ----

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_REPO_PART = /^[A-Za-z0-9._-]{1,100}$/;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A branch name git accepts and that cannot be read as an option. */
export function isSafeBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    !name.startsWith("-") &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.endsWith(".lock") &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.includes("@{") &&
    // No control characters, spaces, or the characters git forbids in ref names.
    !/[\u0000- \u007f~^:?*[\\]/.test(name)
  );
}

function positiveInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max ? value : undefined;
}

export function parseJobRequest(input: unknown): Parsed<JobRequest> {
  const fail = (error: string): Parsed<JobRequest> => ({ ok: false, error });
  if (!isRecord(input)) return fail("body must be a JSON object");

  const { jobId, agent, repo, issue, limits, model, ollamaHost } = input;
  if (typeof jobId !== "string" || !SAFE_ID.test(jobId)) return fail("jobId must be 1-128 of [A-Za-z0-9_-]");
  if (typeof agent !== "string" || !(AGENTS as readonly string[]).includes(agent)) {
    return fail(`agent must be one of ${AGENTS.join(", ")}`);
  }

  if (!isRecord(repo)) return fail("repo is required");
  const { owner, name, cloneUrl, defaultBranch } = repo;
  if (typeof owner !== "string" || !SAFE_REPO_PART.test(owner)) return fail("repo.owner is invalid");
  if (typeof name !== "string" || !SAFE_REPO_PART.test(name)) return fail("repo.name is invalid");
  if (typeof cloneUrl !== "string" || !isHttpsUrl(cloneUrl)) return fail("repo.cloneUrl must be an https URL");
  if (typeof defaultBranch !== "string" || !isSafeBranchName(defaultBranch)) {
    return fail("repo.defaultBranch is invalid");
  }

  if (!isRecord(issue)) return fail("issue is required");
  const number = positiveInt(issue.number, Number.MAX_SAFE_INTEGER);
  if (number === undefined) return fail("issue.number must be a positive integer");
  if (typeof issue.title !== "string") return fail("issue.title must be a string");
  if (typeof issue.body !== "string") return fail("issue.body must be a string");
  if (typeof issue.url !== "string") return fail("issue.url must be a string");

  if (!isRecord(limits)) return fail("limits is required");
  const maxTurns = positiveInt(limits.maxTurns, 10_000);
  const timeoutMinutes = positiveInt(limits.timeoutMinutes, 24 * 60);
  if (maxTurns === undefined) return fail("limits.maxTurns must be a positive integer");
  if (timeoutMinutes === undefined) return fail("limits.timeoutMinutes must be a positive integer (max 1440)");

  if (model !== undefined && model !== null && typeof model !== "string") return fail("model must be a string");
  if (ollamaHost !== undefined && ollamaHost !== null) {
    if (typeof ollamaHost !== "string" || !isHttpUrl(ollamaHost)) return fail("ollamaHost must be an http(s) URL");
  }
  if (agent === "local") {
    if (typeof ollamaHost !== "string" || ollamaHost === "") return fail("ollamaHost is required for the local agent");
    if (typeof model !== "string" || model === "") return fail("model is required for the local agent");
  }

  const value: JobRequest = {
    jobId,
    agent: agent as Agent,
    repo: { owner, name, cloneUrl, defaultBranch },
    issue: { number, title: issue.title, body: issue.body, url: issue.url },
    limits: { maxTurns, timeoutMinutes },
  };
  if (typeof model === "string" && model !== "") value.model = model;
  if (typeof ollamaHost === "string" && ollamaHost !== "") value.ollamaHost = ollamaHost;
  return { ok: true, value };
}

export function parseProbeRequest(input: unknown): Parsed<{ agent: ProbeAgent }> {
  if (!isRecord(input) || typeof input.agent !== "string") return { ok: false, error: "agent is required" };
  if (!(PROBE_AGENTS as readonly string[]).includes(input.agent)) {
    return { ok: false, error: `agent must be one of ${PROBE_AGENTS.join(", ")}` };
  }
  return { ok: true, value: { agent: input.agent as ProbeAgent } };
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** The branch the worker creates for a job: `agent/<agent>/issue-<number>`. */
export function branchFor(agent: Agent, issueNumber: number): string {
  return `agent/${agent}/issue-${issueNumber}`;
}
