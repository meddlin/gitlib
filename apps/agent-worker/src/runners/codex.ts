// The `codex` agent: `codex exec --json`, logged in through ~/.codex in the worker.

import { spawn as nodeSpawn } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { UsageEvent } from "../contract.js";
import type { Env } from "../env.js";
import { readAgentFile } from "../files.js";
import type { AgentUser } from "../sandbox.js";
import { buildFullPrompt } from "../playbook.js";
import { codexUsageFromJson, lastCodexUsageInLines } from "../usage.js";
import type { ProbeInput, RunInput, RunOutcome, Runner } from "./types.js";

export interface CodexRunnerOptions {
  /** The command that starts Codex, before its arguments. Default `["codex"]`; a fake in tests. */
  command?: string[];
  /** How long a stopped Codex gets after SIGTERM before SIGKILL. */
  killGraceMs?: number;
  now?: () => Date;
  /** Replaceable in tests, to see the options Codex is started with. */
  spawn?: typeof nodeSpawn;
}

/** Items that are the agent acting (as opposed to talking or thinking); each counts as one turn against maxTurns. */
const ACTION_ITEMS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search"]);
const LOG_LIMIT = 2000;

interface Exec {
  code: number | null;
  stderr: string;
  stdout: string;
}

export class CodexRunner implements Runner {
  private readonly command: string[];
  private readonly killGraceMs: number;
  private readonly now: () => Date;
  private readonly spawn: typeof nodeSpawn;

  constructor(options: CodexRunnerOptions = {}) {
    this.command = options.command ?? ["codex"];
    this.killGraceMs = options.killGraceMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
    this.spawn = options.spawn ?? nodeSpawn;
  }

  async run(input: RunInput): Promise<RunOutcome> {
    const startedAt = this.now();
    const args = [
      "exec",
      "--json",
      // The container is the sandbox: no host mounts, no gitlib tokens. Codex's own Linux sandbox does not work
      // inside an unprivileged container, and would block the network the project's tests may need.
      "--dangerously-bypass-approvals-and-sandbox",
      "--cd",
      input.cwd,
    ];
    if (input.model) args.push("--model", input.model);
    args.push("-");

    let actions = 0;
    let lastError: string | undefined;
    let usage: UsageEvent | null = null;
    const local = new AbortController();
    const onAbort = () => local.abort();
    input.signal.addEventListener("abort", onAbort, { once: true });
    let overTurns = false;

    const result = await this.exec(args, {
      env: input.env,
      cwd: input.cwd,
      stdin: buildFullPrompt(input.playbook, input.task),
      signal: local.signal,
      user: input.user,
      onLine: (line) => {
        const event = parseLine(line);
        if (!event) return;
        const fromLine = codexUsageFromJson(event, this.now());
        if (fromLine) usage = fromLine;
        const type = typeof event.type === "string" ? event.type : "";
        const item = isRecord(event.item) ? event.item : undefined;
        const itemType = item ? String(item.type ?? item.item_type ?? "") : "";
        if (type === "item.started" && ACTION_ITEMS.has(itemType)) {
          actions += 1;
          if (actions > input.maxTurns && !overTurns) {
            overTurns = true;
            input.log(`Stopping Codex: more than ${input.maxTurns} actions`);
            local.abort();
          }
        }
        if (type === "item.completed" && item) {
          if (itemType === "agent_message" && typeof item.text === "string" && item.text.trim()) {
            input.log(truncate(item.text.trim()));
          } else if (itemType === "command_execution" && typeof item.command === "string") {
            input.log(truncate(`$ ${item.command}`));
          } else if (itemType === "file_change") {
            input.log("edited files");
          }
        }
        if (type === "turn.failed" || type === "error") {
          const message = isRecord(event.error) ? event.error.message : event.message;
          if (typeof message === "string") lastError = message;
        }
      },
    });
    input.signal.removeEventListener("abort", onAbort);

    usage ??= await this.usageFromSessions(input.env, startedAt);
    if (usage) input.usage(usage);

    if (input.signal.aborted) return { ok: false, error: "Stopped" };
    if (overTurns) return { ok: false, error: `Stopped at the ${input.maxTurns}-turn limit` };
    if (result.code !== 0 || lastError) {
      const detail = lastError ?? (result.stderr.trim().split("\n").slice(-5).join("\n") || `exit code ${result.code}`);
      return { ok: false, error: `Codex failed: ${truncate(detail)}` };
    }
    return { ok: true };
  }

  async probe(input: ProbeInput): Promise<UsageEvent | null> {
    const startedAt = this.now();
    const result = await this.exec(
      ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--cd", tmpdir(), "-"],
      { env: input.env, cwd: tmpdir(), stdin: "Reply with the single word OK.", signal: input.signal, user: input.user },
    );
    return lastCodexUsageInLines(result.stdout, this.now()) ?? (await this.usageFromSessions(input.env, startedAt));
  }

  async loggedIn(env: Env, user?: AgentUser): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const result = await this.exec(["login", "status"], {
        env,
        cwd: tmpdir(),
        stdin: "",
        signal: controller.signal,
        user,
      });
      return result.code === 0;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Codex writes each session to `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`, including its rate-limit
   * readings. Used when the `--json` stream had none: the newest reading from sessions written since `since`.
   */
  private async usageFromSessions(env: Env, since: Date): Promise<UsageEvent | null> {
    const home = env.CODEX_HOME ?? (env.HOME ? join(env.HOME, ".codex") : undefined);
    if (!home) return null;
    const files = await recentFiles(join(home, "sessions"), since.getTime() - 1000, 4);
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let latest: UsageEvent | null = null;
    for (const file of files) {
      try {
        const text = await readAgentFile(file.path, 64 * 1024 * 1024);
        if (text !== undefined) latest = lastCodexUsageInLines(text, this.now()) ?? latest;
      } catch {
        // Unreadable; skip.
      }
    }
    return latest;
  }

  private exec(
    args: string[],
    opts: {
      env: Env;
      cwd: string;
      stdin: string;
      signal: AbortSignal;
      user?: AgentUser | undefined;
      onLine?: (line: string) => void;
    },
  ): Promise<Exec> {
    const [bin, ...prefix] = this.command;
    if (!bin) throw new Error("No Codex command configured");
    return new Promise((resolve, reject) => {
      const child = this.spawn(bin, [...prefix, ...args], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ["pipe", "pipe", "pipe"],
        // Its own process group, so stopping it also stops the commands it started.
        detached: true,
        // The agent's user, never the worker's (see sandbox.ts).
        ...(opts.user ? { uid: opts.user.uid, gid: opts.user.gid } : {}),
      });
      let stdout = "";
      let stderr = "";
      let killTimer: NodeJS.Timeout | undefined;
      const kill = () => {
        signalGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), this.killGraceMs);
      };
      if (opts.signal.aborted) kill();
      else opts.signal.addEventListener("abort", kill, { once: true });

      createInterface({ input: child.stdout }).on("line", (line) => {
        if (stdout.length < 5_000_000) stdout += `${line}\n`;
        opts.onLine?.(line);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 100_000) stderr += chunk.toString("utf8");
      });
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin);
      child.on("error", (error) => {
        opts.signal.removeEventListener("abort", kill);
        clearTimeout(killTimer);
        reject(error);
      });
      child.on("close", (code) => {
        opts.signal.removeEventListener("abort", kill);
        clearTimeout(killTimer);
        resolve({ code, stdout, stderr });
      });
    });
  }
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

async function recentFiles(dir: string, sinceMs: number, depth: number): Promise<{ path: string; mtimeMs: number }[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { path: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) out.push(...(await recentFiles(path, sinceMs, depth - 1)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const info = await lstat(path).catch(() => undefined);
      if (info && info.mtimeMs >= sinceMs) out.push({ path, mtimeMs: info.mtimeMs });
    }
  }
  return out;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(text: string): string {
  return text.length > LOG_LIMIT ? `${text.slice(0, LOG_LIMIT)}…` : text;
}
