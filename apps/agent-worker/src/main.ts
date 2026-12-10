// Entry point of the agent-worker container.

import { mkdir } from "node:fs/promises";
import { assertNoApiKey } from "./env.js";
import { CliGitOps } from "./git.js";
import { JobManager } from "./jobs.js";
import { loadPlaybook } from "./playbook.js";
import { ClaudeRunner } from "./runners/claude.js";
import { CodexRunner } from "./runners/codex.js";
import { createWorkerServer } from "./server.js";

async function main(): Promise<void> {
  assertNoApiKey(process.env);

  const port = Number.parseInt(process.env.GITLIB_AGENT_WORKER_PORT ?? "", 10) || 4100;
  const scratchDir = process.env.GITLIB_AGENT_SCRATCH ?? "/scratch";
  const token = process.env.GITLIB_AGENT_GITHUB_TOKEN || undefined;
  await mkdir(scratchDir, { recursive: true });

  const jobs = new JobManager({
    runners: {
      claude: new ClaudeRunner({ mode: "claude" }),
      codex: new CodexRunner(),
      local: new ClaudeRunner({ mode: "local" }),
    },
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

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
