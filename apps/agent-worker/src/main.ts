// Entry point of the agent-worker container.

import { lchown, lstat, mkdir, readFile } from "node:fs/promises";
import { assertNoApiKey } from "./env.js";
import { CliGitOps } from "./git.js";
import { JobManager } from "./jobs.js";
import { loadPlaybook } from "./playbook.js";
import { ClaudeRunner } from "./runners/claude.js";
import { CodexRunner } from "./runners/codex.js";
import { agentUsersFromPasswd, UnixSandbox, type AgentUser } from "./sandbox.js";
import { createWorkerServer } from "./server.js";

async function main(): Promise<void> {
  assertNoApiKey(process.env);

  const port = Number.parseInt(process.env.GITLIB_AGENT_WORKER_PORT ?? "", 10) || 4100;
  const scratchDir = process.env.GITLIB_AGENT_SCRATCH ?? "/scratch";
  const token = process.env.GITLIB_AGENT_GITHUB_TOKEN || undefined;
  await mkdir(scratchDir, { recursive: true });
  const sandbox = await createSandbox();

  const jobs = new JobManager({
    runners: {
      claude: new ClaudeRunner({ mode: "claude" }),
      codex: new CodexRunner(),
      local: new ClaudeRunner({ mode: "local" }),
    },
    sandbox,
    git: new CliGitOps({
      token,
      authorName: process.env.GITLIB_AGENT_GIT_NAME || undefined,
      authorEmail: process.env.GITLIB_AGENT_GIT_EMAIL || undefined,
    }),
    scratchDir,
    playbook: await loadPlaybook(process.env.GITLIB_AGENT_PLAYBOOK || undefined),
    githubToken: token,
    baseEnv: process.env,
  });

  const server = createWorkerServer(jobs);
  server.listen(port, "0.0.0.0", () => {
    console.log(`agent-worker listening on :${port}${token ? "" : " (GITLIB_AGENT_GITHUB_TOKEN is not set)"}`);
  });

  const shutdown = (signal: string) => {
    console.log(`agent-worker: ${signal}, cancelling running jobs`);
    server.close();
    jobs.cancelAll().finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 25_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

/**
 * The worker runs as root so it can start each agent as that agent's own user (see sandbox.ts). Running it as any
 * other user would put the agents and the GitHub token under one uid again, so that is refused unless
 * GITLIB_AGENT_SAME_USER=1 says this is a development machine.
 */
async function createSandbox(): Promise<UnixSandbox> {
  if (process.getuid?.() !== 0) {
    if (process.env.GITLIB_AGENT_SAME_USER === "1") {
      console.warn("agent-worker: GITLIB_AGENT_SAME_USER=1, agents run as the worker's own user (development only)");
      return new UnixSandbox();
    }
    throw new Error(
      "The agent worker must run as root, so it can run each agent as a separate user that cannot reach its GitHub " +
        "token. Set GITLIB_AGENT_SAME_USER=1 only on a development machine.",
    );
  }
  const users = agentUsersFromPasswd(await readFile("/etc/passwd", "utf8"));
  for (const user of Object.values(users)) await ensureHome(user);
  return new UnixSandbox({ users });
}

/**
 * The agent-home volume holds one HOME per agent user. The image creates them; this only covers a volume that lacks
 * one. Only the top directory is touched, never followed into. (No chmod: with the capabilities Compose leaves the
 * worker, root may not chmod a directory it does not own.)
 */
async function ensureHome(user: AgentUser): Promise<void> {
  const info = await lstat(user.home).catch(() => undefined);
  if (!info) await mkdir(user.home, { recursive: true, mode: 0o700 });
  else if (!info.isDirectory()) throw new Error(`${user.home} is not a directory`);
  if (!info || info.uid !== user.uid || info.gid !== user.gid) await lchown(user.home, user.uid, user.gid);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
