// Whether the scan runner can be used, in words: for the Settings page while appsec is on.

import { isGitLibError } from "@gitlib/core";
import type { HealthResponse } from "./contract.js";
import { DEFAULT_SCAN_RUNNER_URL, ScanRunnerError, type ScanRunner } from "./client.js";

export interface ScanRunnerUrl {
  url: string;
  /** True when GITLIB_SCAN_RUNNER_URL sets it. */
  fromEnv: boolean;
}

/**
 * The runner's address: GITLIB_SCAN_RUNNER_URL, or `http://scan-runner:4200` (its name on the Compose network). Throws
 * ScanRunnerError when the variable is set to something that is not an http(s) address.
 */
export function scanRunnerUrlFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): ScanRunnerUrl {
  const raw = env["GITLIB_SCAN_RUNNER_URL"]?.trim();
  if (!raw) return { url: DEFAULT_SCAN_RUNNER_URL, fromEnv: false };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ScanRunnerError(`GITLIB_SCAN_RUNNER_URL must be an http:// or https:// address, like ${DEFAULT_SCAN_RUNNER_URL}.`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new ScanRunnerError(`GITLIB_SCAN_RUNNER_URL must be an http:// or https:// address without a user name, like ${DEFAULT_SCAN_RUNNER_URL}.`);
  }
  return { url: raw.replace(/\/+$/, ""), fromEnv: true };
}

export type ScanRunnerCheck =
  | {
      reachable: true;
      health: HealthResponse;
      /** What keeps some scans from working, in words; empty when everything is ready. */
      problems: string[];
    }
  | { reachable: false; error: string };

const TOOL_NAMES: Record<keyof HealthResponse["tools"], string> = { git: "git", syft: "Syft", osvScanner: "OSV-Scanner", gitleaks: "Gitleaks", opengrep: "Opengrep", trivy: "Trivy" };

/** The words for a runner built before secret scanning. */
export const RUNNER_WITHOUT_SECRETS =
  "This scan runner was built before secret scanning, so repositories are not scanned for secrets: rebuild it with `docker compose up -d --build scan-runner`.";

export interface HealthProblemOptions {
  /**
   * The id of the secret-hashing key in gitlib's app home, or null when there is none yet. Given, the runner's key is
   * checked against it.
   */
  secretKeyId?: string | null;
}

/** What in a health report keeps some scans from working. */
export function healthProblems(health: HealthResponse, options: HealthProblemOptions = {}): string[] {
  const problems: string[] = [];
  for (const [key, name] of Object.entries(TOOL_NAMES) as [keyof HealthResponse["tools"], string][]) {
    if (health.tools[key] === null) problems.push(`${name} could not be run in the scan runner.`);
  }
  if (health.tools.opengrep === undefined) {
    problems.push("The scan runner was built before code scanning: rebuild it (scripts/deploy.sh does) to scan code.");
  } else if (health.rules?.code === null) {
    problems.push("The scan runner's image has no code rules, so code scans fail: rebuild it.");
  }
  if (health.tools.opengrep !== undefined && health.tools.trivy === undefined) {
    problems.push("The scan runner was built before infrastructure scanning: rebuild it (scripts/deploy.sh does) to scan configuration and base images.");
  }
  if (health.tools.gitleaks === undefined || !health.secretKey) {
    problems.push(RUNNER_WITHOUT_SECRETS);
  } else if (options.secretKeyId !== undefined && options.secretKeyId !== null) {
    if (health.secretKey.id === null) problems.push(`Secret scans will fail: ${health.secretKey.error ?? "the scan runner cannot read the secret-hashing key."}`);
    else if (health.secretKey.id !== options.secretKeyId) {
      problems.push(
        `Secret scans will fail: the scan runner reads a secret-hashing key (id ${health.secretKey.id}) that is not gitlib's (id ${options.secretKeyId}). It must mount the appsec-key volume web writes.`,
      );
    }
  }
  const failed = health.osv.ecosystems.filter((item) => item.lastError);
  for (const item of failed) {
    problems.push(
      item.database
        ? `The OSV database for ${item.ecosystem} could not be refreshed (${item.lastError}); the previous snapshot is still used.`
        : `The OSV database for ${item.ecosystem} could not be downloaded: ${item.lastError}`,
    );
  }
  const missing = health.osv.ecosystems.filter((item) => !item.database && !item.lastError).map((item) => item.ecosystem);
  if (missing.length > 0) {
    problems.push(
      `No OSV database yet for ${missing.join(", ")}${health.osv.refreshing ? " (downloading now)" : ""}; packages from ${
        missing.length === 1 ? "it" : "them"
      } are reported as unchecked until one arrives.`,
    );
  }
  return problems;
}

/** Asks the runner for its health. Never throws for an unreachable or confused runner: that is the answer. */
export async function checkScanRunner(runner: ScanRunner, signal?: AbortSignal, options: HealthProblemOptions = {}): Promise<ScanRunnerCheck> {
  try {
    const health = await runner.health(signal);
    return { reachable: true, health, problems: healthProblems(health, options) };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isGitLibError(error)) return { reachable: false, error: error.message };
    throw error;
  }
}
