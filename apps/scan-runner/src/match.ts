// The `match` job: OSV-Scanner over an SBOM, offline, against the runner's frozen database snapshots.
//
// OSV-Scanner skips the packages of an ecosystem whose database it cannot load and still reports the rest (exit 1
// with findings, or 127 with none). The only trace is a line on stderr. The runner downloads the databases an SBOM
// needs before the run and turns any that are still missing into `unchecked`, so "no findings" is never mistaken for
// "checked and clean".

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type MatchJobRequest, type MatchOutcome, type MatchResult, type UncheckedEcosystem } from "./contract.js";
import { ecosystemsInSbom } from "./ecosystems.js";
import { runTool, tail, toolEnv, type ToolRun } from "./exec.js";
import type { JobContext } from "./jobs.js";
import type { SnapshotStore } from "./osv-db.js";
import type { ToolVersions } from "./tools.js";

export interface MatchDeps {
  /** argv prefix for osv-scanner. */
  osvScanner: string[];
  versions: ToolVersions;
  store: Pick<SnapshotStore, "ensure" | "pin" | "status">;
  maxOutputBytes: number;
  baseEnv: NodeJS.ProcessEnv;
  killGraceMs?: number;
  now?: () => Date;
}

/** OSV-Scanner recognises an SBOM by its file name; `.cdx.json` is CycloneDX's convention. */
export const SBOM_FILE = "bom.cdx.json";

export async function runMatchJob(request: MatchJobRequest, ctx: JobContext, deps: MatchDeps): Promise<MatchResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { signal } = ctx;
  const version = await deps.versions.osvScanner(signal);

  const needed = ecosystemsInSbom(request.sbom);
  ctx.log(needed.length > 0 ? `Ecosystems in the SBOM: ${needed.join(", ")}` : "No package in the SBOM has a known ecosystem");
  const have = new Set(deps.store.status().ecosystems.filter((e) => e.database).map((e) => e.ecosystem));
  const toDownload = needed.filter((ecosystem) => !have.has(ecosystem));
  if (toDownload.length > 0) ctx.log(`Downloading OSV databases for ${toDownload.join(", ")}`);
  const missing = await deps.store.ensure(needed, signal);
  for (const { ecosystem, reason } of missing) ctx.log(`No database for ${ecosystem}: ${reason}`);

  const pinned = await deps.store.pin(request.jobId);
  try {
    const sbomPath = join(ctx.jobDir, SBOM_FILE);
    await writeFile(sbomPath, JSON.stringify(request.sbom), { mode: 0o600 });
    const home = join(ctx.jobDir, "home");
    await mkdir(home, { recursive: true });
    ctx.log(
      `Running osv-scanner ${version} against ${pinned.databases.length} snapshot(s): ` +
        pinned.databases.map((db) => `${db.ecosystem}@${db.sha256.slice(0, 12)}`).join(", "),
    );
    const run = await runTool(
      deps.osvScanner,
      ["scan", "source", "-L", sbomPath, "--format", "json", "--offline-vulnerabilities", "--offline"],
      {
        name: "osv-scanner",
        cwd: ctx.jobDir,
        env: toolEnv(deps.baseEnv, { HOME: home, TMPDIR: home, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: pinned.cacheDir }),
        signal,
        maxOutputBytes: deps.maxOutputBytes,
        ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
      },
    );
    const { outcome, report, loadErrors } = interpret(run);

    const unchecked = new Map<string, UncheckedEcosystem>();
    for (const entry of missing) unchecked.set(entry.ecosystem, entry);
    for (const entry of loadErrors) if (!unchecked.has(entry.ecosystem)) unchecked.set(entry.ecosystem, entry);
    return {
      jobId: request.jobId,
      type: "match",
      tool: { name: "osv-scanner", version },
      databases: pinned.databases,
      unchecked: [...unchecked.values()].sort((a, b) => a.ecosystem.localeCompare(b.ecosystem)),
      outcome,
      report,
      startedAt,
      finishedAt: now().toISOString(),
    };
  } finally {
    await pinned.release();
  }
}

const LOAD_ERROR = /could not load db for (.+?) ecosystem: (.+)$/gm;

/**
 * OSV-Scanner's exit codes: 0 no findings, 1 findings, 127 an error (also when every database it needed was
 * missing), 128 no packages. A 127 whose only errors are missing databases is a result, not a failure.
 */
export function interpret(run: ToolRun): {
  outcome: MatchOutcome;
  report: Record<string, unknown>;
  loadErrors: UncheckedEcosystem[];
} {
  const loadErrors = new Map<string, UncheckedEcosystem>();
  for (const match of run.stderr.matchAll(LOAD_ERROR)) {
    const ecosystem = match[1]!.trim();
    if (!loadErrors.has(ecosystem)) loadErrors.set(ecosystem, { ecosystem, reason: match[2]!.trim() });
  }
  const errors = [...loadErrors.values()];
  const text = run.stdout.toString("utf8").trim();
  const fail = () => new Error(`osv-scanner failed (exit code ${run.code}): ${tail(run.stderr) || "no message"}`);

  if (run.code === 128 && text === "") return { outcome: "no-packages", report: { results: [] }, loadErrors: errors };
  if (run.code !== 0 && run.code !== 1 && !(run.code === 127 && errors.length > 0)) throw fail();

  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch {
    throw fail();
  }
  if (!isRecord(report) || !Array.isArray(report.results)) throw fail();
  return { outcome: hasFindings(report.results) ? "vulnerabilities" : "clean", report, loadErrors: errors };
}

function hasFindings(results: unknown[]): boolean {
  return results.some(
    (result) =>
      isRecord(result) &&
      Array.isArray(result.packages) &&
      result.packages.some((pkg) => isRecord(pkg) && Array.isArray(pkg.vulnerabilities) && pkg.vulnerabilities.length > 0),
  );
}
