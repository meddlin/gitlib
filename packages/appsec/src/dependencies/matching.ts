// Match runs: OSV-Scanner over stored SBOMs, through the scan runner (docs/appsec-time-model.md, "Matching").
//
// Each run matches one stored SBOM and is one recording: a `match` start row, then an outcome row whose source names
// the matcher and its database version, written with the run's facts. The database version is the set of OSV
// snapshots the runner pinned for the job (each one's SHA-256 and download time), because OSV-Scanner's own output
// does not say which database it used. Ecosystems the runner had no database for are recorded with the run, so an
// empty result never reads as clean when a database was missing. "As of" T, an SBOM's matches are those of its
// newest run recorded by T. The repository's own packages (`SbomComponent.project`) are not sent to the matcher:
// an advisory names a public package, not the repository's code that happens to share its name.
//
// There is no scheduler here: `rematchStoredSboms` is what the daily job and "Scan now" (E5b) call.

import { createHash, randomBytes } from "node:crypto";
import { GitLibError } from "@gitlib/core";
import type { Actor, AppsecDatabase, RecordingOutcome } from "../db/database.js";
import { asOfSql, type AsOfQuery } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import { ScanJobFailedError, type ScanRunner } from "../scan-runner/client.js";
import { isRecord, type MatchOutcome, type MatchResult, type OsvDatabase, type ToolInfo, type UncheckedEcosystem } from "../scan-runner/contract.js";
import { runScanJob } from "../scan-runner/run.js";
import { writeAdvisoryVersions, type AdvisoryWriteSummary } from "./advisories.js";
import { osvPackageKey, purlOsvKey } from "./purl.js";
import { SBOM_MATCHES } from "./schema.js";
import { documentForMatching, getSbomComponents, getSbomDocument, listSboms } from "./sbom.js";

/** A match run that cannot go ahead or whose result cannot be read. The run is recorded as failed when it started. */
export class AppsecMatchError extends GitLibError {}

/** One package-advisory pair from OSV-Scanner's report. */
export interface ReportFinding {
  advisoryId: string;
  /** The advisory version's `modified`, stored form, or null when unreadable. */
  advisoryModified: string | null;
  /** As OSV-Scanner named the package: OSV's ecosystem (e.g. `npm`, `Debian:12`), name and version. */
  ecosystem: string;
  packageName: string;
  packageVersion: string;
}

export interface MatchReport {
  findings: ReportFinding[];
  /** Every advisory record the report carried, as given, for `writeAdvisoryVersions`. */
  records: unknown[];
  /** Packages with advisories but no readable name or ecosystem, and advisories without an id. */
  unreadable: number;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function modifiedOf(record: Record<string, unknown>): string | null {
  const value = text(record.modified);
  if (value === null) return null;
  try {
    return isoTime(value);
  } catch {
    return null;
  }
}

/**
 * Reads OSV-Scanner's `--format json` report: `results[].packages[]`, each with `package` (name, version, ecosystem)
 * and `vulnerabilities` (full OSV records). Null when it has no `results` list at all.
 */
export function readMatchReport(report: Record<string, unknown>): MatchReport | null {
  if (!Array.isArray(report.results)) return null;
  const out: MatchReport = { findings: [], records: [], unreadable: 0 };
  for (const result of report.results) {
    if (!isRecord(result) || !Array.isArray(result.packages)) continue;
    for (const entry of result.packages) {
      if (!isRecord(entry) || !Array.isArray(entry.vulnerabilities) || entry.vulnerabilities.length === 0) continue;
      const info = isRecord(entry.package) ? entry.package : {};
      const ecosystem = text(info.ecosystem);
      const packageName = text(info.name);
      if (ecosystem === null || packageName === null) {
        out.unreadable++;
        continue;
      }
      const packageVersion = typeof info.version === "string" ? info.version : "";
      for (const record of entry.vulnerabilities) {
        const advisoryId = isRecord(record) ? text(record.id) : null;
        if (!isRecord(record) || advisoryId === null) {
          out.unreadable++;
          continue;
        }
        out.records.push(record);
        out.findings.push({ advisoryId, advisoryModified: modifiedOf(record), ecosystem, packageName, packageVersion });
      }
    }
  }
  return out;
}

/** SHA-256 over the run's snapshots (ecosystem, snapshot SHA-256, download time), sorted by ecosystem. */
export function databasesDigest(databases: readonly OsvDatabase[]): string {
  const lines = databases.map((db) => `${db.ecosystem}\t${db.sha256}\t${db.downloadedAt}\n`).sort();
  return createHash("sha256").update(lines.join("")).digest("hex");
}

/** A recording's source for a match run: the matcher and its database version. */
export function matchSource(tool: ToolInfo, databases: readonly OsvDatabase[]): string {
  return `${tool.name} ${tool.version}; OSV databases sha256:${databasesDigest(databases)}`;
}

/** A job id the runner accepts ([A-Za-z0-9_-], at most 128), unique per run. */
export function matchJobId(sbomSha256: string): string {
  return `match-${sbomSha256.slice(0, 16)}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

export interface MatchSbomOptions {
  /** Who started the run. Default `job:match`; "Scan now" passes the user. */
  actor?: Actor;
  signal?: AbortSignal;
  onLog?: (text: string) => void;
  /** Default: a new unique id. */
  jobId?: string;
  timeoutSeconds?: number;
}

/** What one match run recorded. */
export interface MatchRunSummary {
  sbom: string;
  /** The job's start row. */
  runId: number;
  /** `ok`, or `partial` when an ecosystem was unchecked. A failed run throws instead (and is recorded). */
  outcome: RecordingOutcome;
  matchId: number;
  matchOutcome: MatchOutcome;
  results: number;
  unchecked: UncheckedEcosystem[];
  advisories: AdvisoryWriteSummary;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Matches the stored SBOM `sbomSha256` against the runner's OSV snapshots and records the run. Throws (after
 * recording the run as failed) when the job fails, the runner cannot be reached or its report cannot be read.
 */
export async function matchSbom(db: AppsecDatabase, runner: ScanRunner, sbomSha256: string, options: MatchSbomOptions = {}): Promise<MatchRunSummary> {
  const stored = getSbomDocument(db, sbomSha256);
  if (stored === null) throw new AppsecMatchError(`No SBOM is stored under ${sbomSha256}.`);
  const { document, projectCount } = documentForMatching(stored);
  const jobId = options.jobId ?? matchJobId(sbomSha256);
  const projects = projectCount > 0 ? { projectsLeftOut: projectCount } : {};
  const start = db.start({ kind: "match", actor: options.actor ?? "job:match", source: "osv-scanner", detail: { sbom: sbomSha256, jobId, ...projects } });
  const fail = (error: unknown): never => {
    try {
      db.finish(start, "failed", { detail: { sbom: sbomSha256, jobId, error: errorText(error) } });
    } catch {
      // Recording the failure failed too (appsec switched off, say): the run stays unfinished, which is also true.
    }
    throw error;
  };

  let result: MatchResult;
  try {
    result = await runScanJob(
      runner,
      { jobId, type: "match", sbom: document, ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }) },
      { ...(options.signal ? { signal: options.signal } : {}), ...(options.onLog ? { onLog: options.onLog } : {}) },
    );
  } catch (error) {
    return fail(error);
  }

  const report = readMatchReport(result.report);
  if (report === null) return fail(new AppsecMatchError(`The scan runner's report for job ${jobId} has no results list.`));

  // Which SBOM component each reported package is, by OSV's ecosystem, name and version. The repository's own
  // packages were not sent, so a finding is never one of them.
  const purlsByKey = new Map<string, Set<string>>();
  for (const component of getSbomComponents(db, sbomSha256)) {
    const key = component.purl === null || component.project ? null : purlOsvKey(component.purl);
    if (key === null) continue;
    const purls = purlsByKey.get(key) ?? new Set<string>();
    purls.add(component.purl!);
    purlsByKey.set(key, purls);
  }
  const purlOf = (finding: ReportFinding): string | null => {
    const purls = purlsByKey.get(osvPackageKey(finding.ecosystem, finding.packageName, finding.packageVersion));
    return purls?.size === 1 ? [...purls][0]! : null;
  };

  const outcome: RecordingOutcome = result.unchecked.length > 0 ? "partial" : "ok";
  try {
    const written = db.finish(start, outcome, {
      source: matchSource(result.tool, result.databases),
      detail: {
        sbom: sbomSha256,
        jobId,
        ...projects,
        matchOutcome: result.outcome,
        databases: result.databases.map((database) => ({ ecosystem: database.ecosystem, sha256: database.sha256, downloadedAt: database.downloadedAt })),
        unchecked: result.unchecked,
        findings: report.findings.length,
        ...(report.unreadable > 0 ? { unreadable: report.unreadable } : {}),
      },
      write: (facts) => {
        const advisories = writeAdvisoryVersions(facts, report.records);
        const matchId = facts.insert(SBOM_MATCHES.table, {
          sbom_sha256: sbomSha256,
          matcher: result.tool.name,
          matcher_version: result.tool.version,
          databases_sha256: databasesDigest(result.databases),
          databases: JSON.stringify(result.databases),
          outcome: result.outcome,
          unchecked: JSON.stringify(result.unchecked),
          job_id: jobId,
          started_at: result.startedAt,
          finished_at: result.finishedAt,
        });
        const seen = new Set<string>();
        for (const finding of report.findings) {
          const key = [finding.advisoryId, finding.ecosystem, finding.packageName, finding.packageVersion].join("\u0000");
          if (seen.has(key)) continue;
          seen.add(key);
          facts.insert("match_results", {
            match_id: matchId,
            sbom_sha256: sbomSha256,
            advisory_id: finding.advisoryId,
            advisory_modified: finding.advisoryModified,
            ecosystem: finding.ecosystem,
            package_name: finding.packageName,
            package_version: finding.packageVersion,
            purl: purlOf(finding),
          });
        }
        return { matchId, results: seen.size, advisories };
      },
    });
    return {
      sbom: sbomSha256,
      runId: start.id,
      outcome,
      matchId: written.result.matchId,
      matchOutcome: result.outcome,
      results: written.result.results,
      unchecked: result.unchecked,
      advisories: written.result.advisories,
    };
  } catch (error) {
    return fail(error);
  }
}

export interface RematchOptions extends Omit<MatchSbomOptions, "jobId"> {
  /** Only these stored SBOMs. Default: every SBOM stored. */
  sboms?: readonly string[];
}

export interface RematchSummary {
  runs: MatchRunSummary[];
  /** Runs that were recorded as failed. */
  failed: { sbom: string; error: string }[];
  /** SBOMs not tried because the runner stopped answering (or refused work) before their turn. */
  notAttempted: string[];
}

/**
 * Re-matches stored SBOMs one after another, each as its own recorded run, so new advisories show up on old SBOMs
 * without rescanning. A job that fails is recorded and the next SBOM goes ahead; when the runner itself cannot be
 * reached or refuses the job, the rest are left for the next time. Aborting `signal` stops after cancelling the
 * current job, and rethrows.
 */
export async function rematchStoredSboms(db: AppsecDatabase, runner: ScanRunner, options: RematchOptions = {}): Promise<RematchSummary> {
  const { sboms, ...matchOptions } = options;
  const queue = sboms ? [...sboms] : listSboms(db).map((sbom) => sbom.sha256);
  const summary: RematchSummary = { runs: [], failed: [], notAttempted: [] };
  for (let index = 0; index < queue.length; index++) {
    const sbom = queue[index]!;
    try {
      summary.runs.push(await matchSbom(db, runner, sbom, matchOptions));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      summary.failed.push({ sbom, error: errorText(error) });
      if (!(error instanceof ScanJobFailedError || error instanceof AppsecMatchError)) {
        summary.notAttempted = queue.slice(index + 1);
        break;
      }
    }
  }
  return summary;
}

/** A package of an SBOM that a match run found affected by an advisory. */
export interface MatchFinding {
  advisoryId: string;
  advisoryModified: string | null;
  ecosystem: string;
  packageName: string;
  packageVersion: string;
  /** The SBOM component, by normalised purl; null when no single component could be told apart. */
  purl: string | null;
}

/** One match run of one SBOM, with what it found. */
export interface SbomMatch {
  matchId: number;
  sbom: string;
  matcher: ToolInfo;
  /** The database version: `databasesDigest(databases)`. */
  databasesSha256: string;
  databases: OsvDatabase[];
  outcome: MatchOutcome;
  /** Ecosystems that had no database: their packages were not checked. */
  unchecked: UncheckedEcosystem[];
  /** True when every ecosystem was checked. Only a complete run with outcome `clean` means "no known advisories". */
  complete: boolean;
  jobId: string;
  /** The runner's clock. */
  startedAt: string;
  finishedAt: string;
  /** When gitlib recorded the run. */
  recordedAt: string;
  recordingId: number;
  findings: MatchFinding[];
}

export interface MatchesQuery extends Pick<AsOfQuery, "asOf"> {
  /** Only this SBOM. Default: every SBOM that has been matched. */
  sbom?: string;
}

interface MatchRow {
  id: number;
  sbom_sha256: string;
  matcher: string;
  matcher_version: string;
  databases_sha256: string;
  databases: string;
  outcome: string;
  unchecked: string;
  job_id: string;
  started_at: string;
  finished_at: string;
  recorded_at: string;
  recording_id: number;
}

interface ResultRow {
  match_id: number;
  advisory_id: string;
  advisory_modified: string | null;
  ecosystem: string;
  package_name: string;
  package_version: string;
  purl: string | null;
}

/** Each SBOM's newest match run recorded by `query.asOf` (default: now), with its findings. */
export function matchesAsOf(db: AppsecDatabase, query: MatchesQuery = {}): SbomMatch[] {
  const { sql, params } = asOfSql(SBOM_MATCHES, {
    asOf: query.asOf,
    ...(query.sbom === undefined ? {} : { keys: { sbom_sha256: query.sbom } }),
  });
  return db.read((conn) => {
    const matches = conn.prepare(sql).all(...params) as unknown as MatchRow[];
    const findings = new Map<number, MatchFinding[]>();
    if (matches.length > 0) {
      const rows = conn
        .prepare("SELECT * FROM match_results WHERE match_id IN (SELECT value FROM json_each(?)) ORDER BY match_id, advisory_id, package_name, package_version, id")
        .all(JSON.stringify(matches.map((match) => Number(match.id)))) as unknown as ResultRow[];
      for (const row of rows) {
        const list = findings.get(Number(row.match_id)) ?? [];
        list.push({
          advisoryId: row.advisory_id,
          advisoryModified: row.advisory_modified,
          ecosystem: row.ecosystem,
          packageName: row.package_name,
          packageVersion: row.package_version,
          purl: row.purl,
        });
        findings.set(Number(row.match_id), list);
      }
    }
    return matches.map((row) => {
      const unchecked = JSON.parse(row.unchecked) as UncheckedEcosystem[];
      return {
        matchId: Number(row.id),
        sbom: row.sbom_sha256,
        matcher: { name: row.matcher, version: row.matcher_version },
        databasesSha256: row.databases_sha256,
        databases: JSON.parse(row.databases) as OsvDatabase[],
        outcome: row.outcome as MatchOutcome,
        unchecked,
        complete: unchecked.length === 0,
        jobId: row.job_id,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        recordedAt: row.recorded_at,
        recordingId: Number(row.recording_id),
        findings: findings.get(Number(row.id)) ?? [],
      };
    });
  });
}

/** The SBOM's newest match run recorded by `query.asOf`, or null if it had not been matched by then. */
export function latestMatch(db: AppsecDatabase, sbomSha256: string, query: Pick<AsOfQuery, "asOf"> = {}): SbomMatch | null {
  return matchesAsOf(db, { ...query, sbom: sbomSha256 })[0] ?? null;
}
