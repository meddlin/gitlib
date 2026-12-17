// The scanners' versions, as each scanner reports it. Every result names the version that made it.

import { tmpdir } from "node:os";
import type { HealthResponse } from "./contract.js";
import { runTool, tail, toolEnv } from "./exec.js";
import type { Git } from "./repo.js";

export interface ToolCommands {
  /** argv prefixes; tests put fakes here. */
  syft: string[];
  osvScanner: string[];
  opengrep: string[];
  trivy: string[];
  gitleaks: string[];
}

export class ToolVersions {
  private readonly cache = new Map<string, Promise<string>>();

  constructor(
    private readonly commands: ToolCommands,
    private readonly git: Git,
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  /** "1.57.2", from `syft version -o json`. */
  syft(signal: AbortSignal): Promise<string> {
    return this.cached("syft", async () => {
      const out = await this.run("syft", this.commands.syft, ["version", "-o", "json"], signal);
      const version = (JSON.parse(out) as { version?: unknown }).version;
      if (typeof version !== "string" || version === "") throw new Error("syft version printed no version");
      return version;
    });
  }

  /** "2.7.1", from `osv-scanner --version`. */
  osvScanner(signal: AbortSignal): Promise<string> {
    return this.cached("osv-scanner", async () => {
      const out = await this.run("osv-scanner", this.commands.osvScanner, ["--version"], signal);
      const version = /osv-scanner version:\s*(\S+)/.exec(out)?.[1];
      if (!version) throw new Error(`osv-scanner --version printed no version: ${out.slice(0, 200)}`);
      return version;
    });
  }

  /** "2.1.0", from `opengrep --version`. */
  opengrep(signal: AbortSignal): Promise<string> {
    return this.cached("opengrep", async () => {
      const out = await this.run("opengrep", this.commands.opengrep, ["--version"], signal);
      const version = /(\d+\.\d+\.\d+\S*)/.exec(out.trim())?.[1];
      if (!version) throw new Error(`opengrep --version printed no version: ${out.slice(0, 200)}`);
      return version;
    });
  }

  /** "8.30.1", from `gitleaks version` ("v8.30.1"). */
  gitleaks(signal: AbortSignal): Promise<string> {
    return this.cached("gitleaks", async () => {
      const out = await this.run("gitleaks", this.commands.gitleaks, ["version"], signal);
      const version = /^v?(\d+\.\d+\.\d+\S*)/.exec(out.trim())?.[1];
      if (!version) throw new Error(`gitleaks version printed no version: ${out.slice(0, 200)}`);
      return version;
    });
  }

  /** "0.77.0", from `trivy --version` ("Version: 0.77.0"). */
  trivy(signal: AbortSignal): Promise<string> {
    return this.cached("trivy", async () => {
      const out = await this.run("trivy", this.commands.trivy, ["--version"], signal);
      const version = /Version:\s*(\S+)/.exec(out)?.[1];
      if (!version) throw new Error(`trivy --version printed no version: ${out.slice(0, 200)}`);
      return version;
    });
  }

  gitVersion(signal: AbortSignal): Promise<string> {
    return this.cached("git", () => this.git.version(signal));
  }

  /** For /health: each version, or null for a tool that cannot be run. */
  async all(): Promise<HealthResponse["tools"]> {
    const signal = AbortSignal.timeout(30_000);
    const [git, syft, osvScanner, gitleaks, opengrep, trivy] = await Promise.all([
      this.gitVersion(signal).catch(() => null),
      this.syft(signal).catch(() => null),
      this.osvScanner(signal).catch(() => null),
      this.gitleaks(signal).catch(() => null),
      this.opengrep(signal).catch(() => null),
      this.trivy(signal).catch(() => null),
    ]);
    return { git, syft, osvScanner, gitleaks, opengrep, trivy };
  }

  /** The binaries do not change while the container runs; a failed lookup is retried next time. */
  private cached(key: string, load: () => Promise<string>): Promise<string> {
    let entry = this.cache.get(key);
    if (!entry) {
      entry = load();
      this.cache.set(key, entry);
      entry.catch(() => this.cache.delete(key));
    }
    return entry;
  }

  private async run(name: string, command: string[], args: string[], signal: AbortSignal): Promise<string> {
    const home = tmpdir();
    const run = await runTool(command, args, {
      name,
      cwd: home,
      env: toolEnv(this.baseEnv, { HOME: home, SYFT_CHECK_FOR_APP_UPDATE: "false" }),
      signal,
      maxOutputBytes: 64 * 1024,
    });
    if (run.code !== 0) throw new Error(`${name} ${args.join(" ")} failed: ${tail(run.stderr) || `exit code ${run.code}`}`);
    return run.stdout.toString("utf8");
  }
}
