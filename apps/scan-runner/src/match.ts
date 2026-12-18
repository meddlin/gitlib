// The `match` job: OSV-Scanner over an SBOM, offline, against the runner's frozen database snapshots.
//
// OSV-Scanner skips the packages of an ecosystem whose database it cannot load and still reports the rest (exit 1
// with findings, or 127 with none). The only trace is a line on stderr. The runner downloads the databases an SBOM
// needs before the run and turns any that are still missing into `unchecked`, so "no findings" is never mistaken for
// "checked and clean".
//
// OSV-Scanner (2.7.1 and 2.8.0) also crashes ("panic: unsupported ecosystem GitHub Actions") when it compares a
// version against an advisory of an ecosystem it has no version rules for. That happens as soon as an SBOM lists a
// GitHub Action that has any advisory, and it would fail the whole match, losing every other ecosystem's findings.
// The runner then runs it again without that ecosystem's database and lists the ecosystem as unchecked, with why.
//
// OSV-Scanner loads a whole ecosystem database on every run, which for npm (214 MiB) took 6–7 s of each match. For a
// large database the run gets its own copy with only the advisories that name one of the SBOM's packages
// (osv-subset.ts): the same records, so the same findings, in well under a second. The result names the snapshot
// the copy was cut from.

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type MatchJobRequest, type MatchOutcome, type MatchResult, type UncheckedEcosystem } from "./contract.js";
import { ecosystemsInSbom, packageNamesInSbom } from "./ecosystems.js";
import { runTool, tail, toolEnv, type ToolRun } from "./exec.js";
import type { JobContext } from "./jobs.js";
import type { SnapshotStore } from "./osv-db.js";
import { entriesFor, type SubsetIndexes, writeSubset } from "./osv-subset.js";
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
  /** Indexes of large snapshots, kept between runs. Without it every database is used whole. */
  subsets?: SubsetIndexes;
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
    if (deps.subsets) await cutDatabases(request, ctx, pinned, deps.subsets, needed);
    const sbomPath = join(ctx.jobDir, SBOM_FILE);
    await writeFile(sbomPath, JSON.stringify(request.sbom), { mode: 0o600 });
    const home = join(ctx.jobDir, "home");
    await mkdir(home, { recursive: true });
    ctx.log(
      `Running osv-scanner ${version} against ${pinned.databases.length} snapshot(s): ` +
        pinned.databases.map((db) => `${db.ecosystem}@${db.sha256.slice(0, 12)}`).join(", "),
    );
    const scan = () =>
      runTool(deps.osvScanner, ["scan", "source", "-L", sbomPath, "--format", "json", "--offline-vulnerabilities", "--offline"], {
        name: "osv-scanner",
        cwd: ctx.jobDir,
        env: toolEnv(deps.baseEnv, { HOME: home, TMPDIR: home, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: pinned.cacheDir }),
        signal,
        maxOutputBytes: deps.maxOutputBytes,
        ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
      });
    // Databases left out of this run because OSV-Scanner crashes on them.
    const withheld = new Map<string, UncheckedEcosystem>();
    let run = await scan();
    for (let ecosystem = unsupportedEcosystem(run); ecosystem !== null; ecosystem = unsupportedEcosystem(run)) {
      // Only a database this run has can be left out, and each only once; otherwise the crash is the result.
      if (withheld.has(ecosystem) || !pinned.databases.some((db) => db.ecosystem === ecosystem)) break;
      ctx.log(`osv-scanner ${version} crashed on ${ecosystem} ("unsupported ecosystem"); running it again without that database`);
      withheld.set(ecosystem, {
        ecosystem,
        reason: `osv-scanner ${version} cannot match ${ecosystem} packages: it crashes with "unsupported ecosystem ${ecosystem}"`,
      });
      await rm(join(pinned.cacheDir, "osv-scalibr", ecosystem), { recursive: true, force: true });
      run = await scan();
    }
    const { outcome, report, loadErrors } = interpret(run);

    const unchecked = new Map<string, UncheckedEcosystem>();
    for (const entry of missing) unchecked.set(entry.ecosystem, entry);
    for (const entry of withheld.values()) if (!unchecked.has(entry.ecosystem)) unchecked.set(entry.ecosystem, entry);
    for (const entry of loadErrors) if (!unchecked.has(entry.ecosystem)) unchecked.set(entry.ecosystem, entry);
    return {
      jobId: request.jobId,
      type: "match",
      tool: { name: "osv-scanner", version },
      databases: pinned.databases.filter((db) => !withheld.has(db.ecosystem)),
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

/**
 * Replaces each large database the SBOM needs, in this run's own folder, with one holding only the advisories that
 * name its packages. A database that can't be cut is left whole: slower, never less complete.
 */
async function cutDatabases(
  request: MatchJobRequest,
  ctx: JobContext,
  pinned: { cacheDir: string; databases: readonly { ecosystem: string; sha256: string }[] },
  subsets: SubsetIndexes,
  needed: readonly string[],
): Promise<void> {
  const names = packageNamesInSbom(request.sbom);
  for (const db of pinned.databases) {
    if (!needed.includes(db.ecosystem)) continue;
    const path = join(pinned.cacheDir, "osv-scalibr", db.ecosystem, "all.zip");
    try {
      if (!(await subsets.wants(path))) continue;
      const started = Date.now();
      const index = await subsets.get(db.sha256, path);
      const positions = entriesFor(index, names.get(db.ecosystem) ?? []);
      await writeSubset(path, index, positions, path);
      ctx.log(`${db.ecosystem}: ${positions.length} of ${index.entries.length} advisories name a package in the SBOM (${Date.now() - started} ms)`);
    } catch (error) {
      ctx.log(`${db.ecosystem}: using the whole database (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

const LOAD_ERROR = /could not load db for (.+?) ecosystem: (.+)$/gm;
const PANIC = /^panic: .+$/m;
const UNSUPPORTED_ECOSYSTEM = /^panic: unsupported ecosystem (.+?)\s*$/m;

/** The ecosystem OSV-Scanner crashed on for want of version rules (see the top of this file), or null. */
export function unsupportedEcosystem(run: Pick<ToolRun, "code" | "stderr">): string | null {
  if (run.code === 0 || run.code === 1) return null;
  return UNSUPPORTED_ECOSYSTEM.exec(run.stderr)?.[1] ?? null;
}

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
  // A Go panic ends with its stack, so the last lines say nothing: name the panic instead.
  const fail = () => new Error(`osv-scanner failed (exit code ${run.code}): ${PANIC.exec(run.stderr)?.[0] ?? (tail(run.stderr) || "no message")}`);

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
