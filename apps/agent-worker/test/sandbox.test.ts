import type { spawn as nodeSpawn, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAgentFile } from "../src/files.js";
import { agentUsersFromPasswd, KILL_ALL_SCRIPT, UnixSandbox } from "../src/sandbox.js";
import { USERS } from "./fakes.js";

const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash",
  "node:x:1000:1000::/home/node:/bin/bash",
  "agent-claude:x:1001:1001::/home/agents/claude:/bin/sh",
  "agent-codex:x:1002:1002::/home/agents/codex:/bin/sh",
  "agent-local:x:1003:1003::/home/agents/local:/bin/sh",
].join("\n");

describe("agentUsersFromPasswd", () => {
  it("finds one user per agent", () => {
    expect(agentUsersFromPasswd(PASSWD)).toEqual(USERS);
  });

  it("refuses a missing user, a root user and a shared uid", () => {
    expect(() => agentUsersFromPasswd(PASSWD.replace(/^agent-codex.*$/m, ""))).toThrow(/agent-codex does not exist/);
    expect(() => agentUsersFromPasswd(PASSWD.replace("agent-local:x:1003:1003", "agent-local:x:0:0"))).toThrow(/root/);
    expect(() => agentUsersFromPasswd(PASSWD.replace("agent-local:x:1003", "agent-local:x:1002"))).toThrow(/own uid/);
  });
});

describe("UnixSandbox", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sandbox-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates a job dir the agent can only pass through and a private work dir", async () => {
    const sandbox = new UnixSandbox();
    const jobDir = join(dir, "job-1");
    await sandbox.prepare(jobDir, join(jobDir, "work"));
    expect((await stat(jobDir)).mode & 0o777).toBe(0o711);
    expect((await stat(join(jobDir, "work"))).mode & 0o777).toBe(0o700);
  });

  it("hands the clone over without following symbolic links out of it", async () => {
    const outside = join(dir, "outside");
    await mkdir(join(outside, "deep"), { recursive: true });
    const work = join(dir, "work");
    await mkdir(join(work, "repo", ".git"), { recursive: true });
    await writeFile(join(work, "repo", "file.txt"), "x");
    await symlink(outside, join(work, "repo", "link-to-dir"));
    await symlink("/etc/passwd", join(work, "repo", "link-to-file"));

    const chowned: [string, number, number][] = [];
    const sandbox = new UnixSandbox({ lchown: async (path, uid, gid) => void chowned.push([path, uid, gid]) });
    await sandbox.handOver(work, USERS.claude);

    const paths = chowned.map(([path]) => path.slice(dir.length + 1)).sort();
    expect(paths).toEqual([
      "work",
      "work/repo",
      "work/repo/.git",
      "work/repo/file.txt",
      "work/repo/link-to-dir",
      "work/repo/link-to-file",
    ]);
    expect(chowned.every(([, uid, gid]) => uid === 1001 && gid === 1001)).toBe(true);
  });

  it("kills as the agent's user with kill(-1), until none of its processes are left", async () => {
    const spawned: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
    const spawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
      spawned.push({ command, args, options });
      const child = new EventEmitter();
      setImmediate(() => child.emit("close", 0));
      return child;
    }) as unknown as typeof nodeSpawn;
    const alive = [[41, 42], [42], []];
    const asked: number[] = [];
    const sandbox = new UnixSandbox({
      spawn,
      settleMs: 0,
      pidsOf: async (uid) => {
        asked.push(uid);
        return alive.shift() ?? [];
      },
    });
    await sandbox.killAll(USERS.codex);

    expect(asked.every((uid) => uid === 1002)).toBe(true);
    expect(spawned).toHaveLength(2);
    for (const call of spawned) {
      expect(call.command).toBe(process.execPath);
      expect(call.args).toEqual(["-e", KILL_ALL_SCRIPT]);
      // Never as root: kill -1 from root would take the whole container down.
      expect(call.options).toMatchObject({ uid: 1002, gid: 1002 });
    }
  });

  it("does nothing when the user has no processes, and reports processes it cannot stop", async () => {
    let spawns = 0;
    const spawn = (() => {
      spawns += 1;
      const child = new EventEmitter();
      setImmediate(() => child.emit("close", 1));
      return child;
    }) as unknown as typeof nodeSpawn;
    await new UnixSandbox({ spawn, pidsOf: async () => [] }).killAll(USERS.claude);
    expect(spawns).toBe(0);

    const stubborn = new UnixSandbox({ spawn, pidsOf: async () => [7], killRounds: 3, settleMs: 0 });
    await expect(stubborn.killAll(USERS.claude)).rejects.toThrow(/Could not stop 1 process\(es\) of agent-claude/);
    expect(spawns).toBe(3);
  });
});

describe("readAgentFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agent-file-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a regular file up to the limit and refuses links, directories and missing files", async () => {
    await writeFile(join(dir, "summary.md"), "# Title\n\nBody");
    await symlink(join(dir, "summary.md"), join(dir, "link.md"));
    await mkdir(join(dir, "folder"));
    expect(await readAgentFile(join(dir, "summary.md"))).toBe("# Title\n\nBody");
    expect(await readAgentFile(join(dir, "summary.md"), 7)).toBe("# Title");
    expect(await readAgentFile(join(dir, "link.md"))).toBeUndefined();
    expect(await readAgentFile(join(dir, "folder"))).toBeUndefined();
    expect(await readAgentFile(join(dir, "missing.md"))).toBeUndefined();
  });
});
