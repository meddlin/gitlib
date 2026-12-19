// What scans found, read for the Security pages and `gitlib appsec results` (E7 steps 1–2): coverage of the watched
// repositories, each scanned commit's SBOM and match run, and the vulnerable packages, grouped into vulnerabilities by
// E5a's alias groups and shown by their display ids.
//
// Clean means clean only when the match run said `clean` and checked every ecosystem (`isClean`). A run that could
// not check an ecosystem lists it, and nothing here hides it.

import { uncheckedReason } from "../dependencies/unmatchable.js";
import type { Lease, RecordedRun } from "../db/database.js";
import type { AdvisoryVersion } from "../dependencies/advisories.js";
import type { VulnerabilityGroup } from "../dependencies/groups.js";
import { groupsWithCorrections } from "../issues/aliases.js";
import { latestMatch, type MatchFinding, type SbomMatch } from "../dependencies/matching.js";
import { getSbom, type SbomRecord } from "../dependencies/sbom.js";
import { compareSeverity, highestSeverity, SEVERITY_LEVELS, UNKNOWN_SEVERITY, type SeverityLevel, type SeverityRating } from "../dependencies/severity.js";
import { readerOf } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { listWatched, type WatchedRepo } from "../identities/watch.js";
import { latestMatchAttempts, sbomsOfCommits, scanAttemptsOf, type MatchAttempt, type SbomObservation, type ScanAttempt } from "./attempts.js";
import { findingsOfCommits, type FindingObservation } from "../findings/store.js";
import { imagesAtCommits, type ImageAtCommit } from "../images/store.js";
import type { UnresolvedImage } from "../scan-runner/contract.js";
import { lastRematchPass, newestJob } from "./rematch.js";
import { refTargets, SCAN_PASS_SOURCE } from "./scan.js";

/** Only this is "no known vulnerabilities": the matcher said clean and had a database for every ecosystem. */
export const isClean = (match: Pick<SbomMatch, "outcome" | "complete">): boolean => match.outcome === "clean" && match.complete;

/** One advisory a match run reported for a package, as gitlib holds it now. */
export interface AdvisoryNote {
  id: string;
  summary: string | null;
  rating: SeverityRating;
  published: string | null;
  modified: string | null;
  withdrawn: string | null;
}

/** A vulnerability (an alias group of advisories) that affects a package. */
export interface PackageVulnerability {
  /** The group's CVE, else GHSA, else an advisory's own id. For showing only: never a key. */
  displayId: string;
  /** Every id in the group. */
  ids: string[];
  severity: SeverityRating;
  /** Every advisory held for it is withdrawn. */
  withdrawn: boolean;
  summary: string | null;
  /** The advisories the match run reported for this package. */
  advisories: AdvisoryNote[];
}

/** A package of an SBOM that has known vulnerabilities. */
export interface VulnerablePackage {
  /** OSV's ecosystem, name and version, as the matcher named the package. */
  ecosystem: string;
  name: string;
  version: string;
  /** The SBOM component, when exactly one matched. */
  purl: string | null;
  /** The highest severity of its vulnerabilities. */
  severity: SeverityRating;
  vulnerabilities: PackageVulnerability[];
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const advisoryNote = (id: string, advisory: AdvisoryVersion | undefined): AdvisoryNote => ({
  id,
  summary: advisory?.summary ?? null,
  rating: advisory?.rating ?? UNKNOWN_SEVERITY,
  published: advisory?.published ?? null,
  modified: advisory?.modified ?? null,
  withdrawn: advisory?.withdrawn ?? null,
});

/**
 * A match run's findings as vulnerable packages: each package once, with its vulnerabilities (advisories of one alias
 * group shown once, by the group's display id), most severe first. An advisory gitlib holds no version of (the
 * matcher's record could not be read) is shown on its own, of unknown severity.
 */
export function vulnerablePackages(findings: readonly MatchFinding[], groups: readonly VulnerabilityGroup[]): VulnerablePackage[] {
  const groupOf = new Map<string, VulnerabilityGroup>();
  for (const group of groups) for (const id of group.ids) groupOf.set(id, group);
  const advisoryOf = new Map(groups.flatMap((group) => group.advisories.map((advisory) => [advisory.id, advisory] as const)));

  const packages = new Map<string, { pkg: Omit<VulnerablePackage, "severity" | "vulnerabilities">; vulns: Map<string, PackageVulnerability> }>();
  for (const finding of findings) {
    const key = [finding.ecosystem, finding.packageName, finding.packageVersion].join("\u0000");
    const entry = packages.get(key) ?? {
      pkg: { ecosystem: finding.ecosystem, name: finding.packageName, version: finding.packageVersion, purl: finding.purl },
      vulns: new Map<string, PackageVulnerability>(),
    };
    entry.pkg.purl ??= finding.purl;
    const group = groupOf.get(finding.advisoryId);
    const groupKey = group ? group.ids[0]! : finding.advisoryId;
    const vulnerability = entry.vulns.get(groupKey) ?? {
      displayId: group?.displayId ?? finding.advisoryId,
      ids: group?.ids ?? [finding.advisoryId],
      severity: group?.severity ?? UNKNOWN_SEVERITY,
      withdrawn: group?.withdrawn ?? false,
      summary: null,
      advisories: [],
    };
    if (!vulnerability.advisories.some((note) => note.id === finding.advisoryId)) {
      vulnerability.advisories.push(advisoryNote(finding.advisoryId, advisoryOf.get(finding.advisoryId)));
      vulnerability.advisories.sort((a, b) => compareText(a.id, b.id));
    }
    vulnerability.summary = vulnerability.advisories.find((note) => note.summary)?.summary ?? null;
    entry.vulns.set(groupKey, vulnerability);
    packages.set(key, entry);
  }

  return [...packages.values()]
    .map(({ pkg, vulns }) => {
      const vulnerabilities = [...vulns.values()].sort((a, b) => compareSeverity(b.severity, a.severity) || compareText(a.displayId, b.displayId));
      return { ...pkg, severity: highestSeverity(vulnerabilities.map((vuln) => vuln.severity)), vulnerabilities };
    })
    .sort(
      (a, b) =>
        compareSeverity(b.severity, a.severity) || compareText(a.ecosystem, b.ecosystem) || compareText(a.name, b.name) || compareText(a.version, b.version),
    );
}

/**
 * Where a scanned commit stands:
 * - `scanning`: its copy's lease is held and it has no SBOM (or no match) yet;
 * - `not-scanned`: no SBOM and no attempt; `scan-failed`: no SBOM, and the newest attempt failed;
 * - `not-matched`: an SBOM never matched; `match-failed`: an SBOM never matched whose last try failed;
 * - `vulnerable`: the newest match run found known vulnerabilities;
 * - `clean`: it said clean and checked every ecosystem; `clean-unchecked`: clean in what it could check, with
 *   ecosystems it could not;
 * - `no-packages`: the SBOM has no package the matcher can look up.
 */
export type CommitState =
  | "scanning"
  | "not-scanned"
  | "scan-failed"
  | "not-matched"
  | "match-failed"
  | "vulnerable"
  | "clean"
  | "clean-unchecked"
  | "no-packages";

export function commitState(input: {
  hasSbom: boolean;
  scanning: boolean;
  lastAttempt: Pick<ScanAttempt, "outcome"> | null;
  match: Pick<SbomMatch, "outcome" | "complete" | "findings"> | null;
  matchFailed: boolean;
}): CommitState {
  if (!input.hasSbom) {
    if (input.scanning) return "scanning";
    return input.lastAttempt?.outcome === "failed" ? "scan-failed" : "not-scanned";
  }
  const { match } = input;
  // A failed match after a good one leaves the good one standing; `matchFailure` says it failed since.
  if (!match) return input.matchFailed ? "match-failed" : input.scanning ? "scanning" : "not-matched";
  if (match.outcome === "vulnerabilities" || match.findings.length > 0) return "vulnerable";
  if (match.outcome === "no-packages") return "no-packages";
  return isClean(match) ? "clean" : "clean-unchecked";
}

export interface RefName {
  ref: string;
  kind: "branch" | "tag";
  /** `main`, `gitlab/main` (a remote's branch keeps its remote's name, as the watched list shows it), `v1.2.0`. */
  name: string;
}

/** One commit a followed ref points at, with its SBOM, its newest match run and its vulnerable packages. */
export interface CommitScan {
  commit: string;
  /** The default branch first, then tags. */
  refs: RefName[];
  state: CommitState;
  observation: SbomObservation | null;
  sbom: SbomRecord | null;
  /** The newest match run of its SBOM, without its findings (they are in `packages`). */
  match: Omit<SbomMatch, "findings"> | null;
  /** The newest match attempt, when it failed after the newest match run (or there is none). */
  matchFailure: MatchAttempt | null;
  /** The newest attempt to make this commit's SBOM on this copy. */
  lastAttempt: ScanAttempt | null;
  packages: VulnerablePackage[];
  /** Its newest code scan (from any copy), and the newest attempt at one on this copy. */
  code: FindingScan;
  /** Its newest infrastructure scan, the same way. */
  infrastructure: FindingScan;
  /** The base images its Dockerfiles name, with what each resolved to and its SBOM; and the FROMs that could not be read. */
  images: ImageAtCommit[];
  unresolvedImages: UnresolvedImage[];
}

/** A commit's newest code (or infrastructure) scan: what it found and with what, or why there is none. */
export interface FindingScan {
  observation: FindingObservation | null;
  /** How many findings that scan made. */
  findings: number | null;
  /** The newest attempt on this copy; when it failed after `observation` (or there is none), why. */
  lastAttempt: ScanAttempt | null;
}

const refName = (ref: string): RefName =>
  ref.startsWith("refs/tags/")
    ? { ref, kind: "tag", name: ref.slice("refs/tags/".length) }
    : { ref, kind: "branch", name: ref.replace(/^refs\/(?:heads|remotes)\//, "") };

interface Reading {
  groups: VulnerabilityGroup[];
  leases: Map<string, Lease>;
}

function reading(ctx: IdentityContext): Reading {
  // Your alias corrections (E6) take precedence over the feed's aliases here too.
  return { groups: groupsWithCorrections(ctx.db), leases: ctx.db.currentLeases() };
}

/** Each of a copy's followed commits, tip first, with what scans found. */
function commitScans(ctx: IdentityContext, copy: string, attempts: readonly ScanAttempt[], read: Reading): CommitScan[] {
  const { db } = ctx;
  const targets = refTargets(readerOf(db), copy);
  const observations = sbomsOfCommits(db, targets.map((target) => target.commit));
  const sbomIds = [...new Set([...observations.values()].map((observation) => observation.sbom))];
  const matches = new Map(sbomIds.map((sbom) => [sbom, latestMatch(db, sbom)] as const));
  const sboms = new Map(sbomIds.map((sbom) => [sbom, getSbom(db, sbom)] as const));
  const matchAttempts = latestMatchAttempts(db, sbomIds);
  const lastAttempt = new Map<string, ScanAttempt>();
  const lastCode = new Map<string, ScanAttempt>();
  const lastInfra = new Map<string, ScanAttempt>();
  for (const attempt of attempts) {
    const map = attempt.scanner === "code" ? lastCode : attempt.scanner === "infrastructure" ? lastInfra : attempt.scanner === "sbom" ? lastAttempt : null;
    if (map && attempt.commit && !map.has(attempt.commit)) map.set(attempt.commit, attempt);
  }
  const commits = targets.map((target) => target.commit);
  const code = findingsOfCommits(db, "code", commits);
  const infra = findingsOfCommits(db, "infrastructure", commits);
  const counts = findingCounts(db, [...new Set([...code.values(), ...infra.values()].map((observation) => observation.set))]);
  const images = imagesAtCommits(db, commits);
  const findingScan = (found: Map<string, FindingObservation>, last: Map<string, ScanAttempt>, commit: string): FindingScan => ({
    observation: found.get(commit) ?? null,
    findings: found.has(commit) ? (counts.get(found.get(commit)!.set) ?? null) : null,
    lastAttempt: last.get(commit) ?? null,
  });
  const scanning = read.leases.has(copy);

  return targets.map((target) => {
    const observation = observations.get(target.commit) ?? null;
    const match = observation ? (matches.get(observation.sbom) ?? null) : null;
    const tried = observation ? matchAttempts.get(observation.sbom) : undefined;
    const matchFailure = tried?.outcome === "failed" && (!match || tried.startedAt > match.recordedAt) ? tried : null;
    const attempt = lastAttempt.get(target.commit) ?? null;
    const { findings, ...matchRun } = match ?? { findings: [] as MatchFinding[] };
    return {
      commit: target.commit,
      refs: target.refs.map(refName),
      state: commitState({ hasSbom: observation !== null, scanning, lastAttempt: attempt, match, matchFailed: matchFailure !== null }),
      observation,
      sbom: observation ? (sboms.get(observation.sbom) ?? null) : null,
      match: match ? (matchRun as Omit<SbomMatch, "findings">) : null,
      matchFailure,
      lastAttempt: attempt,
      packages: vulnerablePackages(findings, read.groups),
      code: findingScan(code, lastCode, target.commit),
      infrastructure: findingScan(infra, lastInfra, target.commit),
      images: images.get(target.commit)?.images ?? [],
      unresolvedImages: images.get(target.commit)?.unresolved ?? [],
    };
  });
}

/** How many findings each set holds. */
function findingCounts(db: IdentityContext["db"], sets: readonly string[]): Map<string, number> {
  if (sets.length === 0) return new Map();
  return db.read(
    (conn) =>
      new Map(
        (conn.prepare("SELECT sha256, finding_count FROM finding_sets WHERE sha256 IN (SELECT value FROM json_each(?))").all(JSON.stringify(sets)) as {
          sha256: string;
          finding_count: number;
        }[]).map((row) => [row.sha256, Number(row.finding_count)]),
      ),
  );
}

/** One watched repository's scans: its commits (tip and tags) and its recent attempts. */
export interface CopyScanResults {
  repo: WatchedRepo;
  /** Who is scanning it now, or null. */
  scanning: Lease | null;
  commits: CommitScan[];
  /** The newest scan attempts, newest first: scans of its commits, and skips. */
  attempts: ScanAttempt[];
}

/** The scans of the watched copy `copy`, or null when it is not watched. */
export function copyScanResults(ctx: IdentityContext, copy: string, options: { attempts?: number } = {}): CopyScanResults | null {
  const repo = listWatched(ctx).find((item) => item.copy === copy);
  if (!repo) return null;
  const read = reading(ctx);
  const attempts = scanAttemptsOf(ctx.db, copy, { limit: 1000 });
  return {
    repo,
    scanning: read.leases.get(copy) ?? null,
    commits: commitScans(ctx, copy, attempts, read),
    attempts: attempts.slice(0, options.attempts ?? 20),
  };
}

/**
 * - `cant-scan`: it has no lineage, is not found, or is outside the folder the runner reads (the reason is given);
 * - `scanning`: a scan of it is running;
 * - `not-scanned`: its default-branch tip has no SBOM and was never tried;
 * - `failed`: its tip has no SBOM and the last try failed;
 * - `scanned`: its tip has an SBOM.
 */
export type CoverageStatus = "cant-scan" | "scanning" | "not-scanned" | "failed" | "scanned";

export interface CoverageEntry {
  repo: WatchedRepo;
  status: CoverageStatus;
  /** Why it can't be scanned, in words, when it can't. */
  reason: string | null;
  scanning: Lease | null;
  /** Its default-branch tip, when it has one. */
  tip: CommitScan | null;
  tags: { total: number; scanned: number; failed: number; vulnerable: number };
  /** The newest attempt of any kind. */
  lastAttempt: ScanAttempt | null;
  /** The newest failed attempt, when no attempt succeeded after it. */
  lastFailure: ScanAttempt | null;
}

/** A vulnerable package at the default-branch tip of one or more watched repositories. */
export interface PackageExposure {
  ecosystem: string;
  name: string;
  version: string;
  purl: string | null;
  vulnerability: PackageVulnerability;
  repos: { copy: string; path: string }[];
}

/** An ecosystem the newest match run of some tips could not check: none of its packages there were looked up. */
export interface UncheckedEcosystemExposure {
  ecosystem: string;
  reasons: string[];
  repos: { copy: string; path: string }[];
}

export interface SecurityOverview {
  coverage: CoverageEntry[];
  /** At default-branch tips, most severe first. Each package and vulnerability once, with the repos it is in. */
  packages: PackageExposure[];
  /** How many of `packages` there are at each severity. */
  bySeverity: Record<SeverityLevel, number>;
  unchecked: UncheckedEcosystemExposure[];
  /** The newest scan pass, and the newest re-match pass, of any trigger. */
  lastPass: RecordedRun | null;
  lastRematch: RecordedRun | null;
}

function coverageEntry(repo: WatchedRepo, commits: CommitScan[], attempts: ScanAttempt[], scanning: Lease | null): CoverageEntry {
  const tip = repo.defaultTip ? (commits.find((commit) => commit.refs.some((ref) => ref.ref === repo.defaultTip!.ref)) ?? null) : null;
  const tagCommits = commits.filter((commit) => commit.refs.some((ref) => ref.kind === "tag"));
  const lastAttempt = attempts[0] ?? null;
  const lastOk = attempts.find((attempt) => attempt.outcome === "ok");
  const lastFailed = attempts.find((attempt) => attempt.outcome === "failed");
  const lastFailure = lastFailed && (!lastOk || lastFailed.startedAt > lastOk.startedAt) ? lastFailed : null;

  let status: CoverageStatus;
  let reason: string | null = null;
  if (!repo.canScan) {
    status = "cant-scan";
    reason = repo.problem;
  } else if (lastAttempt?.outcome === "skipped") {
    status = "cant-scan";
    reason = lastAttempt.reason;
  } else if (scanning) status = "scanning";
  else if (tip?.sbom) status = "scanned";
  else if (tip?.lastAttempt?.outcome === "failed") status = "failed";
  else status = "not-scanned";

  return {
    repo,
    status,
    reason,
    scanning,
    tip,
    tags: {
      total: tagCommits.reduce((sum, commit) => sum + commit.refs.filter((ref) => ref.kind === "tag").length, 0),
      scanned: tagCommits.filter((commit) => commit.sbom).reduce((sum, commit) => sum + commit.refs.filter((ref) => ref.kind === "tag").length, 0),
      failed: tagCommits.filter((commit) => commit.state === "scan-failed").length,
      vulnerable: tagCommits.filter((commit) => commit.state === "vulnerable").length,
    },
    lastAttempt,
    lastFailure,
  };
}

/** Every watched repository's coverage, and what is vulnerable at their default-branch tips. */
export function securityOverview(ctx: IdentityContext): SecurityOverview {
  const read = reading(ctx);
  const coverage = listWatched(ctx).map((repo) => {
    const attempts = scanAttemptsOf(ctx.db, repo.copy, { limit: 1000 });
    const commits = repo.lineage ? commitScans(ctx, repo.copy, attempts, read) : [];
    return coverageEntry(repo, commits, attempts, read.leases.get(repo.copy) ?? null);
  });

  const exposures = new Map<string, PackageExposure>();
  const unchecked = new Map<string, UncheckedEcosystemExposure>();
  for (const entry of coverage) {
    const tip = entry.tip;
    if (!tip || entry.status === "cant-scan") continue;
    const where = { copy: entry.repo.copy, path: entry.repo.path };
    for (const pkg of tip.packages) {
      for (const vulnerability of pkg.vulnerabilities) {
        const key = [pkg.ecosystem, pkg.name, pkg.version, vulnerability.ids[0]].join("\u0000");
        const exposure = exposures.get(key) ?? { ecosystem: pkg.ecosystem, name: pkg.name, version: pkg.version, purl: pkg.purl, vulnerability, repos: [] };
        if (!exposure.repos.some((repo) => repo.copy === where.copy)) exposure.repos.push(where);
        exposures.set(key, exposure);
      }
    }
    for (const item of tip.match?.unchecked ?? []) {
      const exposure = unchecked.get(item.ecosystem) ?? { ecosystem: item.ecosystem, reasons: [], repos: [] };
      const reason = uncheckedReason(item.ecosystem, item.reason);
      if (!exposure.reasons.includes(reason)) exposure.reasons.push(reason);
      if (!exposure.repos.some((repo) => repo.copy === where.copy)) exposure.repos.push(where);
      unchecked.set(item.ecosystem, exposure);
    }
  }

  const packages = [...exposures.values()].sort(
    (a, b) =>
      compareSeverity(b.vulnerability.severity, a.vulnerability.severity) ||
      b.repos.length - a.repos.length ||
      compareText(a.name, b.name) ||
      compareText(a.version, b.version) ||
      compareText(a.vulnerability.displayId, b.vulnerability.displayId),
  );
  const bySeverity = Object.fromEntries(SEVERITY_LEVELS.map((level) => [level, 0])) as Record<SeverityLevel, number>;
  for (const exposure of packages) bySeverity[exposure.vulnerability.severity.level]++;

  return {
    coverage,
    packages,
    bySeverity,
    unchecked: [...unchecked.values()].sort((a, b) => compareText(a.ecosystem, b.ecosystem)),
    lastPass: newestJob(ctx.db, SCAN_PASS_SOURCE, null),
    lastRematch: lastRematchPass(ctx.db),
  };
}
