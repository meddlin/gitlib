// The `claude` and `local` agents: Claude Code driven through the Agent SDK. `claude` uses the subscription login in
// ~/.claude; `local` points the same SDK at Ollama's Anthropic-compatible API, so it costs no subscription usage.

import { execFile, spawn as nodeSpawn } from "node:child_process";
import {
  query as sdkQuery,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type { UsageEvent } from "../contract.js";
import type { Env } from "../env.js";
import type { AgentUser } from "../sandbox.js";
import { claudeUsageFromReport } from "../usage.js";
import type { ProbeInput, RunInput, RunOutcome, Runner } from "./types.js";

/** The part of the SDK's `Query` this runner uses. */
export interface QueryHandle extends AsyncIterable<SDKMessage> {
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (opts?: { skipBehaviors?: boolean }) => Promise<unknown>;
}
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryHandle;

export interface ClaudeRunnerOptions {
  mode: "claude" | "local";
  query?: QueryFn;
  /** Runs `claude auth status --json`; replaceable in tests. */
  authStatus?: (env: Env, user?: AgentUser) => Promise<string>;
  /** Starts the Claude Code process when it must run as another user; replaceable in tests. */
  spawn?: typeof nodeSpawn;
  /** Least time between two usage reports requested during a run. */
  usageIntervalMs?: number;
  now?: () => Date;
}

const LOG_LIMIT = 2000;
const USAGE_TIMEOUT_MS = 15_000;

export class ClaudeRunner implements Runner {
  private readonly mode: "claude" | "local";
  private readonly query: QueryFn;
  private readonly authStatus: (env: Env, user?: AgentUser) => Promise<string>;
  private readonly spawn: typeof nodeSpawn;
  private readonly usageIntervalMs: number;
  private readonly now: () => Date;

  constructor(options: ClaudeRunnerOptions) {
    this.mode = options.mode;
    this.query = options.query ?? (sdkQuery as unknown as QueryFn);
    this.authStatus = options.authStatus ?? defaultAuthStatus;
    this.spawn = options.spawn ?? nodeSpawn;
    this.usageIntervalMs = options.usageIntervalMs ?? 60_000;
    this.now = options.now ?? (() => new Date());
  }

  /** The agent's environment: the scrubbed base, plus Ollama's settings for the local agent. */
  envFor(base: Env, ollamaHost?: string): Env {
    if (this.mode === "claude") return { ...base };
    if (!ollamaHost) throw new Error("The local agent needs an Ollama host");
    return {
      ...base,
      ANTHROPIC_BASE_URL: ollamaHost.replace(/\/+$/, ""),
      ANTHROPIC_AUTH_TOKEN: "ollama",
      // Nothing about a local run should reach Anthropic (telemetry, update checks).
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
  }

  async run(input: RunInput): Promise<RunOutcome> {
    const env = this.envFor(input.env, input.ollamaHost);
    const abortController = linkedController(input.signal);
    const options: Options = {
      cwd: input.cwd,
      env,
      abortController,
      maxTurns: input.maxTurns,
      // The container is the sandbox: no host mounts, no gitlib tokens. Inside it the agent may run anything.
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      systemPrompt: { type: "preset", preset: "claude_code", append: input.playbook },
      // `project` loads the repository's own CLAUDE.md and settings.
      settingSources: ["project"],
      persistSession: false,
      stderr: (data) => {
        const text = data.trim();
        if (text) input.log(`[claude stderr] ${truncate(text)}`);
      },
    };
    if (input.model) options.model = input.model;
    if (input.user) options.spawnClaudeCodeProcess = this.spawnAs(input.user, options.stderr);

    const session = singleMessage(input.task);
    const q = this.query({ prompt: session.prompt, options });
    let lastUsageAt = 0;
    const readUsage = async (force: boolean) => {
      if (this.mode !== "claude") return;
      const nowMs = this.now().getTime();
      if (!force && nowMs - lastUsageAt < this.usageIntervalMs) return;
      lastUsageAt = nowMs;
      const usage = await this.fetchUsage(q);
      if (usage) input.usage(usage);
    };

    let outcome: RunOutcome = { ok: false, error: "Claude Code ended without a result" };
    try {
      for await (const message of q) {
        if (message.type === "system" && message.subtype === "init") {
          await readUsage(true);
        } else if (message.type === "rate_limit_event") {
          await readUsage(false);
        } else if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type === "text" && block.text.trim()) input.log(truncate(block.text.trim()));
            else if (block.type === "tool_use") input.log(`tool: ${block.name}`);
          }
        } else if (message.type === "result") {
          outcome = resultOutcome(message, input.maxTurns);
          await readUsage(true);
          session.end();
        }
      }
    } catch (error) {
      if (input.signal.aborted) return { ok: false, error: "Stopped" };
      return { ok: false, error: `Claude Code failed: ${errorText(error)}` };
    } finally {
      session.end();
    }
    if (input.signal.aborted) return { ok: false, error: "Stopped" };
    return outcome;
  }

  async probe(input: ProbeInput): Promise<UsageEvent | null> {
    if (this.mode !== "claude") return null;
    const abortController = linkedController(input.signal);
    const session = singleMessage("Reply with the single word OK.");
    const q = this.query({
      prompt: session.prompt,
      options: {
        env: { ...input.env },
        abortController,
        maxTurns: 1,
        tools: [],
        settingSources: [],
        persistSession: false,
        ...(input.user ? { spawnClaudeCodeProcess: this.spawnAs(input.user) } : {}),
      },
    });
    let latest: UsageEvent | null = null;
    try {
      for await (const message of q) {
        if (message.type === "result") {
          latest = (await this.fetchUsage(q)) ?? latest;
          session.end();
        }
      }
    } finally {
      session.end();
    }
    return latest;
  }

  async loggedIn(env: Env, user?: AgentUser): Promise<boolean> {
    if (this.mode !== "claude") return true;
    try {
      const parsed: unknown = JSON.parse(await this.authStatus(env, user));
      return typeof parsed === "object" && parsed !== null && (parsed as { loggedIn?: unknown }).loggedIn === true;
    } catch {
      return false;
    }
  }

  /**
   * Starts Claude Code as the agent's user instead of the worker's. The SDK only reads stdout and writes stdin of a
   * process it did not start itself, so stderr is forwarded here.
   */
  private spawnAs(user: AgentUser, stderr?: (data: string) => void): (options: SpawnOptions) => SpawnedProcess {
    return ({ command, args, cwd, env, signal }) => {
      const child = this.spawn(command, args, {
        cwd,
        env: definedOnly(env),
        signal,
        uid: user.uid,
        gid: user.gid,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (data: string) => stderr?.(data));
      return child as unknown as SpawnedProcess;
    };
  }

  private async fetchUsage(q: QueryHandle): Promise<UsageEvent | null> {
    const fn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof fn !== "function") return null;
    try {
      const report = await withTimeout(fn.call(q, { skipBehaviors: true }), USAGE_TIMEOUT_MS);
      return claudeUsageFromReport(report, this.now());
    } catch {
      // The usage report is experimental and may be unavailable (for example without the profile scope).
      return null;
    }
  }
}

function resultOutcome(message: Extract<SDKMessage, { type: "result" }>, maxTurns: number): RunOutcome {
  if (message.subtype === "success") {
    return message.is_error ? { ok: false, error: `Claude Code reported an error: ${truncate(message.result)}` } : { ok: true };
  }
  if (message.subtype === "error_max_turns") return { ok: false, error: `Stopped at the ${maxTurns}-turn limit` };
  const detail = message.errors.length > 0 ? `: ${truncate(message.errors.join("; "))}` : "";
  return { ok: false, error: `Claude Code stopped (${message.subtype})${detail}` };
}

/**
 * A prompt stream that sends one user message and then stays open until `end()`, so the session is still alive to
 * answer a usage request after the result arrives.
 */
function singleMessage(text: string): { prompt: AsyncIterable<SDKUserMessage>; end: () => void } {
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
    await ended;
  }
  return { prompt: prompt(), end };
}

function linkedController(signal: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  return controller;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function truncate(text: string): string {
  return text.length > LOG_LIMIT ? `${text.slice(0, LOG_LIMIT)}…` : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function definedOnly(env: Record<string, string | undefined>): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

function defaultAuthStatus(env: Env, user?: AgentUser): Promise<string> {
  return new Promise((resolve) => {
    // Exits non-zero when logged out but still prints the JSON.
    execFile(
      "claude",
      ["auth", "status", "--json"],
      { env, timeout: 15_000, ...(user ? { uid: user.uid, gid: user.gid, cwd: user.home } : {}) },
      (_error, stdout) => resolve(stdout),
    );
  });
}
