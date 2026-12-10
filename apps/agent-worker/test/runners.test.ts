import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UsageEvent } from "../src/contract.js";
import { agentEnv, FORBIDDEN } from "../src/env.js";
import { ClaudeRunner, type QueryFn, type QueryHandle } from "../src/runners/claude.js";
import { CodexRunner } from "../src/runners/codex.js";
import type { RunInput } from "../src/runners/types.js";
import { TOKEN, USERS } from "./fakes.js";

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
}

/** A spawn() that records its call and returns a child with piped streams that never runs anything. */
function recordingSpawn(): { spawn: typeof nodeSpawn; calls: SpawnCall[]; child: ChildProcess & { stderr: PassThrough } } {
  const calls: SpawnCall[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null,
    kill: () => true,
  }) as unknown as ChildProcess & { stderr: PassThrough };
  const spawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, calls, child };
}

const NOW = new Date("2026-12-10T12:00:00.000Z");
const BASE_ENV = agentEnv({ PATH: process.env.PATH, HOME: "/home/node", GITLIB_AGENT_GITHUB_TOKEN: TOKEN });

function runInput(overrides: Partial<RunInput> = {}): RunInput & { logs: string[]; usages: UsageEvent[] } {
  const logs: string[] = [];
  const usages: UsageEvent[] = [];
  return {
    cwd: "/scratch/job/repo",
    playbook: "PLAYBOOK",
    task: "TASK",
    maxTurns: 10,
    env: BASE_ENV,
    signal: new AbortController().signal,
    log: (text) => logs.push(text),
    usage: (event) => usages.push(event),
    logs,
    usages,
    ...overrides,
  };
}

// ---- Claude ----

interface FakeQuery {
  fn: QueryFn;
  calls: { options: Options; prompt: SDKUserMessage[] }[];
  usageCalls: number;
}

/** A stand-in for the SDK's query(): reads the prompt, yields the scripted messages, ends when the prompt ends. */
function fakeQuery(messages: SDKMessage[], usageReport?: unknown): FakeQuery {
  const fake: FakeQuery = { fn: undefined as unknown as QueryFn, calls: [], usageCalls: 0 };
  fake.fn = ({ prompt, options }) => {
    const call = { options, prompt: [] as SDKUserMessage[] };
    fake.calls.push(call);
    const iterator = prompt[Symbol.asyncIterator]();
    const handle: QueryHandle = {
      async *[Symbol.asyncIterator]() {
        const first = await iterator.next();
        if (!first.done) call.prompt.push(first.value);
        for (const message of messages) {
          if (options.abortController?.signal.aborted) throw new Error("aborted");
          yield message;
        }
        // Like the SDK, the session stays open until the prompt stream ends.
        await iterator.next();
      },
    };
    if (usageReport !== undefined) {
      handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => {
        fake.usageCalls += 1;
        return usageReport;
      };
    }
    return handle;
  };
  return fake;
}

const init = { type: "system", subtype: "init" } as unknown as SDKMessage;
const assistant = {
  type: "assistant",
  message: { content: [{ type: "text", text: "Looking at the button." }, { type: "tool_use", name: "Bash", id: "1", input: {} }] },
} as unknown as SDKMessage;
const rateLimit = { type: "rate_limit_event", rate_limit_info: { status: "allowed" } } as unknown as SDKMessage;
const success = { type: "result", subtype: "success", is_error: false, result: "done" } as unknown as SDKMessage;
const maxTurns = { type: "result", subtype: "error_max_turns", is_error: true, errors: [] } as unknown as SDKMessage;
const REPORT = {
  rate_limits: {
    five_hour: { utilization: 30, resets_at: "2026-12-10T15:00:00Z" },
    seven_day: { utilization: 55, resets_at: "2026-12-15T00:00:00Z" },
  },
};

describe("ClaudeRunner (claude)", () => {
  it("runs the SDK with the caps, playbook, scrubbed env and bypassed prompts in the clone", async () => {
    const fake = fakeQuery([init, assistant, success], REPORT);
    const runner = new ClaudeRunner({ mode: "claude", query: fake.fn, now: () => NOW });
    const input = runInput({ model: "opus" });
    expect(await runner.run(input)).toEqual({ ok: true });

    const { options, prompt } = fake.calls[0]!;
    expect(options.cwd).toBe("/scratch/job/repo");
    expect(options.maxTurns).toBe(10);
    expect(options.model).toBe("opus");
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "PLAYBOOK" });
    expect(prompt[0]?.message).toEqual({ role: "user", content: "TASK" });
    for (const key of FORBIDDEN) expect(options.env).not.toHaveProperty(key);
    expect(options.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(options.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(Object.values(options.env ?? {})).not.toContain(TOKEN);
    expect(input.logs).toEqual(["Looking at the button.", "tool: Bash"]);
  });

  it("forwards usage readings from the SDK's usage report", async () => {
    const fake = fakeQuery([init, rateLimit, success], REPORT);
    const runner = new ClaudeRunner({ mode: "claude", query: fake.fn, now: () => NOW, usageIntervalMs: 0 });
    const input = runInput();
    await runner.run(input);
    expect(input.usages.length).toBeGreaterThanOrEqual(2);
    expect(input.usages[0]).toEqual({
      type: "usage",
      provider: "claude",
      fiveHour: { usedPercent: 30, resetsAt: "2026-12-10T15:00:00.000Z" },
      weekly: { usedPercent: 55, resetsAt: "2026-12-15T00:00:00.000Z" },
      at: NOW.toISOString(),
    });
  });

  it("emits no usage when the report has no plan limits or the method is missing", async () => {
    const without = new ClaudeRunner({ mode: "claude", query: fakeQuery([init, success], { rate_limits: null }).fn });
    const a = runInput();
    await without.run(a);
    expect(a.usages).toEqual([]);
    const missing = new ClaudeRunner({ mode: "claude", query: fakeQuery([init, success]).fn });
    const b = runInput();
    await missing.run(b);
    expect(b.usages).toEqual([]);
  });

  it("reports the turn limit as a failure", async () => {
    const runner = new ClaudeRunner({ mode: "claude", query: fakeQuery([init, maxTurns], REPORT).fn });
    expect(await runner.run(runInput())).toEqual({ ok: false, error: "Stopped at the 10-turn limit" });
  });

  it("passes the job's abort signal on to the SDK", async () => {
    const fake = fakeQuery([init, assistant, success]);
    const controller = new AbortController();
    controller.abort();
    const runner = new ClaudeRunner({ mode: "claude", query: fake.fn });
    expect(await runner.run(runInput({ signal: controller.signal }))).toEqual({ ok: false, error: "Stopped" });
    expect(fake.calls[0]?.options.abortController?.signal.aborted).toBe(true);
  });

  it("probe makes a one-turn, tool-less run and returns the reading", async () => {
    const fake = fakeQuery([init, success], REPORT);
    const runner = new ClaudeRunner({ mode: "claude", query: fake.fn, now: () => NOW });
    const usage = await runner.probe({ env: BASE_ENV, signal: new AbortController().signal });
    expect(usage?.weekly?.usedPercent).toBe(55);
    expect(fake.calls[0]?.options).toMatchObject({ maxTurns: 1, tools: [] });
  });

  it("reads the login state from `claude auth status --json`", async () => {
    const yes = new ClaudeRunner({ mode: "claude", authStatus: async () => '{"loggedIn":true}' });
    const no = new ClaudeRunner({ mode: "claude", authStatus: async () => '{"loggedIn":false}' });
    const junk = new ClaudeRunner({ mode: "claude", authStatus: async () => "" });
    expect(await yes.loggedIn(BASE_ENV)).toBe(true);
    expect(await no.loggedIn(BASE_ENV)).toBe(false);
    expect(await junk.loggedIn(BASE_ENV)).toBe(false);
  });
});

describe("ClaudeRunner as the agent's user", () => {
  it("leaves spawning to the SDK when isolation is off", async () => {
    const fake = fakeQuery([init, success]);
    await new ClaudeRunner({ mode: "claude", query: fake.fn }).run(runInput());
    expect(fake.calls[0]?.options.spawnClaudeCodeProcess).toBeUndefined();
  });

  it("starts Claude Code with the agent's uid and gid, the SDK's command, cwd and env, and forwards stderr", async () => {
    const fake = fakeQuery([init, success]);
    const recorder = recordingSpawn();
    const runner = new ClaudeRunner({ mode: "claude", query: fake.fn, spawn: recorder.spawn });
    const input = runInput({ user: USERS.claude });
    await runner.run(input);

    const spawnFn = fake.calls[0]?.options.spawnClaudeCodeProcess;
    expect(typeof spawnFn).toBe("function");
    const signal = new AbortController().signal;
    const spawned = spawnFn!({
      command: "/app/node_modules/claude",
      args: ["--output-format", "stream-json"],
      cwd: "/scratch/job/work/repo",
      env: { HOME: "/home/agents/claude", DROPPED: undefined },
      signal,
    });
    expect(spawned).toBe(recorder.child);
    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0]!;
    expect(call.command).toBe("/app/node_modules/claude");
    expect(call.args).toEqual(["--output-format", "stream-json"]);
    expect(call.options).toMatchObject({
      uid: 1001,
      gid: 1001,
      cwd: "/scratch/job/work/repo",
      env: { HOME: "/home/agents/claude" },
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(call.options.env).not.toHaveProperty("DROPPED");

    recorder.child.stderr.write("something went wrong\n");
    await new Promise((r) => setImmediate(r));
    expect(input.logs).toContain("[claude stderr] something went wrong");
  });

  it("probes and checks the login as the agent's user", async () => {
    const fake = fakeQuery([init, success], REPORT);
    const recorder = recordingSpawn();
    const runner = new ClaudeRunner({
      mode: "claude",
      query: fake.fn,
      spawn: recorder.spawn,
      authStatus: async (_env, user) => JSON.stringify({ loggedIn: user?.uid === 1001 }),
    });
    await runner.probe({ env: BASE_ENV, signal: new AbortController().signal, user: USERS.claude });
    fake.calls[0]!.options.spawnClaudeCodeProcess!({ command: "claude", args: [], env: {}, signal: new AbortController().signal });
    expect(recorder.calls[0]?.options).toMatchObject({ uid: 1001, gid: 1001 });
    expect(await runner.loggedIn(BASE_ENV, USERS.claude)).toBe(true);
    expect(await runner.loggedIn(BASE_ENV)).toBe(false);
  });
});

describe("ClaudeRunner (local)", () => {
  it("points the SDK at Ollama with the given model and never asks for subscription usage", async () => {
    const fake = fakeQuery([init, rateLimit, success], REPORT);
    const runner = new ClaudeRunner({ mode: "local", query: fake.fn });
    const input = runInput({ model: "qwen3-coder:30b", ollamaHost: "http://ollama:11434/" });
    expect(await runner.run(input)).toEqual({ ok: true });
    const { options } = fake.calls[0]!;
    expect(options.model).toBe("qwen3-coder:30b");
    expect(options.env).toMatchObject({ ANTHROPIC_BASE_URL: "http://ollama:11434", ANTHROPIC_AUTH_TOKEN: "ollama" });
    expect(options.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(options.env).not.toHaveProperty("GITLIB_AGENT_GITHUB_TOKEN");
    expect(fake.usageCalls).toBe(0);
    expect(input.usages).toEqual([]);
  });
});

// ---- Codex ----

const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

describe("CodexRunner", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codex-runner-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const runner = () => new CodexRunner({ command: [process.execPath, FAKE_CODEX], killGraceMs: 200, now: () => NOW });
  const script = (value: unknown) => writeFile(join(dir, "script.json"), JSON.stringify(value));
  const seen = async () =>
    JSON.parse(await readFile(join(dir, "seen.json"), "utf8")) as { args: string[]; env: Record<string, string>; stdin: string };

  it("runs `codex exec --json` in the clone with the prompt on stdin and a scrubbed env", async () => {
    await script({
      lines: [
        { type: "thread.started", thread_id: "t" },
        { type: "item.completed", item: { id: "1", type: "agent_message", text: "Fixed it." } },
        { type: "item.completed", item: { id: "2", type: "command_execution", command: "npm test" } },
        { type: "turn.completed", usage: { input_tokens: 1 } },
      ],
    });
    const input = runInput({ cwd: dir, model: "gpt-5-codex", env: { ...BASE_ENV, HOME: dir } });
    expect(await runner().run(input)).toEqual({ ok: true });
    const got = await seen();
    expect(got.args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(got.args).toContain("--cd");
    expect(got.args).toEqual(expect.arrayContaining(["--model", "gpt-5-codex"]));
    expect(got.stdin).toContain("PLAYBOOK");
    expect(got.stdin).toContain("TASK");
    for (const key of FORBIDDEN) expect(got.env).not.toHaveProperty(key);
    expect(Object.values(got.env)).not.toContain(TOKEN);
    expect(input.logs).toEqual(["Fixed it.", "$ npm test"]);
  });

  it("forwards rate limits found in the JSON stream as a usage event", async () => {
    await script({
      lines: [
        {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 12, window_minutes: 300, resets_in_seconds: 600 },
            secondary: { usedPercent: 48, windowMinutes: 10080, resetsAt: "2026-12-15T00:00:00Z" },
          },
        },
      ],
    });
    const input = runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir } });
    await runner().run(input);
    expect(input.usages).toEqual([
      {
        type: "usage",
        provider: "codex",
        fiveHour: { usedPercent: 12, resetsAt: "2026-12-10T12:10:00.000Z" },
        weekly: { usedPercent: 48, resetsAt: "2026-12-15T00:00:00.000Z" },
        at: NOW.toISOString(),
      },
    ]);
  });

  it("falls back to the session log in CODEX_HOME, and emits nothing when there is no reading", async () => {
    await script({ lines: [{ type: "turn.completed" }] });
    const none = runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir } });
    await runner().run(none);
    expect(none.usages).toEqual([]);

    const sessions = join(dir, ".codex", "sessions", "2026", "12", "10");
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, "rollout-x.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({
        timestamp: "2026-12-10T12:00:05.000Z",
        type: "event_msg",
        payload: { type: "token_count", rate_limits: { primary: { used_percent: 9, resets_in_seconds: 60 } } },
      })}\n`,
    );
    const future = new Date(Date.now() + 60_000);
    await utimes(file, future, future);
    const runnerNow = new CodexRunner({ command: [process.execPath, FAKE_CODEX] });
    const withLog = runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir } });
    await runnerNow.run(withLog);
    expect(withLog.usages[0]?.fiveHour).toEqual({ usedPercent: 9, resetsAt: "2026-12-10T12:01:05.000Z" });
  });

  it("reports a failed turn or non-zero exit as a failure", async () => {
    await script({ lines: [{ type: "turn.failed", error: { message: "usage limit reached" } }], exitCode: 1 });
    const outcome = await runner().run(runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir } }));
    expect(outcome).toEqual({ ok: false, error: "Codex failed: usage limit reached" });
  });

  it("stops Codex when the job is aborted", async () => {
    await script({ lines: [{ type: "turn.started" }], hangMs: 30_000 });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    const outcome = await runner().run(runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir }, signal: controller.signal }));
    expect(outcome).toEqual({ ok: false, error: "Stopped" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("stops Codex after more than maxTurns actions", async () => {
    const action = (i: number) => ({ type: "item.started", item: { id: String(i), type: "command_execution", command: "ls" } });
    await script({ lines: [action(1), action(2), action(3), action(4)], lineDelayMs: 10, hangMs: 30_000 });
    const outcome = await runner().run(runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir }, maxTurns: 2 }));
    expect(outcome).toEqual({ ok: false, error: "Stopped at the 2-turn limit" });
  });

  it("starts Codex with the agent's uid and gid, in its own process group", async () => {
    await script({ lines: [{ type: "turn.completed" }] });
    const calls: SpawnCall[] = [];
    // Records the options, then runs the fake without uid/gid (the test is not root).
    const spawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
      calls.push({ command, args, options });
      const { uid: _uid, gid: _gid, ...rest } = options;
      return nodeSpawn(command, args, rest);
    }) as unknown as typeof nodeSpawn;
    const codex = new CodexRunner({ command: [process.execPath, FAKE_CODEX], spawn, now: () => NOW });
    const env = { ...BASE_ENV, HOME: dir };
    expect(await codex.run(runInput({ cwd: dir, env, user: USERS.codex }))).toEqual({ ok: true });
    await codex.loggedIn(env, USERS.codex);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.options).toMatchObject({ uid: 1002, gid: 1002, detached: true });

    calls.length = 0;
    await codex.run(runInput({ cwd: dir, env }));
    expect(calls[0]?.options).not.toHaveProperty("uid");
    expect(calls[0]?.options).not.toHaveProperty("gid");
  });

  it("does not follow a session log that is a link", async () => {
    await script({ lines: [{ type: "turn.completed" }] });
    const elsewhere = join(dir, "elsewhere.jsonl");
    await writeFile(
      elsewhere,
      `${JSON.stringify({ type: "token_count", rate_limits: { primary: { used_percent: 9, resets_in_seconds: 60 } } })}\n`,
    );
    const sessions = join(dir, ".codex", "sessions");
    await mkdir(sessions, { recursive: true });
    await symlink(elsewhere, join(sessions, "rollout-link.jsonl"));
    const input = runInput({ cwd: dir, env: { ...BASE_ENV, HOME: dir } });
    await new CodexRunner({ command: [process.execPath, FAKE_CODEX] }).run(input);
    expect(input.usages).toEqual([]);
  });

  it("reads the login state from `codex login status`", async () => {
    expect(await runner().loggedIn({ ...BASE_ENV, HOME: "/home/logged-in" })).toBe(true);
    expect(await runner().loggedIn({ ...BASE_ENV, HOME: "/home/nobody" })).toBe(false);
  });
});
