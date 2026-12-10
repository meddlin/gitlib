import type { ProbeAgent, UsageEvent } from "../contract.js";
import type { Env } from "../env.js";
import type { AgentUser } from "../sandbox.js";

export interface RunInput {
  /** The clone; the agent's working directory. */
  cwd: string;
  /** The playbook: standing instructions for every job. */
  playbook: string;
  /** This job's task: paths, and the issue fenced as untrusted data. */
  task: string;
  maxTurns: number;
  model?: string;
  ollamaHost?: string;
  /** The agent subprocess's whole environment, already scrubbed. Runners add to it, never from process.env. */
  env: Env;
  /** Aborted on cancel or timeout. The runner must stop its agent promptly when it fires. */
  signal: AbortSignal;
  /** The user the agent process runs as. Absent only when isolation is off (development). */
  user?: AgentUser;
  log(text: string): void;
  usage(event: UsageEvent): void;
}

export type RunOutcome = { ok: true } | { ok: false; error: string };

export interface ProbeInput {
  env: Env;
  signal: AbortSignal;
  user?: AgentUser;
}

export interface Runner {
  run(input: RunInput): Promise<RunOutcome>;
  /** A one-turn run that returns the newest usage reading, or null when there is none. */
  probe?(input: ProbeInput): Promise<UsageEvent | null>;
  /** Whether the CLI is logged in. Absent for agents that need no login. */
  loggedIn?(env: Env, user?: AgentUser): Promise<boolean>;
}

export type UsageProvider = ProbeAgent;
