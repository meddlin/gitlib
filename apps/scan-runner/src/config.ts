// The runner's settings, from its environment (docker-compose.yml passes them through from .env).

import { isEcosystemName } from "./osv-db.js";
import { DEFAULT_SECRET_KEY_PATH } from "./secrets.js";

export interface RunnerConfig {
  port: number;
  /** The repos folder, mounted read-only. */
  reposDir: string;
  /** Job directories and results. */
  scratchDir: string;
  /** OSV database snapshots. */
  osvDbDir: string;
  /** The rules in the image: index.json, code/ and compose/ (Dockerfile.scan-runner, stage `rules`). */
  rulesDir: string;
  /** The secret-hashing key, mounted read-only from the app home. */
  secretKeyPath: string;
  /** Ecosystems whose databases are downloaded at start and kept up to date. */
  ecosystems: string[];
  /** Hours between change-feed checks per ecosystem; 0 = only download missing ones. */
  refreshHours: number;
  jobTimeoutSeconds: number;
  maxOutputBytes: number;
  maxCopyBytes: number;
  maxDbBytes: number;
  /** Largest request body (a match request carries a whole SBOM). */
  maxRequestBytes: number;
}

/** The language ecosystems a source repository most often has. Others are downloaded when an SBOM needs them. */
export const DEFAULT_ECOSYSTEMS = ["Go", "Hex", "Maven", "NuGet", "Packagist", "Pub", "PyPI", "RubyGems", "crates.io", "npm"];

/** OSV's change feed is checked at most once a day per ecosystem. */
export const MIN_REFRESH_HOURS = 24;

const MB = 1024 * 1024;

export function loadConfig(env: NodeJS.ProcessEnv): { config: RunnerConfig; warnings: string[] } {
  const warnings: string[] = [];
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be a whole number from ${min} to ${max} (got "${raw}")`);
    }
    return value;
  };

  let refreshHours = int("GITLIB_SCAN_OSV_REFRESH_HOURS", MIN_REFRESH_HOURS, 0, 24 * 365);
  if (refreshHours > 0 && refreshHours < MIN_REFRESH_HOURS) {
    warnings.push(
      `GITLIB_SCAN_OSV_REFRESH_HOURS=${refreshHours} is below ${MIN_REFRESH_HOURS}; OSV is checked at most daily, using ${MIN_REFRESH_HOURS}`,
    );
    refreshHours = MIN_REFRESH_HOURS;
  }

  const list = env.GITLIB_SCAN_OSV_ECOSYSTEMS?.trim();
  let ecosystems: string[];
  if (!list) ecosystems = [...DEFAULT_ECOSYSTEMS];
  else if (list.toLowerCase() === "none") ecosystems = [];
  else {
    ecosystems = [...new Set(list.split(",").map((name) => name.trim()).filter(Boolean))];
    const bad = ecosystems.filter((name) => !isEcosystemName(name));
    if (bad.length > 0) throw new Error(`GITLIB_SCAN_OSV_ECOSYSTEMS has names that are not OSV ecosystems: ${bad.join(", ")}`);
  }

  const maxOutputMb = int("GITLIB_SCAN_MAX_OUTPUT_MB", 64, 1, 4096);
  return {
    config: {
      port: int("GITLIB_SCAN_RUNNER_PORT", 4200, 1, 65535),
      reposDir: env.GITLIB_SCAN_REPOS?.trim() || "/repos",
      scratchDir: env.GITLIB_SCAN_SCRATCH?.trim() || "/scratch",
      osvDbDir: env.GITLIB_SCAN_OSV_DB?.trim() || "/osv-db",
      rulesDir: env.GITLIB_SCAN_RULES?.trim() || "/opt/scan-rules",
      secretKeyPath: env.GITLIB_SCAN_SECRET_KEY?.trim() || DEFAULT_SECRET_KEY_PATH,
      ecosystems,
      refreshHours,
      jobTimeoutSeconds: int("GITLIB_SCAN_JOB_TIMEOUT_SECONDS", 900, 1, 3600),
      maxOutputBytes: maxOutputMb * MB,
      maxCopyBytes: int("GITLIB_SCAN_MAX_COPY_MB", 2048, 1, 1024 * 1024) * MB,
      maxDbBytes: int("GITLIB_SCAN_OSV_MAX_DB_MB", 2048, 1, 1024 * 1024) * MB,
      // An SBOM sent back for matching is as large as the largest one syft may print, plus room for the envelope.
      maxRequestBytes: maxOutputMb * MB + MB,
    },
    warnings,
  };
}
