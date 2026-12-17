// Running the scanners and git: argv only (never a shell), an environment built from an allowlist, a cap on what a
// tool may print, and a stop that reaches the tool's whole process group.

import { spawn, type ChildProcess } from "node:child_process";

export type Env = Record<string, string>;

/** Variables copied from the runner's environment into every tool's environment. */
const ALLOWED = ["PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ"] as const;

/** The allowlisted part of `base`, then `extra`. Nothing else of the runner's environment reaches a tool. */
export function toolEnv(base: NodeJS.ProcessEnv, extra: Env = {}): Env {
  const env: Env = {};
  for (const key of ALLOWED) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  return Object.assign(env, extra);
}

export interface ToolRun {
  /** Exit code, or null if the tool was killed by a signal. */
  code: number | null;
  stdout: Buffer;
  /** The last 64 KiB of what the tool wrote to stderr. */
  stderr: string;
}

export interface RunOptions {
  /** The tool's name in error messages, e.g. "syft". */
  name: string;
  cwd: string;
  env: Env;
  signal: AbortSignal;
  /** The tool is killed, and the run fails with OutputTooLarge, once stdout passes this many bytes. */
  maxOutputBytes: number;
  /** How long a tool gets between SIGTERM and SIGKILL. */
  killGraceMs?: number;
  /** Written to the tool's stdin, which is then closed. Without it the tool's stdin is empty. */
  stdin?: string;
}

export class OutputTooLarge extends Error {
  constructor(tool: string, limit: number) {
    super(`${tool} printed more than ${formatBytes(limit)}; raise GITLIB_SCAN_MAX_OUTPUT_MB if that is expected`);
  }
}

export class Stopped extends Error {
  constructor() {
    super("Stopped");
  }
}

const STDERR_TAIL = 64 * 1024;

/** Runs `command` (argv prefix, e.g. ["syft"]) with `args` and collects its output. */
export function runTool(command: readonly string[], args: readonly string[], opts: RunOptions): Promise<ToolRun> {
  const [bin, ...prefix] = command;
  if (!bin) return Promise.reject(new Error("empty command"));
  const { name } = opts;
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new Stopped());
      return;
    }
    const child = spawn(bin, [...prefix, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      // Its own process group, so a stop also reaches anything the tool started.
      detached: true,
    });
    if (opts.stdin !== undefined) {
      // EPIPE when the tool exits without reading it all: its exit code says how it went.
      child.stdin!.on("error", () => {});
      child.stdin!.end(opts.stdin);
    }
    const stopper = groupStopper(child, opts.killGraceMs ?? 5_000);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let stderr = "";

    child.stdout!.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > opts.maxOutputBytes) {
        tooLarge = true;
        chunks.length = 0;
        stopper.stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL);
    });

    const onAbort = () => stopper.stop();
    opts.signal.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener("abort", onAbort);
      stopper.done();
      reject(new Error(`${name} could not be started: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener("abort", onAbort);
      stopper.done();
      if (opts.signal.aborted) reject(new Stopped());
      else if (tooLarge) reject(new OutputTooLarge(name, opts.maxOutputBytes));
      else resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
  });
}

/** SIGTERM to the child's process group, then SIGKILL if it is still there after the grace period. */
export function groupStopper(child: ChildProcess, graceMs: number): { stop(): void; done(): void } {
  let timer: NodeJS.Timeout | undefined;
  let exited = false;
  return {
    stop() {
      if (exited || timer) return;
      killGroup(child, "SIGTERM");
      timer = setTimeout(() => killGroup(child, "SIGKILL"), graceMs);
      timer.unref();
    },
    done() {
      exited = true;
      if (timer) clearTimeout(timer);
      // Whatever the tool left behind in its group goes too.
      killGroup(child, "SIGKILL");
    },
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/** The last few lines of a tool's stderr, for an error message. */
export function tail(text: string, lines = 5): string {
  return text.trim().split("\n").slice(-lines).join("\n").slice(-2000);
}

export function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1 ? `${Math.round(mib)} MiB` : `${bytes} bytes`;
}
