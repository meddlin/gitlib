// The scan pipeline (E5 step 1): scans the default-branch tip and every tag of watched copies, once per commit, through
// the scan runner, and matches each new SBOM.
//
// A pass is one `job` recording (start row, then an outcome row saying what happened to each copy). Within it:
//
// - the identities are synced first (lineage, refs, moved clones), so the pass scans the refs as they are now;
// - a copy that can't be scanned (no lineage, not found, outside the folder the runner reads) gets a one-shot `scan`
//   recording with outcome `skipped` and the reason, so coverage shows it; it is not recorded again while the reason
//   stays the same;
// - a copy that can is claimed with a lease (shared with the CLI), so two scans of one copy never overlap;
// - each commit a ref points at that has no SBOM yet (from any copy: a commit's tree is the same in every clone) is one
//   `scan` job recording: the start row when the runner's job is handed over, then `ok` with the SBOM (stored once per
//   content) and an `sbom_observations` row written in the same transaction, or `failed` with why;
// - each new SBOM is matched at once (`matchSbom`, its own `match` recordings);
// - each commit with no code scan yet is scanned for code (E9): a `scan` job recording with `scanner: "code"` around the
//   runner's code job, ended with the set of findings and a `finding_observations` row, or as failed. The runner is
//   told the copy's previous code scan, so files renamed since then are followed. A runner built before code scanning
//   refuses the job; the pass then leaves code alone for the rest of it;
// - each commit with no infrastructure scan yet is scanned the same way (E10, `scanner: "infrastructure"`), which also
//   records the base images its Dockerfiles name;
// - then the copy's history that was never scanned for secrets is (`scanCopySecrets`, its own `secret_scan`
//   recordings): the whole history the first time, then the commits since the ones scanned before;
// - at the end, the base images the watched tips and tags name are resolved and SBOMed within limits
//   (../images/scan.ts), and the new SBOMs matched.
//
// SBOM scans always read a clean copy of the commit (`git archive` in the runner), never the working folder; secret
// scans read the history from the clone's objects, never its working folder or config.

import { randomBytes } from "node:crypto";
import { GitLibError, type RepoRecord } from "@gitlib/core";
import { AppsecDisabledError, type Actor, type Lease, type RecordingOutcome } from "../db/database.js";
import { normaliseSbom, writeSbom } from "../dependencies/sbom.js";
import { AppsecMatchError, latestMatch, matchSbom } from "../dependencies/matching.js";
import { clientActor, listWatched, type WatchedRepo } from "../identities/watch.js";
import { copyLineages, readerOf, refsOf, type FactReader } from "../identities/read.js";
import { syncIdentities, type IdentityContext } from "../identities/sync.js";
import type { LocalCopyKey } from "../identities/keys.js";
import { ScanJobFailedError, ScanRunnerRejectedError, type ScanRunner } from "../scan-runner/client.js";
import type { CodeResult, InfrastructureResult, SbomResult } from "../scan-runner/contract.js";
import {
  codeFindings,
  findingsOfCommits,
  infrastructureFindings,
  newestFindingObservation,
  normaliseFindings,
  writeFindingScan,
  type StoredFinding,
} from "../findings/store.js";
import type { FindingKind } from "../findings/schema.js";
import { scanBaseImages, type ImageScanSummary } from "../images/scan.js";
import { DEFAULT_IMAGE_PLATFORM, DEFAULT_MAX_IMAGE_MB, writeDockerfileImages, type ImageSettings } from "../images/store.js";
import { runnerRepoPath, runScanJob, WEB_REPOS_DIR } from "../scan-runner/run.js";
import { syncIssues, type IssueSyncSummary } from "../issues/sorting.js";
import { scanCopySecrets, SecretScanRunnerError, secretScanNeeded, type SecretScanOutcome } from "../secrets/scan.js";
import { currentScanners, findingsOutdated, sbomOutdated, type CurrentScanners } from "./outdated.js";
import { latestMatchAttempts, sbomsOfCommits, scanAttemptsOf, type ScanFailure, type ScanKind, type ScanTrigger } from "./attempts.js";
import { SBOM_OBSERVATIONS } from "./schema.js";

/** What scanning needs: identity work's context plus the scan runner and the folder it reads repositories from. */
export interface ScanContext extends IdentityContext {
  runner: ScanRunner;
  /** The folder the runner mounts at /repos, as this process sees it. Default: `WEB_REPOS_DIR` (/home/node/git). */
  reposDir?: string;
  /** Base images: the platform and size limit (`imageSettingsFromEnv`). Default: linux/amd64, 1 GiB. */
  images?: ImageSettings;
}

const DEFAULT_IMAGE_SETTINGS: ImageSettings = { platform: DEFAULT_IMAGE_PLATFORM, maxBytes: DEFAULT_MAX_IMAGE_MB * 1024 * 1024 };

/** Scheduled passes are gitlib's own work; Scan now is the person who pressed it. */
export const SCAN_JOB_ACTOR: Actor = "job:scan";
export const MATCH_JOB_ACTOR: Actor = "job:match";
export const SCAN_PASS_SOURCE = "gitlib scan (default-branch tips and tags)";

/** A copy's lease lapses this long after its holder last renewed it; a running pass renews it every third of that. */
export const SCAN_LEASE_TTL_MS = 15 * 60_000;
/** At most this many commits of one copy per pass, tip first and then the newest tags; the rest wait for the next. */
export const MAX_COMMITS_PER_PASS = 20;
/** A scheduled pass leaves a commit the scanner failed on alone for this long; Scan now tries again at once. */
export const FAILED_COMMIT_RETRY_MS = 24 * 60 * 60_000;

/** The actor of a pass started by `trigger`. */
export const scanActorFor = (trigger: ScanTrigger): Actor => (trigger === "schedule" ? SCAN_JOB_ACTOR : clientActor(trigger));
const matchActorFor = (trigger: ScanTrigger): Actor => (trigger === "schedule" ? MATCH_JOB_ACTOR : clientActor(trigger));

export interface ScanPassOptions {
  trigger: ScanTrigger;
  /** Only these watched copies. Default: every watched copy. */
  copies?: readonly LocalCopyKey[];
  /**
   * The identity sync to run first. Default: `syncIdentities` for the same copies. The web app passes its own, which
   * waits for a Sync now already running instead of running beside it. Null skips the sync.
   */
  sync?: ((copies: readonly LocalCopyKey[] | undefined) => Promise<unknown>) | null;
  signal?: AbortSignal;
  /** Each thing the pass does, as it happens (the CLI prints them). */
  onEvent?: (event: ScanEvent) => void;
  maxCommitsPerCopy?: number;
  leaseTtlMs?: number;
  /**
   * Also rescan tags whose newest scan was made with older scanners or rules than the runner has now. The
   * default-branch tip is always rescanned then; tags only when asked (owner's decision, 2026-12-18).
   */
  rescanTags?: boolean;
}

export type ScanEvent =
  | { type: "copy"; copy: string; path: string; commits: number; remaining: number }
  | { type: "commit"; copy: string; path: string; commit: string; refs: string[]; outcome: "ok" | "failed"; sbom: string | null; error: string | null }
  | { type: "image"; image: string; reference: string; platform: string; digest: string | null; outcome: "sbom" | "known" | "too-large" | "failed"; error: string | null }
  | {
      type: "findings";
      kind: Exclude<ScanKind, "sbom">;
      copy: string;
      path: string;
      commit: string;
      refs: string[];
      outcome: "ok" | "failed";
      findings: number | null;
      error: string | null;
    }
  | { type: "match"; sbom: string; outcome: RecordingOutcome; results: number | null; error: string | null }
  | { type: "skipped"; copy: string; path: string; reason: string }
  | { type: "busy"; copy: string; path: string; heldBy: Lease }
  | { type: "up-to-date"; copy: string; path: string }
  /** A commit already scanned is scanned again: the runner's scanners or rules are newer than the ones it was scanned with. */
  | { type: "rescan"; copy: string; path: string; commit: string; refs: string[]; reasons: string[] }
  | { type: "secrets"; copy: string; path: string; outcome: SecretScanOutcome };

export type CopyScanStatus =
  /** Scanned at least one commit, matched a stored SBOM, or scanned history for secrets. */
  | "scanned"
  /** Every ref's commit already had an SBOM, and its history was scanned for secrets. */
  | "up-to-date"
  /** It can't be scanned; `reason` says why. */
  | "skipped"
  /** Someone else (the CLI, another pass) holds its lease. */
  | "busy"
  /** Nothing it tried worked. */
  | "failed"
  /** The pass stopped before its turn. */
  | "not-attempted";

export interface CopyScanSummary {
  copy: string;
  path: string;
  status: CopyScanStatus;
  reason: string | null;
  scanned: { commit: string; refs: string[]; sbom: string }[];
  failed: { commit: string; refs: string[]; error: string; failure: ScanFailure }[];
  matched: { sbom: string; outcome: RecordingOutcome; results: number }[];
  matchFailed: { sbom: string; error: string }[];
  /** Code scans that ran to their end: the set of findings each made, and how many. */
  code: { commit: string; refs: string[]; set: string; findings: number }[];
  codeFailed: { commit: string; refs: string[]; error: string; failure: ScanFailure }[];
  /** Infrastructure scans, the same way. */
  infrastructure: { commit: string; refs: string[]; set: string; findings: number }[];
  infrastructureFailed: { commit: string; refs: string[]; error: string; failure: ScanFailure }[];
  /** Commits left for a later pass: over the per-pass limit, or waiting after a recent failure. */
  remaining: number;
  /** What the secret scan of its history did, or null when the pass did not get to it. */
  secrets: SecretScanOutcome | null;
}

export interface ScanPassSummary {
  /** The pass's start row. */
  passId: number;
  trigger: ScanTrigger;
  outcome: RecordingOutcome;
  copies: CopyScanSummary[];
  /** Why the pass stopped before the end (the runner could not be reached), or null. */
  stopped: string | null;
  /** What sorting the occurrences into issues at the end of the pass did (its own recording), or why it failed. */
  issues: IssueSyncSummary | { error: string };
  /** The base images resolved and SBOMed at the end of the pass, or null when the pass stopped before it. */
  images: ImageScanSummary | null;
}

/** The pass could not go on: the runner did not answer, refused work, or the pass was aborted. */
class StopPass extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A job id the runner accepts ([A-Za-z0-9_-], at most 128), unique per scan. */
export const sbomJobId = (commit: string): string => `sbom-${commit.slice(0, 12)}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

const tagOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** A commit to scan and the refs that point at it. */
export interface RefTarget {
  commit: string;
  refs: string[];
}

/**
 * The commits a copy's followed refs point at, default-branch tip first, then tags newest version first (by name,
 * numbers compared as numbers), each with every ref that points at it.
 */
export function refTargets(read: FactReader, copy: string): RefTarget[] {
  const lineage = copyLineages(read).get(copy);
  if (!lineage) return [];
  const refs = refsOf(read, copy);
  const ordered = [
    ...(refs.has(lineage.default_branch) ? [lineage.default_branch] : []),
    ...[...refs.keys()].filter((ref) => ref.startsWith("refs/tags/")).sort((a, b) => tagOrder.compare(b, a)),
  ];
  const byCommit = new Map<string, string[]>();
  for (const ref of ordered) {
    const commit = refs.get(ref)!.commit_sha;
    byCommit.set(commit, [...(byCommit.get(commit) ?? []), ref]);
  }
  return [...byCommit].map(([commit, list]) => ({ commit, refs: list }));
}

/** Why a found repository can't be scanned through the runner, or null when it can. */
function runnerPathProblem(record: RepoRecord | undefined, reposDir: string): { path: string } | { problem: string } {
  if (!record) return { problem: "can't be scanned: it was not found where gitlib last saw it." };
  const path = runnerRepoPath(record.absolutePath, reposDir);
  if (path === null) {
    return {
      problem: `can't be scanned: it is not inside ${reposDir}, the repository folder the scan runner reads (GITLIB_REPOS on the host).`,
    };
  }
  return { path };
}

interface PassState {
  ctx: ScanContext;
  passId: number;
  trigger: ScanTrigger;
  actor: Actor;
  matchActor: Actor;
  signal: AbortSignal | undefined;
  onEvent: (event: ScanEvent) => void;
  maxCommits: number;
  leaseTtlMs: number;
  holder: string;
  /** Why code or infrastructure scanning is left out for the rest of the pass (the runner refused the job), or null. */
  codeUnavailable: string | null;
  infrastructureUnavailable: string | null;
  /** Rescan tags with outdated scans too, not only the tip. */
  rescanTags: boolean;
  /** The runner's scanners and rules, asked once per pass (null: it did not say, so nothing is rescanned). */
  current: Promise<CurrentScanners | null> | null;
}

/**
 * One scan pass over the watched copies (or `options.copies`): sync identities, then scan each copy's tip and tags
 * whose commits have no SBOM yet, and match the new SBOMs. Recorded as a job; returns what happened to each copy. When
 * the runner cannot be reached the pass stops (`stopped`), recording the commit it was on as failed and leaving the
 * remaining copies for the next pass. Throws only when the pass itself cannot run: appsec turned off, or aborted.
 */
export async function runScanPass(ctx: ScanContext, options: ScanPassOptions): Promise<ScanPassSummary> {
  const { trigger } = options;
  const actor = scanActorFor(trigger);
  const start = ctx.db.start({
    kind: "job",
    actor,
    source: SCAN_PASS_SOURCE,
    detail: { trigger, ...(options.copies ? { copies: [...options.copies] } : {}) },
  });
  const state: PassState = {
    ctx,
    passId: start.id,
    trigger,
    actor,
    matchActor: matchActorFor(trigger),
    signal: options.signal,
    onEvent: options.onEvent ?? (() => undefined),
    maxCommits: options.maxCommitsPerCopy ?? MAX_COMMITS_PER_PASS,
    leaseTtlMs: options.leaseTtlMs ?? SCAN_LEASE_TTL_MS,
    holder: `${actor}:${process.pid}:${randomBytes(4).toString("hex")}`,
    codeUnavailable: null,
    infrastructureUnavailable: null,
    rescanTags: options.rescanTags ?? false,
    current: null,
  };

  const copies: CopyScanSummary[] = [];
  let stopped: string | null = null;
  try {
    const sync = options.sync === undefined ? (copies?: readonly LocalCopyKey[]) => syncIdentities(ctx, { copies, trigger }) : options.sync;
    if (sync) await sync(options.copies);
    options.signal?.throwIfAborted();

    const wanted = options.copies ? new Set<string>(options.copies) : null;
    const repos = listWatched(ctx).filter((repo) => !wanted || wanted.has(repo.copy));
    const records = new Map(ctx.app.loadRepositories().map((record) => [record.relativePath, record]));
    for (const repo of repos) {
      if (stopped !== null) {
        copies.push(emptySummary(repo, "not-attempted", stopped));
        continue;
      }
      try {
        copies.push(await scanCopy(state, repo, records.get(repo.path)));
      } catch (error) {
        if (!(error instanceof StopPass)) throw error;
        stopped = error.reason;
        const summary = (error as StopPass & { summary?: CopyScanSummary }).summary;
        copies.push(summary ?? emptySummary(repo, "failed", stopped));
      }
    }
  } catch (error) {
    try {
      ctx.db.finish(start, "failed", { detail: { trigger, error: message(error), copies: compact(copies) } });
    } catch {
      // Appsec was switched off meanwhile: the start row with no outcome says the pass stopped.
    }
    throw error;
  }

  // The base images every watched copy's tips and tags name, within the limits (../images/scan.ts): whatever copies the
  // pass was over, since what is due is read from the facts. Not when the runner stopped answering, or cannot scan
  // infrastructure (it is then older than base-image scanning too).
  let images: ImageScanSummary | null = null;
  if (stopped === null && state.infrastructureUnavailable === null) {
    try {
      images = await scanBaseImages({
        db: ctx.db,
        runner: ctx.runner,
        settings: ctx.images ?? DEFAULT_IMAGE_SETTINGS,
        actor,
        matchActor: state.matchActor,
        detail: { trigger, pass: start.id },
        ...(options.signal ? { signal: options.signal } : {}),
        onEvent: (event) => state.onEvent({ type: "image", ...event }),
      });
    } catch (error) {
      if (error instanceof AppsecDisabledError || options.signal?.aborted) throw error;
      images = { resolved: [], sboms: [], remaining: 0, stopped: message(error) };
    }
  }

  // Sorts what the pass found (and anything left unsorted) into issues: its own recording, so a failure here leaves the
  // scans as recorded.
  const issues = sortIssuesAfterPass(ctx, "scan");

  const scannedAny = copies.some(
    (copy) => copy.scanned.length > 0 || copy.matched.length > 0 || copy.code.length > 0 || copy.infrastructure.length > 0 || copy.secrets?.status === "scanned",
  );
  const failedAny = copies.some(
    (copy) =>
      copy.failed.length > 0 ||
      copy.matchFailed.length > 0 ||
      copy.codeFailed.length > 0 ||
      copy.infrastructureFailed.length > 0 ||
      copy.secrets?.status === "failed",
  );
  const outcome: RecordingOutcome = stopped !== null ? (scannedAny ? "partial" : "failed") : failedAny ? "partial" : "ok";
  const imageDetail = images && images.resolved.length > 0 ? { images: { resolved: images.resolved.length, sboms: images.sboms.length, failed: images.resolved.filter((item) => item.outcome === "failed").length } } : {};
  ctx.db.finish(start, outcome, { detail: { trigger, copies: compact(copies), ...imageDetail, ...(stopped === null ? {} : { stopped }) } });
  return { passId: start.id, trigger, outcome, copies, stopped, issues, images };
}

/** Runs `syncIssues` at the end of a scan or re-match pass, keeping a failure out of the pass's own outcome. */
export function sortIssuesAfterPass(ctx: { db: ScanContext["db"] }, trigger: "scan" | "rematch"): IssueSyncSummary | { error: string } {
  try {
    return syncIssues(ctx.db, { trigger });
  } catch (error) {
    if (error instanceof AppsecDisabledError) return { error: message(error) };
    console.warn("Sorting findings into issues failed:", message(error));
    return { error: message(error) };
  }
}

const emptySummary = (repo: Pick<WatchedRepo, "copy" | "path">, status: CopyScanStatus, reason: string | null): CopyScanSummary => ({
  copy: repo.copy,
  path: repo.path,
  status,
  reason,
  scanned: [],
  failed: [],
  matched: [],
  matchFailed: [],
  code: [],
  codeFailed: [],
  infrastructure: [],
  infrastructureFailed: [],
  remaining: 0,
  secrets: null,
});

/** What a pass's outcome row says about each copy: enough for coverage, not every commit. */
function compact(copies: readonly CopyScanSummary[]) {
  return copies.slice(0, 500).map((copy) => ({
    copy: copy.copy,
    path: copy.path,
    status: copy.status,
    ...(copy.reason ? { reason: copy.reason } : {}),
    scanned: copy.scanned.length,
    failed: copy.failed.length,
    matched: copy.matched.length,
    matchFailed: copy.matchFailed.length,
    ...(copy.code.length > 0 || copy.codeFailed.length > 0 ? { code: copy.code.length, codeFailed: copy.codeFailed.length } : {}),
    ...(copy.infrastructure.length > 0 || copy.infrastructureFailed.length > 0
      ? { infrastructure: copy.infrastructure.length, infrastructureFailed: copy.infrastructureFailed.length }
      : {}),
    ...(copy.remaining > 0 ? { remaining: copy.remaining } : {}),
    ...(copy.secrets ? { secrets: copy.secrets.status } : {}),
  }));
}

/** Records that `copy` was skipped, unless its newest scan recording already says so for the same reason. */
function recordSkip(state: PassState, repo: WatchedRepo, reason: string): void {
  const { db } = state.ctx;
  const newest = scanAttemptsOf(db, repo.copy, { limit: 1 })[0];
  if (newest?.outcome === "skipped" && newest.reason === reason) return;
  db.record({
    kind: "scan",
    actor: state.actor,
    source: SCAN_PASS_SOURCE,
    outcome: "skipped",
    detail: { copy: repo.copy, path: repo.path, reason, trigger: state.trigger, pass: state.passId },
  });
}

/** A commit a pass scans, and what it scans it for. */
interface PlannedTarget extends RefTarget {
  sbom: boolean;
  code: boolean;
  infrastructure: boolean;
  /** Why each scan of a commit already scanned is done again (older scanners or rules), by kind; empty for new ones. */
  rescan: Partial<Record<ScanKind, string>>;
}

interface Plan {
  targets: PlannedTarget[];
  /** Commits left for later: over the limit, or waiting after a recent failure. */
  remaining: number;
  /** SBOMs at the copy's refs that should be matched now. */
  unmatched: string[];
}

/**
 * What a copy needs, read from the facts as they stand: commits with no SBOM, and with no code or infrastructure
 * scan; and the default-branch tip (every tag too with `rescanTags`) when its newest scan was made with older
 * scanners or rules than `current`.
 */
function planCopy(state: PassState, copy: string, current: CurrentScanners | null): Plan {
  const { db } = state.ctx;
  const read = readerOf(db);
  const all = refTargets(read, copy);
  const defaultBranch = copyLineages(read).get(copy)?.default_branch ?? null;
  const commits = all.map((target) => target.commit);
  const observed = sbomsOfCommits(db, commits);
  const scannedCode = state.codeUnavailable === null ? findingsOfCommits(db, "code", commits) : null;
  const scannedInfra = state.infrastructureUnavailable === null ? findingsOfCommits(db, "infrastructure", commits) : null;

  // The newest attempt of each kind at each commit.
  const newest = new Map<string, { outcome: RecordingOutcome | null; failure: ScanFailure | null; endedAt: string | null; rescan: string | null }>();
  for (const attempt of scanAttemptsOf(db, copy, { limit: 1000 })) {
    const key = `${attempt.scanner}\u0000${attempt.commit}`;
    if (attempt.commit && !newest.has(key)) newest.set(key, attempt);
  }
  // A scheduled pass leaves alone what the scanner itself failed on recently: it would only fail again.
  const recentFailure = new Set<string>();
  if (state.trigger === "schedule") {
    const cutoff = db.now().getTime() - FAILED_COMMIT_RETRY_MS;
    for (const [key, last] of newest) {
      if (last.outcome === "failed" && last.failure === "job" && last.endedAt !== null && Date.parse(last.endedAt) > cutoff) recentFailure.add(key);
    }
  }
  const wants = (kind: ScanKind, commit: string, done: boolean, found: string | null) => {
    // A rescan for the same reason that already ran to its end changed nothing (the runner's health and its jobs
    // disagree about a version): doing it again would not either.
    const last = newest.get(`${kind}\u0000${commit}`);
    const outdated = found !== null && last?.outcome === "ok" && last.rescan === found ? null : found;
    const needed = !done || outdated !== null;
    return { needed, due: needed && !recentFailure.has(`${kind}\u0000${commit}`), rescan: done ? outdated : null };
  };
  const none = { needed: false, due: false, rescan: null };

  let waiting = 0;
  const due: PlannedTarget[] = [];
  for (const target of all) {
    const checkVersions = current !== null && (state.rescanTags || (defaultBranch !== null && target.refs.includes(defaultBranch)));
    const sbomScan = observed.get(target.commit);
    const codeScan = scannedCode?.get(target.commit);
    const infraScan = scannedInfra?.get(target.commit);
    const sbom = wants("sbom", target.commit, sbomScan !== undefined, checkVersions && sbomScan ? sbomOutdated(sbomScan.generator, current) : null);
    const code = scannedCode === null ? none : wants("code", target.commit, codeScan !== undefined, checkVersions && codeScan ? findingsOutdated("code", codeScan, current) : null);
    const infra =
      scannedInfra === null ? none : wants("infrastructure", target.commit, infraScan !== undefined, checkVersions && infraScan ? findingsOutdated("infrastructure", infraScan, current) : null);
    const rescan: PlannedTarget["rescan"] = {};
    if (sbom.due && sbom.rescan) rescan.sbom = sbom.rescan;
    if (code.due && code.rescan) rescan.code = code.rescan;
    if (infra.due && infra.rescan) rescan.infrastructure = infra.rescan;
    if (sbom.due || code.due || infra.due) due.push({ ...target, sbom: sbom.due, code: code.due, infrastructure: infra.due, rescan });
    else if (sbom.needed || code.needed || infra.needed) waiting++;
  }

  const targets = due.slice(0, state.maxCommits);
  return { targets, remaining: due.length - targets.length + waiting, unmatched: needsMatch(state, [...observed.values()].map((o) => o.sbom)) };
}

/**
 * Which of `sboms` (already stored) to match now: those never matched successfully. A scheduled pass leaves out one
 * whose match was tried and failed (the daily re-match tries it again); Scan now tries every one.
 */
function needsMatch(state: PassState, sboms: readonly string[]): string[] {
  const { db } = state.ctx;
  const unmatched = [...new Set(sboms)].filter((sbom) => latestMatch(db, sbom) === null);
  if (state.trigger !== "schedule") return unmatched;
  const tried = latestMatchAttempts(db, unmatched);
  return unmatched.filter((sbom) => !tried.has(sbom));
}

/** Scans one watched copy under its lease. Throws StopPass (with the copy's summary so far) when the runner fails. */
async function scanCopy(state: PassState, repo: WatchedRepo, record: RepoRecord | undefined): Promise<CopyScanSummary> {
  const { ctx } = state;
  state.signal?.throwIfAborted();
  if (!repo.canScan) {
    const reason = repo.problem ?? "can't be scanned.";
    recordSkip(state, repo, reason);
    state.onEvent({ type: "skipped", copy: repo.copy, path: repo.path, reason });
    return emptySummary(repo, "skipped", reason);
  }
  const where = runnerPathProblem(record, ctx.reposDir ?? WEB_REPOS_DIR);
  if ("problem" in where) {
    recordSkip(state, repo, where.problem);
    state.onEvent({ type: "skipped", copy: repo.copy, path: repo.path, reason: where.problem });
    return emptySummary(repo, "skipped", where.problem);
  }

  const current = await currentScannersOf(state);
  const first = planCopy(state, repo.copy, current);
  if (first.targets.length === 0 && first.unmatched.length === 0 && !secretScanNeeded(ctx.db, repo.copy, refTargets(readerOf(ctx.db), repo.copy), state.trigger)) {
    state.onEvent({ type: "up-to-date", copy: repo.copy, path: repo.path });
    return { ...emptySummary(repo, "up-to-date", null), remaining: first.remaining };
  }

  const lease = ctx.db.acquireLease(repo.copy, state.holder, state.leaseTtlMs);
  if (!lease.acquired) {
    state.onEvent({ type: "busy", copy: repo.copy, path: repo.path, heldBy: lease.heldBy });
    return emptySummary(repo, "busy", `${lease.heldBy.holder.split(":").slice(0, 2).join(":")} is scanning it`);
  }

  // Renew the lease while the copy is scanned; if it was lost (this process stalled past it), stop.
  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    try {
      if (!ctx.db.renewLease(repo.copy, state.holder, state.leaseTtlMs)) lost.abort(new GitLibError(`Lost the scan lease on ${repo.path}.`));
    } catch (error) {
      lost.abort(error);
    }
  }, Math.max(1_000, Math.floor(state.leaseTtlMs / 3)));
  heartbeat.unref();
  const signal = state.signal ? AbortSignal.any([state.signal, lost.signal]) : lost.signal;

  const summary = emptySummary(repo, "scanned", null);
  try {
    // Planned again under the lease: another holder may have scanned some of it meanwhile.
    const plan = planCopy(state, repo.copy, current);
    summary.remaining = plan.remaining;
    state.onEvent({ type: "copy", copy: repo.copy, path: repo.path, commits: plan.targets.length, remaining: plan.remaining });
    const fresh: string[] = [];
    const known: string[] = [...plan.unmatched];
    // Each code scan is compared with the copy's previous one, so the files renamed in between are followed.
    const bases: Record<FindingKind, string | null> = {
      code: newestFindingObservation(state.ctx.db, repo.copy, "code")?.commit ?? null,
      infrastructure: newestFindingObservation(state.ctx.db, repo.copy, "infrastructure")?.commit ?? null,
    };
    for (const target of plan.targets) {
      const reasons = [...new Set(Object.values(target.rescan))];
      if (reasons.length > 0) state.onEvent({ type: "rescan", copy: repo.copy, path: repo.path, commit: target.commit, refs: target.refs, reasons });
      if (target.sbom) {
        const scanned = await scanCommit(state, repo, where.path, target, signal, summary);
        if (scanned) (scanned.stored ? fresh : known).push(scanned.sbom);
      }
      for (const kind of ["code", "infrastructure"] as const) {
        if (!target[kind] || unavailable(state, kind) !== null) continue;
        const base = bases[kind] === target.commit ? null : bases[kind];
        if (await scanFindings(state, kind, repo, where.path, target, base, signal, summary)) bases[kind] = target.commit;
      }
    }
    // A new SBOM is matched at once; one already stored only when it was never matched (see needsMatch).
    for (const sbom of new Set([...fresh, ...needsMatch(state, known)])) await matchOne(state, sbom, signal, summary);
    // Then the history behind the copy's refs that was never scanned for secrets.
    try {
      summary.secrets = await scanCopySecrets(
        { ctx, passId: state.passId, trigger: state.trigger, actor: state.actor, signal },
        repo,
        where.path,
        refTargets(readerOf(ctx.db), repo.copy),
      );
    } catch (error) {
      if (!(error instanceof SecretScanRunnerError)) throw error;
      summary.secrets = { status: "failed", error: error.message, failure: "runner" };
      throw new StopPass(error.message);
    } finally {
      if (summary.secrets) state.onEvent({ type: "secrets", copy: repo.copy, path: repo.path, outcome: summary.secrets });
    }
  } catch (error) {
    if (error instanceof StopPass) {
      summary.status =
        summary.scanned.length > 0 ||
        summary.matched.length > 0 ||
        summary.code.length > 0 ||
        summary.infrastructure.length > 0 ||
        summary.secrets?.status === "scanned"
          ? "scanned"
          : "failed";
      throw Object.assign(error, { summary });
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    try {
      ctx.db.releaseLease(repo.copy, state.holder);
    } catch {
      // Appsec switched off: the lease lapses on its own.
    }
  }
  const worked =
    summary.scanned.length > 0 ||
    summary.matched.length > 0 ||
    summary.code.length > 0 ||
    summary.infrastructure.length > 0 ||
    summary.secrets?.status === "scanned";
  const failed =
    summary.failed.length > 0 ||
    summary.matchFailed.length > 0 ||
    summary.codeFailed.length > 0 ||
    summary.infrastructureFailed.length > 0 ||
    summary.secrets?.status === "failed";
  if (!worked && failed) summary.status = "failed";
  else if (!worked && !failed) summary.status = "up-to-date";
  return summary;
}

/**
 * The runner's scanners and rules, asked once per pass and only when a copy gets that far. A runner that does not
 * answer gives null: nothing is rescanned, and the scans themselves say what is wrong.
 */
function currentScannersOf(state: PassState): Promise<CurrentScanners | null> {
  state.current ??= state.ctx.runner.health(state.signal).then(
    (health) => currentScanners(health),
    () => null,
  );
  return state.current;
}

/** Errors that mean the runner, not this commit, is the problem; the pass stops on them. */
const isJobError = (error: unknown): boolean => error instanceof ScanJobFailedError || error instanceof AppsecMatchError;

/**
 * Scans one commit: a `scan` job recording around the runner's sbom job, ended with the SBOM and its observation, or
 * as failed. Returns the SBOM's hash and whether this scan stored it, or null when it failed on this commit.
 */
async function scanCommit(
  state: PassState,
  repo: WatchedRepo,
  runnerPath: string,
  target: PlannedTarget,
  signal: AbortSignal,
  summary: CopyScanSummary,
): Promise<{ sbom: string; stored: boolean } | null> {
  const { db, runner } = state.ctx;
  const jobId = sbomJobId(target.commit);
  const base = {
    copy: repo.copy,
    path: repo.path,
    commit: target.commit,
    refs: target.refs,
    trigger: state.trigger,
    pass: state.passId,
    jobId,
    ...(target.rescan.sbom ? { rescan: target.rescan.sbom } : {}),
  };
  const start = db.start({ kind: "scan", actor: state.actor, source: "syft", detail: base });
  const fail = (error: unknown, failure: ScanFailure) => {
    const text = message(error);
    try {
      db.finish(start, "failed", { detail: { ...base, error: text, failure } });
    } catch (finishError) {
      if (finishError instanceof AppsecDisabledError) throw finishError;
    }
    summary.failed.push({ commit: target.commit, refs: target.refs, error: text, failure });
    state.onEvent({ type: "commit", copy: repo.copy, path: repo.path, commit: target.commit, refs: target.refs, outcome: "failed", sbom: null, error: text });
  };

  let result: SbomResult;
  try {
    result = await runScanJob(runner, { jobId, type: "sbom", repo: { path: runnerPath }, commit: target.commit }, { signal });
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    if (signal.aborted) {
      fail(signal.reason ?? error, "runner");
      throw signal.reason instanceof Error ? signal.reason : error;
    }
    if (isJobError(error)) {
      fail(error, "job");
      return null;
    }
    fail(error, "runner");
    throw new StopPass(`The scan runner could not scan ${repo.path}: ${message(error)}`);
  }

  try {
    const sbom = normaliseSbom(result.sbom);
    const written = db.finish(start, "ok", {
      source: `${result.tool.name} ${result.tool.version}`,
      detail: {
        ...base,
        sbom: sbom.sha256,
        components: sbom.components.length,
        unmatchable: sbom.unmatchableCount,
        ...(sbom.projectCount > 0 ? { projects: sbom.projectCount } : {}),
      },
      write: (facts) => {
        const stored = writeSbom(facts, sbom, result.tool);
        facts.insert(SBOM_OBSERVATIONS.table, {
          copy: repo.copy,
          commit_sha: target.commit,
          sbom_sha256: sbom.sha256,
          generator: result.tool.name,
          generator_version: result.tool.version,
          job_id: jobId,
          skipped_symlinks: result.skippedSymlinks,
          started_at: result.startedAt,
          finished_at: result.finishedAt,
        });
        return stored;
      },
    });
    summary.scanned.push({ commit: target.commit, refs: target.refs, sbom: sbom.sha256 });
    state.onEvent({ type: "commit", copy: repo.copy, path: repo.path, commit: target.commit, refs: target.refs, outcome: "ok", sbom: sbom.sha256, error: null });
    return { sbom: sbom.sha256, stored: written.result.stored };
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    // The SBOM could not be read or stored: a problem with what the scanner made of this commit.
    fail(error, "job");
    return null;
  }
}

/** A job id the runner accepts, unique per code or infrastructure scan. */
export const findingsJobId = (kind: FindingKind, commit: string): string =>
  `${kind === "code" ? "code" : "infra"}-${commit.slice(0, 12)}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
/** For code scans; kept for the CLI and tests. */
export const codeJobId = (commit: string): string => findingsJobId("code", commit);

const unavailable = (state: PassState, kind: FindingKind): string | null => (kind === "code" ? state.codeUnavailable : state.infrastructureUnavailable);

const SCANNER_OF: Record<FindingKind, string> = { code: "opengrep", infrastructure: "trivy" };

/** What a finished code or infrastructure job adds to its scan's recording. */
function findingsOf(kind: FindingKind, result: CodeResult | InfrastructureResult): {
  findings: StoredFinding[];
  tools: CodeResult["tool"][];
  rules: Record<string, CodeResult["rules"]>;
  source: string;
} {
  if (result.type === "code") {
    return {
      findings: codeFindings(result),
      tools: [result.tool],
      rules: { [result.tool.name]: result.rules },
      source: `${result.tool.name} ${result.tool.version} (${result.rules.name} ${result.rules.version})`,
    };
  }
  return {
    findings: infrastructureFindings(result),
    tools: result.tools,
    // Trivy's checks come with its version; the Compose rules run with Opengrep.
    rules: result.rules ? { opengrep: result.rules } : {},
    source: result.tools.map((tool) => `${tool.name} ${tool.version}`).join(", ") + (kind === "infrastructure" && result.rules ? ` (${result.rules.name} ${result.rules.version})` : ""),
  };
}

/**
 * Scans one commit's code or infrastructure: a `scan` job recording (`scanner: kind`) around the runner's job, ended
 * with the set of findings and its observation (and for infrastructure, the base images the commit names), or as
 * failed. True when it ran to its end.
 */
async function scanFindings(
  state: PassState,
  kind: FindingKind,
  repo: WatchedRepo,
  runnerPath: string,
  target: PlannedTarget,
  base: string | null,
  signal: AbortSignal,
  summary: CopyScanSummary,
): Promise<boolean> {
  const { db, runner } = state.ctx;
  const jobId = findingsJobId(kind, target.commit);
  const detail = {
    copy: repo.copy,
    path: repo.path,
    commit: target.commit,
    refs: target.refs,
    trigger: state.trigger,
    pass: state.passId,
    jobId,
    scanner: kind,
    ...(base ? { base } : {}),
    ...(target.rescan[kind] ? { rescan: target.rescan[kind] } : {}),
  };
  const scanned = kind === "code" ? summary.code : summary.infrastructure;
  const failures = kind === "code" ? summary.codeFailed : summary.infrastructureFailed;
  const start = db.start({ kind: "scan", actor: state.actor, source: SCANNER_OF[kind], detail });
  const fail = (error: unknown, failure: ScanFailure) => {
    const text = message(error);
    try {
      db.finish(start, "failed", { detail: { ...detail, error: text, failure } });
    } catch (finishError) {
      if (finishError instanceof AppsecDisabledError) throw finishError;
    }
    failures.push({ commit: target.commit, refs: target.refs, error: text, failure });
    state.onEvent({ type: "findings", kind, copy: repo.copy, path: repo.path, commit: target.commit, refs: target.refs, outcome: "failed", findings: null, error: text });
  };

  let result: CodeResult | InfrastructureResult;
  try {
    const request = { jobId, repo: { path: runnerPath }, commit: target.commit, ...(base ? { base } : {}) };
    result =
      kind === "code"
        ? await runScanJob(runner, { ...request, type: "code" }, { signal })
        : await runScanJob(runner, { ...request, type: "infrastructure" }, { signal });
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    if (signal.aborted) {
      fail(signal.reason ?? error, "runner");
      throw signal.reason instanceof Error ? signal.reason : error;
    }
    if (error instanceof ScanRunnerRejectedError) {
      // A runner built before this kind of scan: nothing to retry until it is rebuilt. The other scans go on.
      if (error.unknownType) {
        if (kind === "code") state.codeUnavailable = message(error);
        else state.infrastructureUnavailable = message(error);
        fail(new GitLibError(`The scan runner cannot scan ${kind === "code" ? "code" : "infrastructure"} (${message(error)}); rebuild it.`), "job");
      } else {
        fail(error, "job");
      }
      return false;
    }
    if (isJobError(error)) {
      fail(error, "job");
      return false;
    }
    fail(error, "runner");
    throw new StopPass(`The scan runner could not scan the ${kind === "code" ? "code" : "infrastructure"} of ${repo.path}: ${message(error)}`);
  }

  try {
    const made = findingsOf(kind, result);
    const set = normaliseFindings(kind, made.findings);
    const errors = Object.values(result.errors).reduce((sum, count) => sum + count, 0);
    const infra = result.type === "infrastructure" ? result : null;
    db.finish(start, "ok", {
      source: made.source,
      detail: {
        ...detail,
        set: set.sha256,
        findings: set.findings.length,
        ...(errors > 0 ? { errors } : {}),
        ...(result.renames ? { renames: result.renames.length } : {}),
        ...(infra ? { images: infra.baseImages.length, ...(infra.unresolvedImages.length > 0 ? { unresolvedImages: infra.unresolvedImages.length } : {}) } : {}),
      },
      write: (facts) => {
        const written = writeFindingScan(facts, {
          copy: repo.copy,
          commit: target.commit,
          kind,
          set,
          tools: made.tools,
          rules: made.rules,
          jobId,
          errors: result.errors,
          base: result.base,
          renames: result.renames,
          skippedSymlinks: result.skippedSymlinks,
          startedAt: result.startedAt,
          finishedAt: result.finishedAt,
        });
        if (infra) writeDockerfileImages(facts, repo.copy, target.commit, infra.baseImages, infra.unresolvedImages);
        return written;
      },
    });
    scanned.push({ commit: target.commit, refs: target.refs, set: set.sha256, findings: set.findings.length });
    state.onEvent({ type: "findings", kind, copy: repo.copy, path: repo.path, commit: target.commit, refs: target.refs, outcome: "ok", findings: set.findings.length, error: null });
    return true;
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    fail(error, "job");
    return false;
  }
}

/** Matches one SBOM (its own recordings, by `matchSbom`). A failed job is noted; an unreachable runner stops the pass. */
async function matchOne(state: PassState, sbom: string, signal: AbortSignal, summary: CopyScanSummary): Promise<void> {
  try {
    const run = await matchSbom(state.ctx.db, state.ctx.runner, sbom, { actor: state.matchActor, signal });
    summary.matched.push({ sbom, outcome: run.outcome, results: run.results });
    state.onEvent({ type: "match", sbom, outcome: run.outcome, results: run.results, error: null });
  } catch (error) {
    if (error instanceof AppsecDisabledError) throw error;
    summary.matchFailed.push({ sbom, error: message(error) });
    state.onEvent({ type: "match", sbom, outcome: "failed", results: null, error: message(error) });
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : error;
    if (!isJobError(error)) throw new StopPass(`The scan runner could not match an SBOM: ${message(error)}`);
  }
}
