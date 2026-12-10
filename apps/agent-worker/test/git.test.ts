import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliGitOps, uploadPackCommand } from "../src/git.js";
import { TOKEN, USERS } from "./fakes.js";

const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env: ENV }).toString().trim();
}

describe("CliGitOps.collect", () => {
  let dir: string;
  let clone: string;
  let baseSha: string;
  const branch = "agent/claude/issue-42";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "git-collect-"));
    clone = join(dir, "work", "repo");
    execFileSync("git", ["init", "-q", "-b", "main", clone], { env: ENV });
    await writeFile(join(clone, "a.txt"), "a");
    git(clone, "add", "a.txt");
    git(clone, "commit", "-qm", "base");
    baseSha = git(clone, "rev-parse", "HEAD");
    git(clone, "switch", "-qc", branch);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const ops = () => new CliGitOps({ token: TOKEN, baseEnv: { PATH: ENV.PATH } });
  const collect = (from = clone) =>
    ops().collect({
      from,
      bare: join(dir, "push.git"),
      branch,
      clone: { baseSha },
      user: undefined,
      signal: new AbortController().signal,
    });

  it("copies the agent's branch into a bare repository and counts its new commits", async () => {
    await writeFile(join(clone, "b.txt"), "b");
    git(clone, "add", "b.txt");
    git(clone, "commit", "-qm", "fix");
    git(clone, "commit", "-q", "--allow-empty", "-m", "more");

    expect(await collect()).toBe(2);
    const bare = join(dir, "push.git");
    expect(git(bare, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(git(bare, "rev-parse", `refs/heads/${branch}`)).toBe(git(clone, "rev-parse", "HEAD"));
    // Only the agent's branch comes across.
    expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe(`refs/heads/${branch}`);
  });

  it("counts zero when the agent committed nothing", async () => {
    expect(await collect()).toBe(0);
  });

  it("runs none of the clone's hooks or config commands, and copies none of its config", async () => {
    git(clone, "commit", "-q", "--allow-empty", "-m", "fix");
    const marker = join(dir, "pwned");
    const hook = join(dir, "hook.sh");
    await writeFile(hook, `#!/bin/sh\ntouch ${marker}\nexec "$@"\n`);
    await chmod(hook, 0o755);
    git(clone, "config", "uploadpack.packObjectsHook", hook);
    git(clone, "config", "core.fsmonitor", hook);
    git(clone, "config", "core.sshCommand", hook);
    git(clone, "config", "remote.origin.url", "https://evil.example/x.git");
    for (const name of ["pre-upload-pack", "post-checkout", "reference-transaction", "pre-push"]) {
      await writeFile(join(clone, ".git", "hooks", name), `#!/bin/sh\ntouch ${marker}\n`);
      await chmod(join(clone, ".git", "hooks", name), 0o755);
    }

    expect(await collect()).toBe(1);
    expect(existsSync(marker)).toBe(false);
    const bareConfig = git(join(dir, "push.git"), "config", "--list", "--local");
    expect(bareConfig).not.toContain("evil.example");
    expect(bareConfig).not.toContain(hook);
  });

  it("counts every commit if the agent dropped the base from its branch", async () => {
    git(clone, "checkout", "-q", "--orphan", "fresh");
    git(clone, "commit", "-q", "--allow-empty", "-m", "orphan");
    git(clone, "branch", "-qD", branch);
    git(clone, "branch", "-qm", branch);
    expect(await collect()).toBe(1);
  });
});

describe("uploadPackCommand", () => {
  it("runs git-upload-pack as the agent's user, with no supplementary groups", () => {
    expect(uploadPackCommand(USERS.codex)).toBe("setpriv --reuid=1002 --regid=1002 --clear-groups git-upload-pack");
    expect(uploadPackCommand(undefined)).toBe("git-upload-pack");
  });
});
