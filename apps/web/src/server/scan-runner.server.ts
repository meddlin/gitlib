import { AppsecSecretKeyError, ScanRunnerClient, UNMATCHABLE_ECOSYSTEMS, checkScanRunner, readSecretKey, scanRunnerUrlFromEnv, type ScanRunner } from "@gitlib/appsec";
import { isGitLibError, type GitLibApp } from "@gitlib/core";
import { requireAppsec } from "./appsec.server";
import { getApp } from "./gitlib.server";

/** What the Settings page shows about the scan runner while appsec is on. */
export interface ScanRunnerStatusView {
  /** The address `web` uses: GITLIB_SCAN_RUNNER_URL, or http://scan-runner:4200. */
  url: string;
  urlFromEnv: boolean;
  reachable: boolean;
  /** Why it could not be reached; null when it could. */
  error: string | null;
  /**
   * Each tool's version, or null when it could not be run. Null when the runner was not reached. `gitleaks` is missing
   * from a runner built before secret scanning, `opengrep` from one built before code scanning, `trivy` from one built
   * before infrastructure scanning.
   */
  tools: { git: string | null; syft: string | null; osvScanner: string | null; gitleaks?: string | null; opengrep?: string | null; trivy?: string | null } | null;
  /** The rules code scans run with, e.g. "gitlab-sast-rules v2.10.3 (413 rules)"; null when the runner has none. */
  codeRules?: string | null;
  /** gitlib's Compose rules, e.g. "gitlib-compose-rules 1 (6 rules)"; null when the runner has none. */
  composeRules?: string | null;
  /**
   * The secret-hashing key: the id of gitlib's (null before the first secret scan makes one) and of the one the runner
   * reads (null when it reads none). Null when the runner was not reached or predates secret scanning.
   */
  secretKey: { gitlib: string | null; runner: string | null } | null;
  /** OSV database snapshots: how many ecosystems have one, of those the runner keeps. */
  osv: { ready: number; total: number; refreshing: boolean } | null;
  /** Ecosystems no OSV-Scanner version can match, and why (shown whatever the runner's state). */
  unmatchable: { ecosystem: string; why: string }[];
  running: string | null;
  queued: number;
  /** What keeps some scans from working, in words. */
  problems: string[];
}

const UNMATCHABLE_LIST = Object.entries(UNMATCHABLE_ECOSYSTEMS).map(([ecosystem, why]) => ({ ecosystem, why }));

/** The health check is quick when the runner is up; a stopped container fails at once on the Compose network. */
const STATUS_TIMEOUT_MS = 10_000;

type Env = Readonly<Record<string, string | undefined>>;

/** The runner `web` talks to, at GITLIB_SCAN_RUNNER_URL or its name on the Compose network. */
export function scanRunnerFromEnv(env: Env = process.env): ScanRunner {
  return new ScanRunnerClient(scanRunnerUrlFromEnv(env).url, { timeoutMs: STATUS_TIMEOUT_MS });
}

/**
 * Whether the scan runner is reachable and ready. Only while appsec is on: with it off this answers 404 before
 * anything is sent to the runner. `runner` is for tests; by default the address comes from the environment.
 */
export async function buildScanRunnerStatus(app: GitLibApp = getApp(), runner?: ScanRunner, env: Env = process.env): Promise<ScanRunnerStatusView> {
  requireAppsec(app);
  const unreachable = (url: string, urlFromEnv: boolean, error: string): ScanRunnerStatusView => ({
    url,
    urlFromEnv,
    reachable: false,
    unmatchable: UNMATCHABLE_LIST,
    error,
    tools: null,
    secretKey: null,
    osv: null,
    running: null,
    queued: 0,
    problems: [],
  });

  let url: string;
  let urlFromEnv: boolean;
  try {
    ({ url, fromEnv: urlFromEnv } = scanRunnerUrlFromEnv(env));
  } catch (error) {
    if (isGitLibError(error)) return unreachable(env["GITLIB_SCAN_RUNNER_URL"]?.trim() ?? "", true, error.message);
    throw error;
  }

  // gitlib's key, if it has one: the runner's must be the same, or its secret scans fail. Never made here.
  let keyId: string | null = null;
  const keyProblems: string[] = [];
  try {
    keyId = readSecretKey(app.config.appHome)?.id ?? null;
  } catch (error) {
    if (!(error instanceof AppsecSecretKeyError)) throw error;
    keyProblems.push(error.message);
  }
  const check = await checkScanRunner(runner ?? scanRunnerFromEnv(env), undefined, { secretKeyId: keyId });
  if (!check.reachable) return unreachable(url, urlFromEnv, check.error);
  const { health } = check;
  const problems = [...check.problems, ...keyProblems];
  return {
    url,
    urlFromEnv,
    reachable: true,
    error: null,
    tools: health.tools,
    secretKey: health.secretKey ? { gitlib: keyId, runner: health.secretKey.id } : null,
    osv: {
      ready: health.osv.ecosystems.filter((item) => item.database !== null).length,
      total: health.osv.ecosystems.length,
      refreshing: health.osv.refreshing,
    },
    running: health.running,
    queued: health.queued,
    problems,
    unmatchable: UNMATCHABLE_LIST,
    ...(health.rules ? { codeRules: health.rules.code ? `${health.rules.code.name} ${health.rules.code.version} (${health.rules.code.count} rules)` : null } : {}),
    ...(health.rules?.compose !== undefined
      ? { composeRules: health.rules.compose ? `${health.rules.compose.name} ${health.rules.compose.version} (${health.rules.compose.count} rules)` : null }
      : {}),
  };
}
