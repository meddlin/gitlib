import fs from "node:fs";
import {
  imageSettingsFromEnv,
  copyScanResults,
  getSbomComponents,
  isLocalCopyKey,
  lastCompletedScheduledPass,
  lastRematchPass,
  localCopies,
  newestJob,
  readerOf,
  REMATCH_INTERVAL_MS,
  runScanPass,
  scanReposDirFromEnv,
  SCAN_INTERVAL_MS,
  SCAN_PASS_SOURCE,
  ScanScheduler,
  securityOverview,
  tipBehindWarning,
  uncheckedReason,
  watchedCopies,
  type AllIssuesOverview,
  type CommitScan,
  type CommitState,
  type CopyFindingIssues,
  type CopyIssues,
  type CopySecrets,
  type SecretOverview,
  type CoverageEntry,
  type CoverageStatus,
  type Lease,
  type LocalCopyKey,
  type PackageExposure,
  type RecordedRun,
  type ScanAttempt,
  type ScanContext,
  type ScanPassSummary,
  type ScanRunner,
  type SeverityLevel,
  type UncheckedEcosystemExposure,
  type VulnerablePackage,
} from "@gitlib/appsec";
import { isGitLibError, type GitLibApp } from "@gitlib/core";
import { buildCopyFindingIssues, buildCopyIssues, buildCopySecrets, buildIssueOverview, buildSecretOverview } from "./appsec-issues.server";
import { identityContext, syncBeforeScan } from "./appsec-watch.server";
import { getApp } from "./gitlib.server";
import { scanRunnerFromEnv } from "./scan-runner.server";

// ---- what runs in the background: the scan schedule, and a Scan now started from a page ----

interface ScanHolder {
  scheduler?: ScanScheduler;
  /** The app the scheduler works for (one per server; tests make several). */
  app?: GitLibApp;
  /** A pass started with Scan now, while it runs. One at a time per server. */
  manual?: { promise: Promise<ScanPassSummary | null>; copy: string | null; startedAt: string };
  /** Replaces the runner (tests, a scratch home in development). */
  runner?: () => ScanRunner;
}

// Kept on globalThis so dev-server module reloads reuse one scheduler instead of starting more timers.
const holder = ((globalThis as { __gitlibAppsecScan?: ScanHolder }).__gitlibAppsecScan ??= {});

export function setScanRunnerFactory(factory: (() => ScanRunner) | undefined): void {
  holder.runner = factory;
}

/** appsec.db, the forge client, the scan runner and the folder the runner reads repositories from. */
export function scanContext(app: GitLibApp): ScanContext {
  return { ...identityContext(app), runner: (holder.runner ?? scanRunnerFromEnv)(), reposDir: scanReposDirFromEnv(), images: imageSettingsFromEnv() };
}

/**
 * Starts the scan schedule while appsec is on and stops it while it is off; the Settings page calls this after the
 * switch changes, the production server at boot (`routes/api.dependabot.start.ts`), and the Security pages when they
 * load (in development, where nothing calls the boot route). With appsec off nothing runs and the runner gets nothing.
 */
export function syncAppsecBackground(app: GitLibApp = getApp()): void {
  if (!app.config.appsec.enabled || holder.app !== app) stopAppsecBackground();
  if (!app.config.appsec.enabled) return;
  holder.app = app;
  holder.scheduler ??= new ScanScheduler({
    enabled: () => app.config.appsec.enabled,
    hasDatabase: () => fs.existsSync(app.config.appsecDbPath),
    context: () => scanContext(app),
    sync: (ctx, copies) => syncBeforeScan(ctx.app, "schedule", copies),
  });
  holder.scheduler.start();
}

/** Stops the schedule, so that the next `syncAppsecBackground` starts afresh. */
export function stopAppsecBackground(): void {
  holder.scheduler?.stop();
  holder.scheduler = undefined;
  holder.app = undefined;
}

/** Whether the scan schedule is running in this server. */
export function appsecScheduleRunning(): boolean {
  return holder.scheduler?.started ?? false;
}

/** Resolves once a Scan now started from a page, if any, has finished. */
export async function settleScanNow(): Promise<void> {
  await holder.manual?.promise;
}

/**
 * Scan now: starts a pass over one watched copy (or every one) in the background and answers at once; the page
 * follows it through the copies' leases. Null when it started, else why not.
 */
export function startScanNow(copy: string | null, app: GitLibApp = getApp(), options: { rescanTags?: boolean } = {}): string | null {
  if (holder.manual) return "A scan started from this page is still running.";
  if (copy !== null && !isLocalCopyKey(copy)) return "Choose a watched repository.";
  const ctx = scanContext(app);
  const startedAt = new Date().toISOString();
  const promise = runScanPass(ctx, {
    trigger: "web",
    ...(copy ? { copies: [copy as LocalCopyKey] } : {}),
    ...(options.rescanTags ? { rescanTags: true } : {}),
    sync: (copies) => syncBeforeScan(app, "web", copies),
  })
    .catch((error: unknown) => {
      console.warn("Scan now failed:", error instanceof Error ? error.message : error);
      return null;
    })
    .finally(() => {
      if (holder.manual?.promise === promise) holder.manual = undefined;
    });
  holder.manual = { promise, copy, startedAt };
  return null;
}

// ---- what the pages show ----

export interface ScanAttemptView {
  /** What the scan was for: the SBOM, code or infrastructure. */
  scanner: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string | null;
  commit: string | null;
  refs: string[];
  reason: string | null;
  /** `job`: the scanner failed on the commit; `runner`: the runner could not be reached. */
  failure: string | null;
  trigger: string | null;
  sbom: string | null;
}

export interface ScheduleView {
  /** The scheduler is running in this server. */
  active: boolean;
  intervalHours: number;
  rematchHours: number;
  /** When the next scheduled pass is due; null when one is due now (or nothing is watched). */
  nextPassAt: string | null;
  lastPass: { startedAt: string; endedAt: string | null; outcome: string | null; trigger: string | null; stopped: string | null } | null;
  lastRematch: { startedAt: string; endedAt: string | null; outcome: string | null } | null;
  /** Why the last scheduled attempt failed, until one works. */
  lastError: string | null;
  running: "scan" | "rematch" | null;
  /** A Scan now from a page is running: over `copy`, or every repository when null. */
  scanNow: { copy: string | null; startedAt: string } | null;
}

export interface CommitScanView {
  commit: string;
  refs: { name: string; kind: "branch" | "tag" }[];
  state: CommitState;
  /** `projects`: the repository's own packages (lockfile roots, workspace members), which are not matched. */
  sbom: { sha256: string; generator: string; components: number; unmatchable: number; projects: number; recordedAt: string } | null;
  match: {
    matcher: string;
    outcome: string;
    complete: boolean;
    databasesSha256: string;
    databases: { ecosystem: string; sha256: string; downloadedAt: string }[];
    unchecked: { ecosystem: string; reason: string }[];
    recordedAt: string;
    findings: number;
  } | null;
  matchFailure: { at: string; error: string | null } | null;
  lastAttempt: ScanAttemptView | null;
  packages: VulnerablePackage[];
  /** Its newest code scan: how many findings, by what, and the files followed across renames. */
  code: FindingScanView | null;
  /** The newest code scan attempt on this copy, when it failed after `code` (or there is none). */
  codeFailure: { at: string; error: string | null } | null;
  /** Its newest infrastructure scan, the same way. */
  infrastructure: FindingScanView | null;
  infrastructureFailure: { at: string; error: string | null } | null;
  /** The base images its Dockerfiles name. */
  images: BaseImageView[];
  /** FROMs that could not be turned into an image (a build argument with no default). */
  unresolvedImages: { file: string; line: number; reason: string }[];
}

export interface FindingScanView {
  findings: number | null;
  tools: string;
  rules: string;
  recordedAt: string;
  errors: number;
  renames: number | null;
}

export interface BaseImageView {
  file: string;
  line: number;
  /** As the Dockerfile names it: "docker.io/library/node:24-slim". */
  name: string;
  final: boolean;
  /** ok: resolved, with its digest; too-large: over the size limit, not pulled; failed: why; null: not asked yet. */
  state: "ok" | "too-large" | "failed" | null;
  digest: string | null;
  platform: string | null;
  sizeBytes: number | null;
  resolvedAt: string | null;
  error: string | null;
  sbom: { sha256: string; recordedAt: string } | null;
}

export interface RepoSecurityView {
  /** False when the repository is not on the watched list (then nothing else is filled in). */
  watched: boolean;
  copy: string | null;
  path: string;
  canScan: boolean;
  problem: string | null;
  /** Says the scanned default-branch tip is behind other branches of the clone; null when it isn't. */
  tipWarning: string | null;
  scanning: { by: string; since: string } | null;
  commits: CommitScanView[];
  attempts: ScanAttemptView[];
  schedule: ScheduleView;
  /** Its dependency issues (open, suppressed, tags only, gone) and their history; null when it is not watched. */
  issues: CopyIssues | null;
  /** Its code issues, the same way. */
  codeIssues: CopyFindingIssues | null;
  /** Its infrastructure issues, the same way. */
  infrastructureIssues: CopyFindingIssues | null;
  /**
   * The secrets committed in its history (hashes and places, never values), its secret scans and the key's state; null
   * when it is not watched.
   */
  secrets: CopySecrets | null;
}

export interface CoverageRowView {
  copy: string;
  path: string;
  found: boolean;
  status: CoverageStatus;
  reason: string | null;
  scanning: { by: string; since: string } | null;
  tip: { name: string; commit: string; state: CommitState; vulnerable: number; worst: SeverityLevel | null; unchecked: string[] } | null;
  tags: { total: number; scanned: number; failed: number; vulnerable: number };
  lastAttempt: ScanAttemptView | null;
  lastFailure: ScanAttemptView | null;
}

export interface SecurityOverviewView {
  coverage: CoverageRowView[];
  packages: PackageExposure[];
  bySeverity: Record<SeverityLevel, number>;
  unchecked: UncheckedEcosystemExposure[];
  schedule: ScheduleView;
  /** Open issues across the watched repositories, by kind and severity. */
  issues: AllIssuesOverview;
  /** Committed secrets across the watched repositories, one per secret, and the secret-hashing key's state. */
  secrets: SecretOverview;
}

const attemptView = (attempt: ScanAttempt): ScanAttemptView => ({
  scanner: attempt.scanner,
  startedAt: attempt.startedAt,
  endedAt: attempt.endedAt,
  outcome: attempt.outcome,
  commit: attempt.commit,
  refs: attempt.refs.map((ref) => ref.replace(/^refs\/(?:tags|heads|remotes\/[^/]+)\//, "")),
  reason: attempt.reason,
  failure: attempt.failure,
  trigger: attempt.trigger,
  sbom: attempt.sbom,
});

/** Who holds a lease, in words: the actor part of its holder (`job:scan`, `user:cli`). */
const leaseView = (lease: Lease | null) => (lease ? { by: lease.holder.split(":").slice(0, 2).join(":"), since: lease.takenAt } : null);

function commitView(commit: CommitScan): CommitScanView {
  return {
    commit: commit.commit,
    refs: commit.refs.map((ref) => ({ name: ref.name, kind: ref.kind })),
    state: commit.state,
    sbom: commit.sbom
      ? {
          sha256: commit.sbom.sha256,
          generator: `${commit.observation?.generator.name ?? commit.sbom.generator.name} ${commit.observation?.generator.version ?? commit.sbom.generator.version}`,
          components: commit.sbom.componentCount,
          unmatchable: commit.sbom.unmatchableCount,
          projects: commit.sbom.projectCount,
          recordedAt: commit.observation?.recordedAt ?? commit.sbom.recordedAt,
        }
      : null,
    match: commit.match
      ? {
          matcher: `${commit.match.matcher.name} ${commit.match.matcher.version}`,
          outcome: commit.match.outcome,
          complete: commit.match.complete,
          databasesSha256: commit.match.databasesSha256,
          databases: commit.match.databases.map((db) => ({ ecosystem: db.ecosystem, sha256: db.sha256, downloadedAt: db.downloadedAt })),
          unchecked: commit.match.unchecked.map((item) => ({ ecosystem: item.ecosystem, reason: uncheckedReason(item.ecosystem, item.reason) })),
          recordedAt: commit.match.recordedAt,
          findings: commit.packages.reduce((sum, pkg) => sum + pkg.vulnerabilities.length, 0),
        }
      : null,
    matchFailure: commit.matchFailure ? { at: commit.matchFailure.endedAt ?? commit.matchFailure.startedAt, error: commit.matchFailure.error } : null,
    lastAttempt: commit.lastAttempt ? attemptView(commit.lastAttempt) : null,
    packages: commit.packages,
    code: findingScanView(commit.code),
    codeFailure: findingFailure(commit.code),
    infrastructure: findingScanView(commit.infrastructure),
    infrastructureFailure: findingFailure(commit.infrastructure),
    images: commit.images.map((image) => ({
      file: image.file,
      line: image.line,
      name: `${image.image}${image.digest ? `@${image.digest}` : `:${image.tag}`}`,
      final: image.final,
      state: image.failure ? "failed" : (image.resolution?.outcome ?? null),
      digest: image.resolution?.digest ?? null,
      platform: image.resolvedFor,
      sizeBytes: image.resolution?.sizeBytes ?? null,
      resolvedAt: (image.failure ?? image.resolution)?.recordedAt ?? null,
      error: image.failure?.error ?? null,
      sbom: image.sbom ? { sha256: image.sbom.sbom, recordedAt: image.sbom.recordedAt } : null,
    })),
    unresolvedImages: commit.unresolvedImages,
  };
}

function findingScanView(scan: CommitScan["code"]): FindingScanView | null {
  if (!scan.observation) return null;
  return {
    findings: scan.findings,
    tools: scan.observation.tools.map((tool) => `${tool.name} ${tool.version}`).join(", "),
    rules: scan.observation.rules.map((rules) => `${rules.name} ${rules.version}`).join(", "),
    recordedAt: scan.observation.recordedAt,
    errors: Object.values(scan.observation.errors).reduce((sum, count) => sum + count, 0),
    renames: scan.observation.renames?.length ?? null,
  };
}

/** The newest attempt, when it failed after the newest scan that worked (or there is none). */
function findingFailure(scan: CommitScan["code"]): { at: string; error: string | null } | null {
  const attempt = scan.lastAttempt;
  if (attempt?.outcome !== "failed") return null;
  if (scan.observation && (attempt.endedAt ?? "") <= scan.observation.recordedAt) return null;
  return { at: attempt.endedAt ?? attempt.startedAt, error: attempt.reason };
}

function runView(run: RecordedRun | null) {
  return run ? { startedAt: run.startedAt, endedAt: run.endedAt, outcome: run.outcome } : null;
}

function scheduleView(ctx: ScanContext): ScheduleView {
  const last = lastCompletedScheduledPass(ctx.db);
  const scheduler = holder.scheduler;
  const pass = newestJob(ctx.db, SCAN_PASS_SOURCE, null);
  return {
    active: scheduler?.started ?? false,
    intervalHours: SCAN_INTERVAL_MS / 3_600_000,
    rematchHours: REMATCH_INTERVAL_MS / 3_600_000,
    nextPassAt: last ? new Date(Date.parse(last.startedAt) + SCAN_INTERVAL_MS).toISOString() : null,
    lastPass: pass
      ? {
          ...runView(pass)!,
          trigger: typeof pass.detail?.["trigger"] === "string" ? (pass.detail["trigger"] as string) : null,
          stopped: typeof pass.outcomeDetail?.["stopped"] === "string" ? (pass.outcomeDetail["stopped"] as string) : null,
        }
      : null,
    lastRematch: runView(lastRematchPass(ctx.db)),
    lastError: scheduler?.state.lastError ?? null,
    running: scheduler?.state.running ?? null,
    scanNow: holder.manual ? { copy: holder.manual.copy, startedAt: holder.manual.startedAt } : null,
  };
}

function coverageRow(entry: CoverageEntry): CoverageRowView {
  const tip = entry.tip;
  const tipName = tip?.refs.find((ref) => ref.kind === "branch")?.name ?? tip?.refs[0]?.name ?? "";
  return {
    copy: entry.repo.copy,
    path: entry.repo.path,
    found: entry.repo.found,
    status: entry.status,
    reason: entry.reason,
    scanning: leaseView(entry.scanning),
    tip: tip
      ? {
          name: tipName,
          commit: tip.commit,
          state: tip.state,
          vulnerable: tip.packages.length,
          worst: tip.packages[0]?.severity.level ?? null,
          unchecked: tip.match?.unchecked.map((item) => item.ecosystem) ?? [],
        }
      : null,
    tags: entry.tags,
    lastAttempt: entry.lastAttempt ? attemptView(entry.lastAttempt) : null,
    lastFailure: entry.lastFailure ? attemptView(entry.lastFailure) : null,
  };
}

/** The Security page: coverage of every watched repository, and what is vulnerable at their default-branch tips. */
export function buildSecurityOverview(app: GitLibApp = getApp()): SecurityOverviewView {
  const ctx = scanContext(app);
  const overview = securityOverview(ctx);
  return {
    coverage: overview.coverage.map(coverageRow),
    packages: overview.packages,
    bySeverity: overview.bySeverity,
    unchecked: overview.unchecked,
    schedule: scheduleView(ctx),
    issues: buildIssueOverview(ctx, app),
    secrets: buildSecretOverview(ctx),
  };
}

/** A repository's Security tab: its default-branch tip and each tag, with their SBOMs and vulnerable packages. */
export function buildRepoSecurity(relativePath: string, app: GitLibApp = getApp()): RepoSecurityView {
  const ctx = scanContext(app);
  const schedule = scheduleView(ctx);
  // The watched copy whose clone is at this path, if any.
  const read = readerOf(ctx.db);
  const known = localCopies(read);
  const copy = [...watchedCopies(read).keys()].find((key) => known.get(key)?.path === relativePath);
  const results = copy ? copyScanResults(ctx, copy) : null;
  if (!results) {
    return {
      watched: false,
      copy: null,
      path: relativePath,
      canScan: false,
      problem: null,
      tipWarning: null,
      scanning: null,
      commits: [],
      attempts: [],
      schedule,
      issues: null,
      codeIssues: null,
      infrastructureIssues: null,
      secrets: null,
    };
  }
  return {
    watched: true,
    copy: results.repo.copy,
    path: results.repo.path,
    canScan: results.repo.canScan,
    problem: results.repo.problem,
    tipWarning: tipBehindWarning(results.repo),
    scanning: leaseView(results.scanning),
    commits: results.commits.map(commitView),
    attempts: results.attempts.map(attemptView),
    schedule,
    issues: buildCopyIssues(ctx, results.repo.copy, app),
    codeIssues: buildCopyFindingIssues(ctx, results.repo.copy, "code", app),
    infrastructureIssues: buildCopyFindingIssues(ctx, results.repo.copy, "infrastructure", app),
    secrets: buildCopySecrets(ctx, results.repo.copy),
  };
}

export interface SbomPackagesView {
  sha256: string;
  packages: { name: string; version: string | null; purl: string; ecosystem: string | null; licenses: string[]; locations: string[] }[];
  /** Components with no purl: the matcher cannot look them up, so they are never "clean". */
  unmatchable: { name: string; version: string | null; type: string; locations: string[]; rawPurl: string | null }[];
  /** The repository's own packages (lockfile roots, workspace members, local directories): kept, not matched. */
  projects: { name: string; version: string | null; purl: string | null; locations: string[] }[];
}

/** An SBOM's components, loaded when a page opens them (an SBOM can list thousands). */
export function buildSbomPackages(sha256: string, app: GitLibApp = getApp()): SbomPackagesView {
  const components = getSbomComponents(scanContext(app).db, sha256);
  return {
    sha256,
    packages: components.flatMap((component) =>
      component.purl === null || component.project
        ? []
        : [{ name: component.name, version: component.version, purl: component.purl, ecosystem: component.ecosystem, licenses: component.licenses, locations: component.locations }],
    ),
    unmatchable: components.flatMap((component) =>
      component.purl === null && !component.project
        ? [{ name: component.name, version: component.version, type: component.type, locations: component.locations, rawPurl: component.rawPurl }]
        : [],
    ),
    projects: components.flatMap((component) =>
      component.project ? [{ name: component.name, version: component.version, purl: component.purl, locations: component.locations }] : [],
    ),
  };
}

/** Runs `work`, turning a GitLibError into a message for the page. */
export function attemptScan<T>(work: () => T): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: work() };
  } catch (error) {
    if (isGitLibError(error)) return { ok: false, error: error.message };
    throw error;
  }
}
