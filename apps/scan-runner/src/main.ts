// Entry point of the scan-runner container.

import { mkdir } from "node:fs/promises";
import { runCodeJob } from "./code.js";
import { runImageJob } from "./image.js";
import { runInfrastructureJob } from "./infra.js";
import { RegistryClient } from "./registry.js";
import { loadConfig } from "./config.js";
import { JobQueue } from "./jobs.js";
import { runMatchJob } from "./match.js";
import { SubsetIndexes } from "./osv-subset.js";
import { SnapshotStore } from "./osv-db.js";
import { Git } from "./repo.js";
import { loadRuleIndex } from "./rules.js";
import { runSbomJob } from "./sbom.js";
import { runSecretsJob, secretKeyStatus } from "./secrets.js";
import { createRunnerServer } from "./server.js";
import { ToolVersions } from "./tools.js";

/** How often the runner looks for ecosystems whose daily check is due. */
const REFRESH_TICK_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  // The runner needs no privileges: it reads the repos mount and writes only its own volumes. Refuse root, so a slip in
  // the image or the compose file does not hand root to the scanners.
  if (process.getuid?.() === 0 && process.env.GITLIB_SCAN_ALLOW_ROOT !== "1") {
    throw new Error("The scan runner must not run as root (the image runs it as the user `scanner`)");
  }
  const { config, warnings } = loadConfig(process.env);
  for (const warning of warnings) console.warn(`scan-runner: ${warning}`);
  await mkdir(config.scratchDir, { recursive: true });

  const git = new Git();
  // Indexes of large OSV databases, so each match reads only the advisories its SBOM can match (osv-subset.ts).
  const subsets = new SubsetIndexes();
  const commands = { syft: ["syft"], osvScanner: ["osv-scanner"], gitleaks: ["gitleaks"], opengrep: ["opengrep"], trivy: ["trivy"] };
  const registry = new RegistryClient();
  const rules = await loadRuleIndex(config.rulesDir);
  if (rules.error) console.warn(`scan-runner: ${rules.error}; code scans will fail`);
  const versions = new ToolVersions(commands, git);
  const store = await SnapshotStore.open({
    dir: config.osvDbDir,
    ecosystems: config.ecosystems,
    refreshHours: config.refreshHours,
    maxDownloadBytes: config.maxDbBytes,
  });

  const jobs = new JobQueue({
    scratchDir: config.scratchDir,
    defaultTimeoutSeconds: config.jobTimeoutSeconds,
    handlers: {
      sbom: (request, ctx) =>
        runSbomJob(request, ctx, {
          git,
          syft: commands.syft,
          versions,
          reposDir: config.reposDir,
          maxOutputBytes: config.maxOutputBytes,
          maxCopyBytes: config.maxCopyBytes,
          baseEnv: process.env,
        }),
      match: (request, ctx) =>
        runMatchJob(request, ctx, {
          osvScanner: commands.osvScanner,
          versions,
          store,
          maxOutputBytes: config.maxOutputBytes,
          baseEnv: process.env,
          subsets,
        }),
      code: (request, ctx) =>
        runCodeJob(request, ctx, {
          git,
          opengrep: commands.opengrep,
          versions,
          rules: rules.index,
          reposDir: config.reposDir,
          maxOutputBytes: config.maxOutputBytes,
          maxCopyBytes: config.maxCopyBytes,
          baseEnv: process.env,
        }),
      infrastructure: (request, ctx) =>
        runInfrastructureJob(request, ctx, {
          git,
          trivy: commands.trivy,
          opengrep: commands.opengrep,
          versions,
          rules: rules.index,
          reposDir: config.reposDir,
          maxOutputBytes: config.maxOutputBytes,
          maxCopyBytes: config.maxCopyBytes,
          baseEnv: process.env,
        }),
      image: (request, ctx) => runImageJob(request, ctx, { registry, syft: commands.syft, versions, maxOutputBytes: config.maxOutputBytes, baseEnv: process.env }),
      secrets: (request, ctx) =>
        runSecretsJob(request, ctx, {
          git,
          gitleaks: commands.gitleaks,
          versions,
          reposDir: config.reposDir,
          keyPath: config.secretKeyPath,
          maxOutputBytes: config.maxOutputBytes,
          baseEnv: process.env,
        }),
    },
  });
  await jobs.init();

  const refresh = () => {
    store.refreshDue().catch((error: unknown) => console.error(`scan-runner: OSV refresh failed: ${String(error)}`));
  };
  refresh();
  setInterval(refresh, REFRESH_TICK_MS).unref();

  const server = createRunnerServer({
    jobs,
    osv: { status: () => store.status(), refresh },
    tools: () => versions.all(),
    rules: () => ({ code: rules.index.info("code"), compose: rules.index.info("compose") }),
    secretKey: () => secretKeyStatus(config.secretKeyPath),
    maxRequestBytes: config.maxRequestBytes,
  });
  server.listen(config.port, "0.0.0.0", () => {
    console.log(
      `scan-runner listening on :${config.port}; repos at ${config.reposDir}; OSV ecosystems: ${
        config.ecosystems.join(", ") || "only as needed"
      }`,
    );
  });

  const shutdown = (signal: string) => {
    console.log(`scan-runner: ${signal}, stopping jobs`);
    server.close();
    jobs.cancelAll().finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 20_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
