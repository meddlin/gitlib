// Everything the worker does with git and gh. The agent never runs any of this: it has no token, and the worker
// pushes and opens the PR after the agent has stopped.
//
// The agent can write anywhere its user can, including the clone's .git directory and ~/.gitconfig. So every git
// and gh command here ignores global and system config, runs with hooks disabled, and the clone's .git/config is
// put back to the copy taken right after cloning before anything is pushed.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRequest } from "./contract.js";
import { redact } from "./env.js";

export type RepoRef = JobRequest["repo"];

export interface CloneResult {
  /** The commit the agent's branch starts from. */
  baseSha: string;
  /** `.git/config` as git wrote it, restored before pushing. */
  trustedConfig: string;
}

export interface GitOps {
  clone(input: { repo: RepoRef; dir: string; branch: string; agent: string; signal: AbortSignal }): Promise<CloneResult>;
  /** Commits on `branch` that are not in `baseSha`. Restores the trusted config first. */
  commitsAhead(input: { dir: string; branch: string; clone: CloneResult; signal: AbortSignal }): Promise<number>;
  push(input: { repo: RepoRef; dir: string; branch: string; clone: CloneResult; signal: AbortSignal }): Promise<void>;
  /** Opens a draft PR and returns its URL. */
  openDraftPr(input: {
    repo: RepoRef;
    branch: string;
    title: string;
    body: string;
    signal: AbortSignal;
  }): Promise<string>;
  remove(dir: string): Promise<void>;
}

export interface CliGitOpsOptions {
  token: string | undefined;
  /** Commit author for the agent's commits. */
  authorName?: string;
  authorEmail?: string;
  /** Base environment (PATH, TZ, ...). The token is added per command, never taken from here. */
  baseEnv?: NodeJS.ProcessEnv;
}

const OUTPUT_LIMIT = 10 * 1024 * 1024;

export class CliGitOps implements GitOps {
  private readonly token: string | undefined;
  private readonly authorName: string;
  private readonly authorEmail: string;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(options: CliGitOpsOptions) {
    this.token = options.token || undefined;
    this.authorName = options.authorName ?? "gitlib agent";
    this.authorEmail = options.authorEmail ?? "gitlib-agent@users.noreply.github.com";
    this.baseEnv = options.baseEnv ?? process.env;
  }

  async clone({ repo, dir, branch, agent, signal }: Parameters<GitOps["clone"]>[0]): Promise<CloneResult> {
    await this.git(
      ["clone", "--no-tags", "--single-branch", "--branch", repo.defaultBranch, "--", repo.cloneUrl, dir],
      { signal, authFor: repo.cloneUrl },
    );
    await this.git(["-C", dir, "switch", "--create", branch], { signal });
    await this.git(["-C", dir, "config", "user.name", `${this.authorName} (${agent})`], { signal });
    await this.git(["-C", dir, "config", "user.email", this.authorEmail], { signal });
    const baseSha = (await this.git(["-C", dir, "rev-parse", "HEAD"], { signal })).trim();
    const trustedConfig = await readFile(join(dir, ".git", "config"), "utf8");
    return { baseSha, trustedConfig };
  }

  async commitsAhead({ dir, branch, clone, signal }: Parameters<GitOps["commitsAhead"]>[0]): Promise<number> {
    await this.restore(dir, clone);
    const out = await this.git(["-C", dir, "rev-list", "--count", `refs/heads/${branch}`, "--not", clone.baseSha], {
      signal,
    });
    return Number.parseInt(out.trim(), 10) || 0;
  }

  async push({ repo, dir, branch, clone, signal }: Parameters<GitOps["push"]>[0]): Promise<void> {
    await this.restore(dir, clone);
    // --force: the branch is the worker's own (agent/<agent>/issue-<n>), and a retry after a failed run replaces it.
    await this.git(
      ["-C", dir, "push", "--force", "--no-verify", "--", repo.cloneUrl, `refs/heads/${branch}:refs/heads/${branch}`],
      { signal, authFor: repo.cloneUrl },
    );
  }

  async openDraftPr({ repo, branch, title, body, signal }: Parameters<GitOps["openDraftPr"]>[0]): Promise<string> {
    if (!this.token) throw new Error("GITLIB_AGENT_GITHUB_TOKEN is not set");
    // A fresh, empty config dir and cwd, so nothing the agent wrote (gh config, aliases, a repo) is read.
    const scratch = await mkdtemp(join(tmpdir(), "gitlib-gh-"));
    try {
      const bodyFile = join(scratch, "body.md");
      await writeFile(bodyFile, body, "utf8");
      const out = await run(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          `${repo.owner}/${repo.name}`,
          "--draft",
          "--base",
          repo.defaultBranch,
          "--head",
          branch,
          "--title",
          title,
          "--body-file",
          bodyFile,
        ],
        {
          cwd: scratch,
          signal,
          env: {
            ...this.isolatedEnv(scratch),
            GH_TOKEN: this.token,
            GH_CONFIG_DIR: join(scratch, "gh"),
            GH_PROMPT_DISABLED: "1",
            GH_NO_UPDATE_NOTIFIER: "1",
            NO_COLOR: "1",
          },
        },
        [this.token],
      );
      const url = out
        .trim()
        .split("\n")
        .reverse()
        .find((line) => /^https:\/\/\S+\/pull\/\d+/.test(line.trim()));
      if (!url) throw new Error(`gh pr create printed no PR URL: ${out.trim().slice(0, 500)}`);
      return url.trim();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async remove(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }

  /** Put back the config git wrote at clone time and remove any hooks, before git reads the repository again. */
  private async restore(dir: string, clone: CloneResult): Promise<void> {
    await writeFile(join(dir, ".git", "config"), clone.trustedConfig, "utf8");
    await rm(join(dir, ".git", "config.worktree"), { force: true });
    await rm(join(dir, ".git", "hooks"), { recursive: true, force: true });
  }

  private async git(args: string[], opts: { signal: AbortSignal; authFor?: string }): Promise<string> {
    const env = this.isolatedEnv(tmpdir());
    const config: [string, string][] = [
      ["core.hooksPath", "/dev/null"],
      ["core.fsmonitor", "false"],
      ["protocol.file.allow", "never"],
    ];
    if (opts.authFor) {
      if (!this.token) throw new Error("GITLIB_AGENT_GITHUB_TOKEN is not set");
      const origin = new URL(opts.authFor).origin;
      const basic = Buffer.from(`x-access-token:${this.token}`).toString("base64");
      // Passed in the environment (not argv, not .git/config) and only sent to the clone URL's host.
      config.push([`http.${origin}/.extraheader`, `AUTHORIZATION: basic ${basic}`]);
    }
    config.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    env.GIT_CONFIG_COUNT = String(config.length);
    return run("git", args, { env, signal: opts.signal }, [this.token]);
  }

  /** PATH and locale from the worker, a HOME with nothing in it, and no global or system git config. */
  private isolatedEnv(home: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"]) {
      const value = this.baseEnv[key];
      if (value !== undefined) env[key] = value;
    }
    env.HOME = home;
    env.XDG_CONFIG_HOME = join(home, ".config-unused");
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_ASKPASS = "/bin/false";
    return env;
  }
}

function run(
  bin: string,
  args: string[],
  opts: { env: Record<string, string>; signal: AbortSignal; cwd?: string },
  secrets: (string | undefined)[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { env: opts.env, signal: opts.signal, cwd: opts.cwd, maxBuffer: OUTPUT_LIMIT },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message).toString().trim().split("\n").slice(-5).join("\n");
          reject(new Error(redact(`${bin} ${args[0] === "-C" ? args[2] : args[0]} failed: ${detail}`, secrets)));
          return;
        }
        resolve(stdout.toString());
      },
    );
  });
}
