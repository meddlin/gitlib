import { GitLibError, type GitLibApp } from "@gitlib/core";
import {
  ADVISORY_ID,
  clientActor,
  copyFindingIssues,
  copyIssues,
  copyScanResults,
  copySecrets,
  ROTATION_WORDS,
  secretIssueDetail,
  secretKeyState,
  setRotation,
  startNewSecretKey,
  correctAliases,
  cveExposure,
  isoTime,
  issueDetail,
  mergeIssue,
  recordStatement,
  resolveIssue,
  splitIssue,
  syncIssues,
  unmergeIssue,
  withdrawAliasCorrection,
  withdrawStatement,
  FINDING_KINDS,
  findingIssueDetail,
  imageSettingsFromEnv,
  isFindingKind,
  recordRuleAlias,
  ruleAliases,
  scanRules,
  withdrawRuleAlias,
  listReleases,
  listWatched,
  openAppsecDatabase,
  relinkCopy,
  releaseReport,
  resolveWatchedCopy,
  runRematchPass,
  runScanPass,
  ScanRunnerClient,
  scanReposDirFromEnv,
  scanRunnerUrlFromEnv,
  setShipTime,
  syncIdentities,
  unwatchRepos,
  watchRepos,
  type CommitScan,
  type CommitState,
  type CopyIssues,
  type CopyScanResults,
  type CopySecrets,
  type RotationStatus,
  type SecretIssue,
  type SecretKeyState,
  type DependencyIssue,
  type IssueDetail,
  type IssueStatement,
  type TriageEvent,
  type VexJustification,
  type VexStatus,
  type IdentityContext,
  type ReleaseView,
  type ScanContext,
  type ScanEvent,
  type ScanRunner,
  type SecretScanOutcome,
  type SyncResult,
  type WatchedRepo,
  tipBehindWarning,
  uncheckedReason,
  type CopyFindingIssues,
  type FindingIssue,
  type FindingIssueDetail,
  type FindingKind,
} from "@gitlib/appsec";
import { exposureToDict, releaseReportToDict, renderExposure, renderReleaseReport } from "./appsec-reports.js";
import { commitSbomToDict, makeExport, readCommitSbom, readSbomDiff, renderCommitSbom, renderSbomDiff, writeExport } from "./appsec-exports.js";
import { renderJson } from "./render.js";

/** What to say when an appsec command runs with appsec off; `gitlib appsec status` says the same. */
export const APPSEC_TURN_ON =
  "Turn it on in Settings > Application security, with [appsec] enabled = true in config.toml, or with GITLIB_APPSEC_ENABLED=true.";

export type AppsecInvocation =
  | { name: "appsec-watch-add"; repos: string[] }
  | { name: "appsec-watch-remove"; repos: string[] }
  | { name: "appsec-watch-list"; json?: boolean; sync: boolean }
  | { name: "appsec-watch-relink"; repo: string; path: string }
  | { name: "appsec-releases"; repo: string; json?: boolean }
  | { name: "appsec-ship-time"; repo: string; tag: string; time?: string; clear?: boolean }
  | { name: "appsec-scan"; repo?: string; rescan?: boolean }
  | { name: "appsec-results"; repo: string; json?: boolean }
  | { name: "appsec-rematch" }
  | { name: "appsec-cve"; id: string; json?: boolean; asOf?: string }
  | { name: "appsec-release-report"; repo: string; tag: string; json?: boolean }
  | { name: "appsec-issues-list"; repo: string; all?: boolean; json?: boolean; kind?: string }
  | { name: "appsec-issues-show"; issue: string; json?: boolean }
  | {
      name: "appsec-issues-suppress";
      issue: string;
      status: string;
      justification?: string;
      reason?: string;
      from?: string;
      until?: string;
      only?: string;
    }
  | { name: "appsec-issues-unsuppress"; issue: string; only?: string; reason?: string }
  | { name: "appsec-issues-merge"; issue: string; into: string; reason?: string }
  | { name: "appsec-issues-unmerge"; issue: string; reason?: string }
  | { name: "appsec-issues-split"; issue: string; advisory: string; reason?: string }
  | { name: "appsec-issues-sync" }
  | { name: "appsec-rules-list"; json?: boolean }
  | { name: "appsec-rules-alias"; scanner: string; rule: string; aliasOf: string; reason?: string; withdraw?: boolean }
  | { name: "appsec-issues-rotation"; issue: string; status: string; reason?: string; at?: string }
  | { name: "appsec-secret-key"; new?: boolean; json?: boolean }
  | { name: "appsec-aliases"; kind: string; a: string; b: string; reason?: string }
  | { name: "appsec-sbom"; repo: string; ref?: string; image?: string; json?: boolean }
  | { name: "appsec-sbom-diff"; repo: string; from: string; to: string; json?: boolean }
  | { name: "appsec-export"; what: string; repo?: string; ref?: string; format?: string; image?: string; asOf?: string; output?: string };

/** The words a person types for each appsec command, for the "appsec is off" message. */
export const APPSEC_COMMAND_WORDS: Record<AppsecInvocation["name"], string> = {
  "appsec-watch-add": "appsec watch add",
  "appsec-watch-remove": "appsec watch remove",
  "appsec-watch-list": "appsec watch list",
  "appsec-watch-relink": "appsec watch relink",
  "appsec-releases": "appsec releases",
  "appsec-ship-time": "appsec ship-time",
  "appsec-scan": "appsec scan",
  "appsec-results": "appsec results",
  "appsec-rematch": "appsec rematch",
  "appsec-cve": "appsec cve",
  "appsec-release-report": "appsec release-report",
  "appsec-issues-list": "appsec issues list",
  "appsec-issues-show": "appsec issues show",
  "appsec-issues-suppress": "appsec issues suppress",
  "appsec-issues-unsuppress": "appsec issues unsuppress",
  "appsec-issues-merge": "appsec issues merge",
  "appsec-issues-unmerge": "appsec issues unmerge",
  "appsec-issues-split": "appsec issues split",
  "appsec-issues-sync": "appsec issues sync",
  "appsec-issues-rotation": "appsec issues rotation",
  "appsec-secret-key": "appsec secret-key",
  "appsec-aliases": "appsec aliases",
  "appsec-rules-list": "appsec rules list",
  "appsec-rules-alias": "appsec rules alias",
  "appsec-sbom": "appsec sbom",
  "appsec-sbom-diff": "appsec sbom-diff",
  "appsec-export": "appsec export",
};

export const isAppsecInvocation = (invocation: { name: string }): invocation is AppsecInvocation => invocation.name in APPSEC_COMMAND_WORDS;

const short = (commit: string) => commit.slice(0, 12);
const branchName = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, "");
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function watchedToDict(repo: WatchedRepo): Record<string, unknown> {
  return {
    copy: repo.copy,
    path: repo.path,
    watched_since: repo.watchedSince,
    found: repo.found,
    can_scan: repo.canScan,
    problem: repo.problem,
    lineage_root: repo.lineage?.root ?? null,
    default_branch: repo.lineage?.defaultBranch ?? null,
    default_tip: repo.defaultTip?.commit ?? null,
    tip_behind: repo.tipBehind.map((branch) => ({ branch: branch.branch, tip: branch.tip, commits: branch.commits })),
    tags: repo.tags,
    releases: repo.releases,
    forge_copies: repo.forgeCopies.map((forge) => ({
      remote: forge.remote,
      copy: forge.copy,
      provider: forge.provider,
      host: forge.host,
      repo_id: forge.repoId,
      slug: forge.slug,
    })),
  };
}

export function renderWatched(repos: readonly WatchedRepo[]): string {
  if (repos.length === 0) return "No repositories are watched. Add one with `gitlib appsec watch add <repo>`.";
  const width = Math.max(...repos.map((repo) => repo.path.length));
  return repos
    .map((repo) => {
      const name = repo.path.padEnd(width);
      if (repo.problem) return `${name}  ${repo.problem}`;
      const parts = [`lineage ${short(repo.lineage!.root)}`];
      if (repo.defaultTip) parts.push(`${branchName(repo.defaultTip.ref)} @ ${short(repo.defaultTip.commit)}`);
      parts.push(plural(repo.tags, "tag"), plural(repo.releases, "release"));
      for (const forge of repo.forgeCopies) parts.push(`${forge.remote}: ${forge.host}/${forge.slug ?? `#${forge.repoId}`}`);
      const behind = tipBehindWarning(repo);
      return `${name}  ${parts.join("  ")}${behind ? `\n${" ".repeat(width)}  Warning: ${behind}` : ""}`;
    })
    .join("\n");
}

function renderReleases(releases: readonly ReleaseView[]): string {
  if (releases.length === 0) return "No releases yet: gitlib records one for each tag it sees.";
  const width = Math.max(...releases.map((release) => release.tag.length));
  const SOURCES = { manual: "set by hand", forge: "forge release", tag_date: "date on the tag (approximate)", tag_seen: "first seen by gitlib (approximate)" } as const;
  return releases
    .map((release) => `${release.tag.padEnd(width)}  ${release.shippedAt}  ${release.commit ? short(release.commit) : "(tag gone)".padEnd(12)}  ${SOURCES[release.source]}`)
    .join("\n");
}

/** One line per watched copy the sync could not fully use, so problems show where they happen. */
function syncNotes(sync: SyncResult | null): string[] {
  if (!sync) return [];
  return sync.copies.flatMap((copy) => [
    ...(copy.movedFrom ? [`${copy.movedFrom} moved to ${copy.path}; followed it.`] : []),
    ...(copy.found ? [] : [`${copy.path} was not found; if it moved, relink it with \`gitlib appsec watch relink ${copy.path} <new path>\`.`]),
    ...copy.errors.map((error) => `${copy.path}: ${error}`),
  ]);
}

const digest = (sha256: string) => `sha256:${sha256.slice(0, 12)}`;
const refNames = (refs: readonly string[]) => refs.map((ref) => ref.replace(/^refs\/(?:tags|heads|remotes\/[^/]+)\//, "")).join(", ");

/** One line per thing a scan pass does, as it happens. */
function scanEventLine(event: ScanEvent): string {
  switch (event.type) {
    case "copy":
      return `${event.path}: scanning ${plural(event.commits, "commit")}${event.remaining > 0 ? ` (${event.remaining} left for a later pass)` : ""}`;
    case "commit":
      return event.outcome === "ok"
        ? `  ${refNames(event.refs)} @ ${short(event.commit)}: SBOM ${digest(event.sbom!)}`
        : `  ${refNames(event.refs)} @ ${short(event.commit)}: failed: ${event.error}`;
    case "findings": {
      const what = event.kind === "code" ? "code scan" : "infrastructure scan";
      return event.outcome === "ok"
        ? `  ${refNames(event.refs)} @ ${short(event.commit)}: ${what}: ${plural(event.findings ?? 0, "finding")}`
        : `  ${refNames(event.refs)} @ ${short(event.commit)}: ${what} failed: ${event.error}`;
    }
    case "image": {
      const ref = `${event.image}${event.reference.startsWith("sha256:") ? "@" : ":"}${event.reference}`;
      if (event.outcome === "failed") return `  base image ${ref}: failed: ${event.error}`;
      const words = { sbom: "SBOM made", known: "already has an SBOM", "too-large": "larger than the limit, not pulled" }[event.outcome];
      return `  base image ${ref} (${event.platform}): ${event.digest ? digest(event.digest.slice(7)) : ""} ${words}`;
    }
    case "match":
      return event.outcome === "failed"
        ? `  matching ${digest(event.sbom)} failed: ${event.error}`
        : `  matched ${digest(event.sbom)}: ${plural(event.results ?? 0, "finding")}${event.outcome === "partial" ? " (some ecosystems not checked)" : ""}`;
    case "skipped":
      return `${event.path}: skipped: ${event.reason}`;
    case "busy":
      return `${event.path}: not scanned: ${event.heldBy.holder.split(":").slice(0, 2).join(":")} is scanning it (since ${event.heldBy.takenAt})`;
    case "up-to-date":
      return `${event.path}: up to date (every ref's commit has been scanned, and its history scanned for secrets)`;
    case "rescan":
      return `  ${refNames(event.refs)} @ ${short(event.commit)}: scanning again: ${event.reasons.join("; ")}`;
    case "secrets":
      return `  ${secretScanWords(event.outcome)}`;
  }
}

/** What a copy's secret scan did, in a line. Never a secret: the runner sends none. */
export function secretScanWords(outcome: SecretScanOutcome): string {
  switch (outcome.status) {
    case "scanned":
      return `secrets: scanned ${plural(outcome.commits, "commit")}${outcome.full ? " (its whole history)" : ""}: ${plural(outcome.findings, "finding")}${
        outcome.findings > 0 ? `, ${outcome.newFindings} new, ${plural(outcome.newIssues, "new secret")}` : ""
      }`;
    case "up-to-date":
      return "secrets: up to date";
    case "skipped":
      return `secrets: not scanned: ${outcome.reason}`;
    case "waiting":
      return `secrets: not scanned: ${outcome.reason}`;
    case "failed":
      return `secrets: scan failed: ${outcome.error}`;
  }
}

const STATE_WORDS: Record<CommitScan["state"], string> = {
  scanning: "being scanned",
  "not-scanned": "not scanned yet",
  "scan-failed": "scan failed",
  "not-matched": "SBOM made, not matched yet",
  "match-failed": "SBOM made, matching failed",
  vulnerable: "vulnerable",
  clean: "no known vulnerabilities",
  "clean-unchecked": "none found in the ecosystems checked",
  "no-packages": "no packages to look up",
};

/** A watched copy's scan results as text: each commit (tip, then tags), its SBOM and match run, its vulnerable packages. */
export function renderScanResults(results: CopyScanResults): string {
  const lines = [`${results.repo.path} (${results.repo.copy})`];
  if (results.repo.problem) lines.push(results.repo.problem);
  if (results.scanning) lines.push(`Being scanned by ${results.scanning.holder.split(":").slice(0, 2).join(":")} since ${results.scanning.takenAt}.`);
  if (results.commits.length === 0) lines.push("No default branch or tags recorded yet.");
  // Most commits are matched against the same snapshots: list them once, the first time.
  const shownDatabases = new Set<string>();
  for (const commit of results.commits) {
    const names = commit.refs.map((ref) => ref.name).join(", ");
    const state = commit.state === "vulnerable" ? `${plural(commit.packages.length, "vulnerable package")}` : STATE_WORDS[commit.state];
    lines.push("", `${names} @ ${short(commit.commit)}  ${state}`);
    if (commit.sbom) {
      const packages = commit.sbom.componentCount - commit.sbom.unmatchableCount - commit.sbom.projectCount;
      const own = commit.sbom.projectCount > 0 ? `, ${commit.sbom.projectCount} of the repository's own (not matched)` : "";
      lines.push(
        `  SBOM ${digest(commit.sbom.sha256)}: ${plural(packages, "package")}${commit.sbom.unmatchableCount > 0 ? `, ${commit.sbom.unmatchableCount} that can't be matched` : ""}${own}; ${commit.observation?.generator.name ?? commit.sbom.generator.name} ${commit.observation?.generator.version ?? commit.sbom.generator.version}, ${commit.observation?.recordedAt ?? commit.sbom.recordedAt}`,
      );
    } else if (commit.lastAttempt?.outcome === "failed") {
      lines.push(`  last scan failed ${commit.lastAttempt.endedAt ?? commit.lastAttempt.startedAt}: ${commit.lastAttempt.reason}`);
    }
    for (const [what, scan] of [
      ["code", commit.code],
      ["configuration", commit.infrastructure],
    ] as const) {
      if (scan.observation) {
        const tools = scan.observation.tools.map((tool) => `${tool.name} ${tool.version}`).join(", ");
        lines.push(`  ${what} scanned ${scan.observation.recordedAt} by ${tools}: ${plural(scan.findings ?? 0, "finding")}`);
      } else if (scan.lastAttempt?.outcome === "failed") {
        lines.push(`  ${what} scan failed ${scan.lastAttempt.endedAt ?? scan.lastAttempt.startedAt}: ${scan.lastAttempt.reason}`);
      }
    }
    for (const image of commit.images) {
      const named = `${image.image}${image.digest ? `@${image.digest}` : `:${image.tag}`}`;
      const state = image.failure
        ? `could not be resolved: ${image.failure.error}`
        : image.resolution
          ? `${image.resolution.outcome === "too-large" ? "over the size limit, not pulled" : "resolved"} to ${image.resolution.digest} (${image.resolvedFor})${image.sbom ? `, SBOM ${digest(image.sbom.sbom)}` : ""}`
          : "not resolved yet";
      lines.push(`  base image ${named} (${image.file}:${image.line}): ${state}`);
    }
    for (const image of commit.unresolvedImages) lines.push(`  base image in ${image.file}:${image.line}: ${image.reason}`);
    if (commit.match) {
      lines.push(`  matched ${commit.match.recordedAt} by ${commit.match.matcher.name} ${commit.match.matcher.version} against OSV databases ${digest(commit.match.databasesSha256)}`);
      if (shownDatabases.has(commit.match.databasesSha256)) lines.push("    (the same snapshots as above)");
      else for (const db of commit.match.databases) lines.push(`    ${db.ecosystem}: ${digest(db.sha256)}, downloaded ${db.downloadedAt}`);
      shownDatabases.add(commit.match.databasesSha256);
      if (commit.match.unchecked.length > 0) {
        lines.push(`  not checked: ${commit.match.unchecked.map((item) => `${item.ecosystem} (${uncheckedReason(item.ecosystem, item.reason)})`).join(", ")}`);
      }
    }
    if (commit.matchFailure) lines.push(`  matching failed ${commit.matchFailure.endedAt ?? commit.matchFailure.startedAt}: ${commit.matchFailure.error}`);
    for (const pkg of commit.packages) {
      for (const vulnerability of pkg.vulnerabilities) {
        const others = vulnerability.advisories.map((advisory) => advisory.id).filter((id) => id !== vulnerability.displayId);
        lines.push(
          `  ${vulnerability.severity.level.padEnd(8)}  ${pkg.name} ${pkg.version} (${pkg.ecosystem})  ${vulnerability.displayId}${others.length > 0 ? ` (${others.join(", ")})` : ""}${vulnerability.summary ? `  ${vulnerability.summary}` : ""}`,
        );
      }
    }
  }
  return lines.join("\n");
}

function scanResultsToDict(results: CopyScanResults): Record<string, unknown> {
  return {
    copy: results.repo.copy,
    path: results.repo.path,
    can_scan: results.repo.canScan,
    problem: results.repo.problem,
    scanning: results.scanning ? { holder: results.scanning.holder, since: results.scanning.takenAt } : null,
    commits: results.commits.map((commit) => ({
      commit: commit.commit,
      refs: commit.refs.map((ref) => ref.ref),
      state: commit.state,
      sbom: commit.sbom
        ? {
            sha256: commit.sbom.sha256,
            components: commit.sbom.componentCount,
            unmatchable: commit.sbom.unmatchableCount,
            projects: commit.sbom.projectCount,
            generator: commit.observation?.generator ?? commit.sbom.generator,
            recorded_at: commit.observation?.recordedAt ?? commit.sbom.recordedAt,
          }
        : null,
      match: commit.match
        ? {
            matcher: commit.match.matcher,
            outcome: commit.match.outcome,
            complete: commit.match.complete,
            databases_sha256: commit.match.databasesSha256,
            databases: commit.match.databases.map((db) => ({ ecosystem: db.ecosystem, sha256: db.sha256, downloaded_at: db.downloadedAt })),
            unchecked: commit.match.unchecked,
            recorded_at: commit.match.recordedAt,
          }
        : null,
      match_failure: commit.matchFailure ? { at: commit.matchFailure.endedAt ?? commit.matchFailure.startedAt, error: commit.matchFailure.error } : null,
      last_attempt: commit.lastAttempt ? { outcome: commit.lastAttempt.outcome, at: commit.lastAttempt.endedAt ?? commit.lastAttempt.startedAt, reason: commit.lastAttempt.reason } : null,
      vulnerable_packages: commit.packages.map((pkg) => ({
        ecosystem: pkg.ecosystem,
        name: pkg.name,
        version: pkg.version,
        purl: pkg.purl,
        severity: pkg.severity.level,
        vulnerabilities: pkg.vulnerabilities.map((vulnerability) => ({
          display_id: vulnerability.displayId,
          ids: vulnerability.ids,
          severity: vulnerability.severity.level,
          score: vulnerability.severity.score,
          withdrawn: vulnerability.withdrawn,
          advisories: vulnerability.advisories.map((advisory) => advisory.id),
          summary: vulnerability.summary,
        })),
      })),
    })),
  };
}

// ---- issues ----

const STATUS_WORDS: Record<VexStatus, string> = {
  not_affected: "not affected",
  affected: "affected",
  fixed: "fixed",
  under_investigation: "under investigation",
};

const DAY = 86_400_000;

/** How long an issue has been known: "12 days", from when gitlib first recorded it. */
export function ageWords(firstSeen: string, now: number): string {
  const days = Math.floor((now - Date.parse(firstSeen)) / DAY);
  return days < 1 ? "less than a day" : plural(days, "day");
}

/** A statement in words. `who: false` leaves out who made it and when, for history lines that already say so. */
function statementWords(statement: IssueStatement, copy: string | null, options: { who?: boolean } = {}): string {
  if (statement.withdrawn) return `${statement.actor} withdrew the statement${statement.reason ? `: ${statement.reason}` : ""}`;
  const scope = statement.scope === "lineage" ? "every copy" : statement.scope === copy ? "this copy only" : statement.scope;
  return [
    `${STATUS_WORDS[statement.status]}${statement.justification ? ` (${statement.justification.replace(/_/g, " ")})` : ""}`,
    `for ${scope}`,
    ...(options.who === false ? [] : [`by ${statement.actor} at ${statement.recordedAt}`]),
    `in force from ${statement.validFrom}${statement.validTo ? ` until ${statement.validTo}` : ""}${statement.backdated ? " (backdated)" : ""}`,
  ].join(", ") + (statement.reason ? `: ${statement.reason}` : "");
}

function eventWords(event: TriageEvent, copy: string | null): string {
  switch (event.type) {
    case "first-seen":
      return `gitlib first found ${short(event.issue)}`;
    case "statement":
      return event.statement.withdrawn ? statementWords(event.statement, copy) : `${event.actor} marked it ${statementWords(event.statement, copy, { who: false })}`;
    case "merge":
      return `${event.actor} merged ${short(event.issue)} into ${short(event.into)}${event.reason ? `: ${event.reason}` : ""}`;
    case "unmerge":
      return `${event.actor} unmerged ${short(event.issue)} from ${short(event.from)}${event.reason ? `: ${event.reason}` : ""}`;
    case "split":
      return `${event.actor} split ${event.advisory} off${event.from ? ` ${short(event.from)}` : ""} into ${short(event.issue)} (${plural(event.occurrences, "occurrence")})${event.reason ? `: ${event.reason}` : ""}`;
    case "alias":
      return `${event.actor} ${event.withdrawn ? "withdrew the correction that" : "recorded that"} ${event.advisories[0]} and ${event.advisories[1]} ${event.kind === "same" ? "are the same vulnerability" : "are different vulnerabilities"}${event.reason ? `: ${event.reason}` : ""}`;
    case "rotation":
      return `${event.actor} set it to ${ROTATION_WORDS[event.rotation.status]}${event.rotation.backdated ? ` (as of ${event.rotation.validFrom}, backdated)` : ""}${
        event.rotation.reason ? `: ${event.rotation.reason}` : ""
      }`;
  }
}

// ---- secrets ----

function secretLine(secret: SecretIssue, now: number, copy: string | null): string {
  const here = secret.places.filter((place) => copy === null || place.copy === copy);
  const where = here
    .slice(0, 3)
    .map((place) => `${place.file}:${place.line} @ ${short(place.commit)}`)
    .join(", ");
  const more = here.length > 3 ? ` and ${here.length - 3} more` : "";
  const elsewhere = secret.repos.filter((repo) => repo.copy !== copy).map((repo) => repo.path);
  return [
    `  ${secret.handle}`,
    secret.rule,
    `${ROTATION_WORDS[secret.status]}`,
    secret.state === "open" ? `open ${ageWords(secret.firstSeen, now)}` : `first seen ${secret.firstSeen.slice(0, 10)}`,
    `${where}${more}`,
    ...(elsewhere.length > 0 ? [`also in ${elsewhere.join(", ")}`] : []),
  ].join("  ");
}

function rotationWords(secret: SecretIssue): string | null {
  const rotation = secret.rotation;
  if (!rotation) return null;
  return `${ROTATION_WORDS[rotation.status]}, set by ${rotation.actor} at ${rotation.recordedAt}${rotation.backdated ? ` (as of ${rotation.validFrom}, backdated)` : ""}${rotation.reason ? `: ${rotation.reason}` : ""}`;
}

/** What the key's state means, in words, or null when all is well. */
export function secretKeyWords(key: SecretKeyState): string | null {
  if (key.error) return key.error;
  if (key.missing) {
    return `The secret-hashing key is missing from ${key.path}, so secret scans are stopped. Restore it from a backup, or start a new one with \`gitlib appsec secret-key --new\`.`;
  }
  if (key.changed) {
    const others = key.recorded.filter((entry) => entry.id !== key.id);
    return `Some secrets were hashed with another key (${others.map((entry) => entry.id).join(", ")}) than the one at ${key.path} (${key.id}): found again, they become new issues. Restore that key to match them.`;
  }
  return null;
}

/** The secrets committed in a watched copy's history, as text. */
export function renderSecrets(view: CopySecrets, options: { all?: boolean; now?: number } = {}): string {
  const now = options.now ?? Date.now();
  const lines: string[] = [];
  const open = view.issues.filter((secret) => secret.state === "open");
  const closed = view.issues.filter((secret) => secret.state !== "open");
  const scan = view.coverage.lastOk
    ? `history scanned ${view.coverage.lastOk.endedAt ?? view.coverage.lastOk.startedAt}`
    : view.coverage.last?.outcome === "skipped"
      ? `not scanned: ${view.coverage.last.reason ?? "skipped"}`
      : "history not scanned yet";
  lines.push(`Secrets (${open.length} open; ${scan})`);
  const problem = secretKeyWords(view.key);
  if (problem) lines.push(`  ${problem}`);
  if (view.coverage.last?.outcome === "failed") lines.push(`  The last secret scan failed: ${view.coverage.last.reason ?? "no reason recorded"}`);
  for (const secret of open) {
    lines.push(secretLine(secret, now, view.copy));
    const rotation = rotationWords(secret);
    if (rotation) lines.push(`    ${rotation}`);
  }
  if (options.all) {
    lines.push("", `Rotated or not a secret (${closed.length})`);
    for (const secret of closed) {
      lines.push(secretLine(secret, now, view.copy));
      const rotation = rotationWords(secret);
      if (rotation) lines.push(`    ${rotation}`);
    }
  } else if (closed.length > 0) {
    lines.push(`  ${plural(closed.length, "more secret")} rotated or not a secret: add --all.`);
  }
  return lines.join("\n");
}

function secretToDict(secret: SecretIssue): Record<string, unknown> {
  return {
    issue: secret.issue,
    kind: secret.kind,
    rule: secret.rule,
    description: secret.description,
    first_seen: secret.firstSeen,
    key_id: secret.keyId,
    status: secret.status,
    rotation: secret.rotation,
    state: secret.state,
    occurrences: secret.occurrences,
    places: secret.places.map((place) => ({
      copy: place.copy,
      path: place.path,
      lineage: place.lineage,
      commit: place.commit,
      file: place.file,
      line: place.line,
      end_line: place.endLine,
      column: place.column,
      commit_date: place.commitDate,
      found_at: place.foundAt,
    })),
    repos: secret.repos,
    merged_from: secret.mergedFrom,
    history: secret.history,
  };
}

/** One secret issue as text: what found it, its rotation status, every place it was committed, and its history. */
export function renderSecretDetail(secret: SecretIssue, now = Date.now()): string {
  const lines = [`Issue ${secret.issue} (secret)`];
  lines.push(`  ${secret.rule}${secret.description ? `: ${secret.description}` : ""}`);
  lines.push(`  ${ROTATION_WORDS[secret.status]}; ${secret.state === "open" ? `open ${ageWords(secret.firstSeen, now)}` : secret.state === "closed" ? "closed" : "in no watched repository"}`);
  const rotation = rotationWords(secret);
  if (rotation) lines.push(`  ${rotation}`);
  lines.push(`  first seen ${secret.firstSeen}; hashed with key ${secret.keyId ?? "unknown"}`);
  lines.push("", `Committed in ${plural(secret.occurrences, "place")}`);
  for (const place of secret.places) {
    lines.push(`  ${place.path ?? `(lineage ${short(place.lineage)}, not watched)`}  ${place.file}:${place.line}  commit ${short(place.commit)}${place.commitDate ? ` (${place.commitDate.slice(0, 10)})` : ""}`);
  }
  if (secret.places.length < secret.occurrences) lines.push(`  … and ${secret.occurrences - secret.places.length} more`);
  lines.push("", "History");
  for (const event of secret.history) lines.push(`  ${event.at}  ${eventWords(event, null)}`);
  return lines.join("\n");
}

function issueLine(issue: DependencyIssue, now: number): string {
  const parts = [
    issue.handle,
    issue.severity.level.padEnd(8),
    `${issue.name} ${issue.versions.join(", ")}`.trim(),
    issue.displayId,
    issue.manifest || "(no manifest)",
    issue.state === "gone" ? `first seen ${issue.firstSeen.slice(0, 10)}` : `open ${ageWords(issue.firstSeen, now)}`,
  ];
  if (issue.state === "tags-only") parts.push(`only in ${issue.tags.join(", ")}`);
  if (issue.dependabot.length > 0) parts.push(`fix in progress: ${issue.dependabot.map((fix) => `Dependabot #${fix.number} (${fix.url})`).join(", ")}`);
  return `  ${parts.join("  ")}`;
}

/**
 * Why the open issues are not known, when the default-branch tip has no match run: "Open (0)" alone would claim a
 * commit nobody matched is clean.
 */
const TIP_NOT_KNOWN: Partial<Record<CommitState, string>> = {
  "not-scanned": "the default-branch tip has not been scanned yet",
  scanning: "the default-branch tip is being scanned",
  "scan-failed": "scanning the default-branch tip failed",
  "not-matched": "the default-branch tip has not been matched against advisories yet",
  "match-failed": "matching the default-branch tip against advisories failed",
};

/** The state of a watched copy's default-branch tip, or null when it has none. */
function tipState(ctx: IdentityContext, copy: string): CommitState | null {
  const first = copyScanResults(ctx, copy, { attempts: 0 })?.commits[0];
  return first && first.refs.some((ref) => ref.kind === "branch") ? first.state : null;
}

/** A watched copy's issues as text: open, then suppressed (with who, when and why), then with `all` tags-only and gone. */
export function renderIssues(path: string, view: CopyIssues, options: { all?: boolean; now?: number; tip?: CommitState | null } = {}): string {
  const now = options.now ?? Date.now();
  const lines = [`${path} (${view.copy})`];
  if (view.lineage === null) return [...lines, "It has no lineage, so it has no issues."].join("\n");
  if (view.unsorted > 0) lines.push(`${plural(view.unsorted, "finding")} not sorted into issues yet: run \`gitlib appsec issues sync\`.`);
  const groups: [string, DependencyIssue[]][] = [
    ["Open", view.issues.filter((issue) => issue.state === "open")],
    ["Suppressed", view.issues.filter((issue) => issue.state === "suppressed")],
    ...(options.all
      ? ([
          ["Only in tags", view.issues.filter((issue) => issue.state === "tags-only")],
          ["No longer found", view.gone],
        ] as [string, DependencyIssue[]][])
      : []),
  ];
  const notKnown = options.tip ? TIP_NOT_KNOWN[options.tip] : undefined;
  for (const [title, issues] of groups) {
    lines.push("", `${title} (${issues.length})`);
    if (title === "Open" && issues.length === 0 && notKnown) lines.push(`  Not known: ${notKnown} (see \`gitlib appsec results ${path}\`).`);
    for (const issue of issues) {
      lines.push(issueLine(issue, now));
      if (issue.statement) lines.push(`    ${statementWords(issue.statement, view.copy)}`);
    }
  }
  if (!options.all) {
    const hidden = view.issues.filter((issue) => issue.state === "tags-only").length + view.gone.length;
    if (hidden > 0) lines.push("", `${plural(hidden, "more issue")} only in tags or no longer found: add --all.`);
  }
  return lines.join("\n");
}

function findingLine(issue: FindingIssue, now: number): string {
  const where = issue.locations[0];
  const location = where ? (where.startLine ? `${where.file}:${where.startLine}` : where.file) : issue.file;
  const parts = [
    issue.handle,
    issue.severity.level.padEnd(8),
    issue.title,
    location + (issue.locations.length > 1 ? ` (+${issue.locations.length - 1})` : ""),
    ...(issue.resource ? [issue.resource] : []),
    issue.rules[0] ?? issue.rule,
    issue.state === "gone" ? `first seen ${issue.firstSeen.slice(0, 10)}` : `open ${ageWords(issue.firstSeen, now)}`,
  ];
  if (issue.state === "tags-only") parts.push(`only in ${issue.tags.join(", ")}`);
  return `  ${parts.join("  ")}`;
}

const FINDING_TITLES: Record<FindingKind, string> = { code: "Code issues", infrastructure: "Infrastructure issues" };

/** A watched copy's code (or infrastructure) issues as text, the same way as its dependency issues. */
export function renderFindingIssues(view: CopyFindingIssues, options: { all?: boolean; now?: number } = {}): string {
  const now = options.now ?? Date.now();
  const lines = [FINDING_TITLES[view.kind]];
  if (view.unsorted > 0) lines.push(`${plural(view.unsorted, "finding")} not sorted into issues yet: run \`gitlib appsec issues sync\`.`);
  const groups: [string, FindingIssue[]][] = [
    ["Open", view.issues.filter((issue) => issue.state === "open")],
    ["Suppressed", view.issues.filter((issue) => issue.state === "suppressed")],
    ...(options.all
      ? ([
          ["Only in tags", view.issues.filter((issue) => issue.state === "tags-only")],
          ["No longer found", view.gone],
        ] as [string, FindingIssue[]][])
      : []),
  ];
  for (const [title, issues] of groups) {
    lines.push(`${title} (${issues.length})`);
    for (const issue of issues) {
      lines.push(findingLine(issue, now));
      if (issue.statement) lines.push(`    ${statementWords(issue.statement, view.copy)}`);
    }
  }
  if (!options.all) {
    const hidden = view.issues.filter((issue) => issue.state === "tags-only").length + view.gone.length;
    if (hidden > 0) lines.push(`${plural(hidden, "more issue")} only in tags or no longer found: add --all.`);
  }
  return lines.join("\n");
}

function findingToDict(issue: FindingIssue): Record<string, unknown> {
  return {
    issue: issue.issue,
    kind: issue.kind,
    lineage: issue.lineage,
    scanner: issue.scanner,
    rule: issue.rule,
    rules: issue.rules,
    title: issue.title,
    severity: issue.severity.level,
    cwe: issue.cwe,
    file: issue.file,
    first_file: issue.firstFile,
    resource: issue.resource,
    locations: issue.locations.map((location) => ({ file: location.file, start_line: location.startLine, end_line: location.endLine })),
    first_seen: issue.firstSeen,
    state: issue.state,
    suppressed: issue.suppressed,
    tip: issue.tip,
    tags: issue.tags,
    merged_from: issue.mergedFrom,
    statement: issue.statement,
    references: issue.references,
    history: issue.history,
  };
}

/** One code or infrastructure issue as text: what it is, where it is on each watched copy, its statements and history. */
export function renderFindingDetail(detail: FindingIssueDetail, now = Date.now()): string {
  const parts = detail.record.parts as { rule?: string; file?: string; anchor?: string; scanner?: string };
  const lines = [`Issue ${detail.record.issue} (${detail.record.kind})`];
  const first = detail.copies[0]?.issue;
  lines.push(`  ${first?.title ?? parts.rule ?? ""}`);
  lines.push(`  rule ${parts.rule ?? ""} (${parts.scanner ?? ""}), first found in ${parts.file ?? ""}${first?.resource ? `, resource ${first.resource}` : ""}`);
  if (first && first.cwe.length > 0) lines.push(`  ${first.cwe.join(", ")}`);
  if (detail.canonical !== detail.record.issue) lines.push(`  merged into ${detail.canonical}: it is triaged as that issue`);
  lines.push(`  first seen ${detail.record.recordedAt} (${ageWords(detail.record.recordedAt, now)} ago)`);
  if (detail.copies.length === 0) lines.push("  not at the default-branch tip or a tag of any watched repository now");
  for (const { path, copy, issue } of detail.copies) {
    const where = [issue.tip ? "the default-branch tip" : null, issue.tags.length > 0 ? `tags ${issue.tags.join(", ")}` : null].filter(Boolean).join(" and ");
    const at = issue.locations.map((location) => (location.startLine ? `${location.file}:${location.startLine}` : location.file)).join(", ");
    lines.push(`  ${path}: ${issue.state.replace("-", " ")} (${issue.severity.level}), at ${where}; ${at}`);
    if (issue.statement) lines.push(`    ${statementWords(issue.statement, copy)}`);
  }
  lines.push("", "History");
  for (const event of detail.history) lines.push(`  ${event.at}  ${eventWords(event, null)}`);
  return lines.join("\n");
}

function issueToDict(issue: DependencyIssue): Record<string, unknown> {
  return {
    issue: issue.issue,
    kind: issue.kind,
    lineage: issue.lineage,
    manifest: issue.manifest,
    package: issue.package,
    name: issue.name,
    ecosystem: issue.ecosystem,
    first_advisory: issue.firstAdvisory,
    first_seen: issue.firstSeen,
    state: issue.state,
    suppressed: issue.suppressed,
    severity: issue.severity.level,
    display_id: issue.displayId,
    vulnerabilities: issue.vulnerabilities.map((vulnerability) => ({ display_id: vulnerability.displayId, ids: vulnerability.ids, severity: vulnerability.severity.level })),
    versions: issue.versions,
    licenses: issue.licenses,
    tip: issue.tip,
    tags: issue.tags,
    merged_from: issue.mergedFrom,
    statement: issue.statement,
    dependabot: issue.dependabot,
    history: issue.history,
  };
}

/** One issue as text: what it is, where it is on each watched copy, the statements in force, and its history. */
export function renderIssueDetail(detail: IssueDetail, now = Date.now()): string {
  const parts = detail.record.parts as { manifest?: string; package?: string; advisory?: string };
  const lines = [`Issue ${detail.record.issue} (${detail.record.kind})`];
  lines.push(`  ${parts.package ?? ""} in ${parts.manifest || "(no manifest)"}, keyed by ${parts.advisory ?? ""}`);
  if (detail.canonical !== detail.record.issue) lines.push(`  merged into ${detail.canonical}: it is triaged as that issue`);
  lines.push(`  first seen ${detail.record.recordedAt} (${ageWords(detail.record.recordedAt, now)} ago)`);
  const first = detail.copies[0]?.issue;
  if (first) for (const vulnerability of first.vulnerabilities) lines.push(`  ${vulnerability.severity.level.padEnd(8)}  ${vulnerability.displayId} (${vulnerability.ids.join(", ")})${vulnerability.summary ? `  ${vulnerability.summary}` : ""}`);
  if (detail.copies.length === 0) lines.push("  not at the default-branch tip or a tag of any watched repository now");
  for (const { path, copy, issue } of detail.copies) {
    const where = [issue.tip ? "the default-branch tip" : null, issue.tags.length > 0 ? `tags ${issue.tags.join(", ")}` : null].filter(Boolean).join(" and ");
    lines.push(`  ${path}: ${issue.state.replace("-", " ")}, at ${where}; ${issue.versions.join(", ")}${issue.licenses.length > 0 ? `; licence ${issue.licenses.join(", ")}` : ""}`);
    if (issue.statement) lines.push(`    ${statementWords(issue.statement, copy)}`);
    for (const fix of issue.dependabot) lines.push(`    fix in progress: Dependabot #${fix.number} ${fix.url} (${fix.bucket})`);
  }
  lines.push("", "History");
  for (const event of detail.history) lines.push(`  ${event.at}  ${eventWords(event, null)}`);
  return lines.join("\n");
}

export interface AppsecCommandOptions {
  /** The scan runner; by default the one at GITLIB_SCAN_RUNNER_URL (http://scan-runner:4200 inside Compose). */
  scanRunner?: ScanRunner;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Runs an appsec command; the caller has checked the switch. The CLI has no GitHub or GitLab client, so forge copies
 * and forge release times are left to the web app, and nothing here removes what it found.
 */
export async function runAppsecCommand(
  invocation: AppsecInvocation,
  app: GitLibApp,
  print: (text: string) => void,
  options: AppsecCommandOptions = {},
): Promise<number> {
  const ctx: IdentityContext = { app, db: openAppsecDatabase(app.config), forge: null };
  const actor = clientActor("cli");
  const env = options.env ?? process.env;
  // The runner is only reached by the commands that scan; asking for its address can fail on a bad GITLIB_SCAN_RUNNER_URL.
  const scanContext = (): ScanContext => ({
    ...ctx,
    runner: options.scanRunner ?? new ScanRunnerClient(scanRunnerUrlFromEnv(env).url),
    reposDir: scanReposDirFromEnv(env),
    images: imageSettingsFromEnv(env),
  });
  switch (invocation.name) {
    case "appsec-watch-add": {
      app.refresh();
      const result = await watchRepos(ctx, invocation.repos, { actor, trigger: "cli" });
      for (const { path } of result.added) print(`Watching ${path}.`);
      for (const path of result.alreadyWatched) print(`${path} was already watched.`);
      const added = new Set(result.added.map((entry) => entry.copy));
      for (const repo of listWatched(ctx).filter((repo) => added.has(repo.copy) && repo.problem)) print(`${repo.path} ${repo.problem}`);
      for (const note of syncNotes(result.sync)) print(note);
      return 0;
    }
    case "appsec-watch-remove": {
      for (const { path } of unwatchRepos(ctx, invocation.repos, { actor }).removed) {
        print(`Stopped watching ${path}. What gitlib recorded about it is kept.`);
      }
      return 0;
    }
    case "appsec-watch-list": {
      let sync: SyncResult | null = null;
      if (invocation.sync) {
        // Scanning first lets the sync follow repos that moved, as `gitlib planning repos` does.
        app.refresh();
        sync = await syncIdentities(ctx, { trigger: "cli" });
      }
      const repos = listWatched(ctx);
      if (invocation.json) {
        print(renderJson(repos.map(watchedToDict)));
        return 0;
      }
      print(renderWatched(repos));
      const notes = syncNotes(sync).filter((note) => !note.includes("was not found"));
      if (notes.length > 0) print(["", ...notes].join("\n"));
      return 0;
    }
    case "appsec-watch-relink": {
      app.refresh();
      const sync = await relinkCopy(ctx, invocation.repo, invocation.path, { actor });
      const copy = sync.copies[0];
      print(`Relinked ${invocation.repo} to ${copy?.path ?? invocation.path}; what gitlib recorded about it moved with it.`);
      return 0;
    }
    case "appsec-releases": {
      const releases = listReleases(ctx.db, resolveWatchedCopy(ctx, invocation.repo));
      print(
        invocation.json
          ? renderJson(
              releases.map((release) => ({
                tag: release.tag,
                commit: release.commit,
                shipped_at: release.shippedAt,
                source: release.source,
                approximate: release.approximate,
                forge_release_id: release.forgeReleaseId,
              })),
            )
          : renderReleases(releases),
      );
      return 0;
    }
    case "appsec-ship-time": {
      if (Boolean(invocation.clear) === Boolean(invocation.time)) {
        throw new GitLibError("Give a time (e.g. 2026-12-01T15:00:00Z) or --clear, not both.");
      }
      const release = setShipTime(ctx, invocation.repo, invocation.tag, invocation.clear ? null : invocation.time!, { actor });
      print(
        invocation.clear
          ? `Cleared the hand-set ship time of ${invocation.tag}; it now reads ${release?.shippedAt} (${release?.source}).`
          : `${invocation.tag} shipped at ${release?.shippedAt} (set by hand).`,
      );
      return 0;
    }
    case "appsec-scan": {
      // Scanning first lets the sync follow repos that moved; the pass syncs identities, then scans under each copy's lease.
      app.refresh();
      const copies = invocation.repo ? [resolveWatchedCopy(ctx, invocation.repo)] : undefined;
      const pass = await runScanPass(scanContext(), {
        trigger: "cli",
        ...(copies ? { copies } : {}),
        ...(invocation.rescan ? { rescanTags: true } : {}),
        onEvent: (event) => print(scanEventLine(event)),
      });
      if (pass.copies.length === 0) print("No repositories are watched. Add one with `gitlib appsec watch add <repo>`.");
      if (pass.stopped) {
        print(`Stopped: ${pass.stopped}`);
        const left = pass.copies.filter((copy) => copy.status === "not-attempted").map((copy) => copy.path);
        if (left.length > 0) print(`Not scanned: ${left.join(", ")}.`);
      }
      return pass.outcome === "ok" ? 0 : 1;
    }
    case "appsec-results": {
      const results = copyScanResults(ctx, resolveWatchedCopy(ctx, invocation.repo));
      if (!results) throw new GitLibError(`${invocation.repo} is not on the watched list.`);
      print(invocation.json ? renderJson(scanResultsToDict(results)) : renderScanResults(results));
      return 0;
    }
    case "appsec-issues-list": {
      const copy = resolveWatchedCopy(ctx, invocation.repo);
      const kind = invocation.kind ?? "all";
      if (kind !== "all" && kind !== "dependency" && kind !== "secret" && !isFindingKind(kind)) {
        throw new GitLibError("--kind must be dependency, secret, code, infrastructure or all.");
      }
      const wants = (each: string) => kind === "all" || kind === each;
      const view = copyIssues(ctx, copy, { history: invocation.json === true });
      const secrets = copySecrets(ctx, copy, { history: invocation.json === true });
      const findings = FINDING_KINDS.filter(wants).map((each) => copyFindingIssues(ctx, copy, each, { history: invocation.json === true }));
      const path = listWatched(ctx).find((repo) => repo.copy === copy)?.path ?? invocation.repo;
      const tip = tipState(ctx, copy);
      const shown = <T extends { state: string }>(issues: readonly T[], gone: readonly T[]) =>
        invocation.all ? [...issues, ...gone] : issues.filter((issue) => issue.state === "open" || issue.state === "suppressed");
      if (invocation.json) {
        const shownSecrets = invocation.all ? secrets.issues : secrets.issues.filter((secret) => secret.state === "open");
        print(
          renderJson({
            copy,
            path,
            unsorted: view.unsorted + secrets.unsorted + findings.reduce((sum, each) => sum + each.unsorted, 0),
            tip_state: tip,
            issues: [
              ...(wants("dependency") ? shown(view.issues, view.gone).map(issueToDict) : []),
              ...findings.flatMap((each) => shown(each.issues, each.gone).map(findingToDict)),
            ],
            ...(wants("secret")
              ? {
                  secrets: shownSecrets.map(secretToDict),
                  secret_scans: { scanned_heads: secrets.coverage.scannedHeads, last: secrets.coverage.last, last_ok: secrets.coverage.lastOk },
                }
              : {}),
          }),
        );
      } else {
        const now = ctx.db.now().getTime();
        const parts = [wants("dependency") ? renderIssues(path, view, { all: invocation.all, now, tip }) : `${path} (${copy})`];
        if (wants("secret")) parts.push(renderSecrets(secrets, { all: invocation.all, now }));
        // A kind with nothing to say is left out of the full list; asked for by name, it says so.
        for (const each of findings) if (kind !== "all" || each.issues.length > 0 || each.gone.length > 0 || each.unsorted > 0) parts.push(renderFindingIssues(each, { all: invocation.all, now }));
        print(parts.join("\n\n"));
      }
      return 0;
    }
    case "appsec-issues-show": {
      const record = resolveIssue(ctx.db, invocation.issue);
      if (isFindingKind(record.kind)) {
        const detail = findingIssueDetail(ctx, record);
        print(
          invocation.json
            ? renderJson({
                issue: detail.record.issue,
                kind: detail.record.kind,
                lineage: detail.record.lineage,
                parts: detail.record.parts,
                first_seen: detail.record.recordedAt,
                triaged_as: detail.canonical,
                copies: detail.copies.map((entry) => ({ copy: entry.copy, path: entry.path, ...findingToDict(entry.issue) })),
                statements: detail.statements,
                history: detail.history,
              })
            : renderFindingDetail(detail, ctx.db.now().getTime()),
        );
        return 0;
      }
      if (record.kind === "secret") {
        const secret = secretIssueDetail(ctx, record.issue);
        if (!secret) throw new GitLibError(`Issue ${short(record.issue)} has no recorded places.`);
        print(invocation.json ? renderJson(secretToDict(secret)) : renderSecretDetail(secret, ctx.db.now().getTime()));
        return 0;
      }
      const detail = issueDetail(ctx, record);
      print(
        invocation.json
          ? renderJson({
              issue: detail.record.issue,
              kind: detail.record.kind,
              lineage: detail.record.lineage,
              parts: detail.record.parts,
              first_seen: detail.record.recordedAt,
              triaged_as: detail.canonical,
              copies: detail.copies.map((entry) => ({ copy: entry.copy, path: entry.path, ...issueToDict(entry.issue) })),
              statements: detail.statements,
              history: detail.history,
            })
          : renderIssueDetail(detail, ctx.db.now().getTime()),
      );
      return 0;
    }
    case "appsec-issues-suppress": {
      const issue = resolveIssue(ctx.db, invocation.issue);
      const written = recordStatement(
        ctx.db,
        issue.issue,
        {
          status: invocation.status as VexStatus,
          justification: (invocation.justification ?? null) as VexJustification | null,
          reason: invocation.reason ?? null,
          validFrom: invocation.from ?? null,
          validTo: invocation.until ?? null,
          copy: invocation.only ? resolveWatchedCopy(ctx, invocation.only) : null,
        },
        { actor },
      );
      if (written.issue !== issue.issue) print(`${short(issue.issue)} is merged into ${short(written.issue)}, so the statement is on ${short(written.issue)}.`);
      print(
        `Recorded: ${short(written.issue)} is ${STATUS_WORDS[invocation.status as VexStatus] ?? invocation.status} for ${written.scope === "lineage" ? "every copy of its repository" : "that copy only"}, from ${written.validFrom}${written.backdated ? " (backdated)" : ""}.`,
      );
      return 0;
    }
    case "appsec-issues-unsuppress": {
      const issue = resolveIssue(ctx.db, invocation.issue);
      const done = withdrawStatement(ctx.db, issue.issue, { actor, copy: invocation.only ? resolveWatchedCopy(ctx, invocation.only) : null, reason: invocation.reason ?? null });
      print(`Withdrew the statement on ${short(done.issue)} for ${done.scope === "lineage" ? "every copy of its repository" : "that copy"}; it is open again where it is found.`);
      return 0;
    }
    case "appsec-issues-merge": {
      const merged = mergeIssue(ctx.db, resolveIssue(ctx.db, invocation.issue).issue, resolveIssue(ctx.db, invocation.into).issue, { actor, reason: invocation.reason ?? null });
      print(`Merged ${short(merged.issue)} into ${short(merged.into)}: it is triaged as ${short(merged.into)} from now on.`);
      return 0;
    }
    case "appsec-issues-unmerge": {
      const done = unmergeIssue(ctx.db, resolveIssue(ctx.db, invocation.issue).issue, { actor, reason: invocation.reason ?? null });
      print(`Unmerged ${short(done.issue)} from ${short(done.from)}: it is its own issue again.`);
      return 0;
    }
    case "appsec-issues-split": {
      const split = splitIssue(ctx.db, resolveIssue(ctx.db, invocation.issue).issue, invocation.advisory, { actor, reason: invocation.reason ?? null });
      print(`Split ${invocation.advisory} off ${short(split.issue)} into ${short(split.into)} (${plural(split.moved, "occurrence")}).`);
      return 0;
    }
    case "appsec-issues-sync": {
      const sync = syncIssues(ctx.db, { trigger: "cli" });
      print(
        sync.recordingId === null
          ? `Every finding at watched tips and tags is sorted into an issue (${plural(sync.occurrences, "occurrence")}).`
          : `Sorted ${plural(sync.linked, "finding")} into issues, ${plural(sync.issues, "new issue")}.`,
      );
      return 0;
    }
    case "appsec-issues-rotation": {
      const issue = resolveIssue(ctx.db, invocation.issue);
      const written = setRotation(ctx.db, issue.issue, { status: invocation.status as RotationStatus, reason: invocation.reason ?? null, at: invocation.at ?? null }, { actor });
      if (written.issue !== issue.issue) print(`${short(issue.issue)} is merged into ${short(written.issue)}, so the status is on ${short(written.issue)}.`);
      print(`Recorded: ${short(written.issue)} is ${ROTATION_WORDS[written.status]}, from ${written.validFrom}${written.backdated ? " (backdated)" : ""}.`);
      return 0;
    }
    case "appsec-secret-key": {
      if (invocation.new) {
        const key = startNewSecretKey(app.config.appHome);
        print(`Made a new secret-hashing key at ${key.path} (id ${key.id}). Back it up with the rest of gitlib's data (gitlib backup create).`);
        return 0;
      }
      const state = secretKeyState(ctx.db, app.config.appHome);
      if (invocation.json) {
        print(renderJson({ path: state.path, id: state.id, error: state.error, missing: state.missing, changed: state.changed, recorded: state.recorded }));
        return 0;
      }
      const lines = [state.id ? `Secret-hashing key ${state.id} at ${state.path}.` : `No secret-hashing key at ${state.path}${state.recorded.length === 0 ? "; the first secret scan makes one." : "."}`];
      for (const entry of state.recorded) {
        lines.push(`  key ${entry.id}${entry.id === state.id ? " (this one)" : ""}: ${plural(entry.findings, "finding")}, ${plural(entry.scans, "scanned head")}, last used ${entry.lastUsedAt}`);
      }
      const problem = secretKeyWords(state);
      if (problem) lines.push(problem);
      print(lines.join("\n"));
      return problem ? 1 : 0;
    }
    case "appsec-aliases": {
      if (invocation.kind === "withdraw") {
        withdrawAliasCorrection(ctx.db, invocation.a, invocation.b, { actor, reason: invocation.reason ?? null });
        print(`Withdrew the correction of ${invocation.a} and ${invocation.b}; the advisory feed's aliases decide again.`);
        return 0;
      }
      if (invocation.kind !== "same" && invocation.kind !== "different") throw new GitLibError("Say same, different or withdraw.");
      const correction = correctAliases(ctx.db, invocation.a, invocation.b, invocation.kind, { actor, reason: invocation.reason ?? null });
      print(
        `Recorded: ${correction.ids[0]} and ${correction.ids[1]} ${correction.kind === "same" ? "are the same vulnerability" : "are different vulnerabilities"}, whatever the feed's aliases say.`,
      );
      return 0;
    }
    case "appsec-rules-list": {
      const aliases = ruleAliases(ctx.db);
      const rules = scanRules(ctx.db);
      if (invocation.json) {
        print(renderJson({ aliases, rules }));
        return 0;
      }
      const lines = [`Rule aliases (${aliases.length}): an issue keyed by either id takes the findings of both.`];
      for (const alias of aliases) {
        lines.push(`  ${alias.scanner}: ${alias.rule} is ${alias.aliasOf}  (${alias.actor}, ${alias.recordedAt})${alias.reason ? `  ${alias.reason}` : ""}`);
      }
      lines.push("", `Rules scans have reported (${rules.length}), newest first`);
      for (const rule of rules.slice(0, 200)) {
        lines.push(`  ${rule.scanner}  ${rule.rule}  ${rule.rulesVersion}${rule.aliases.length > 0 ? `  stable ids: ${rule.aliases.join(", ")}` : ""}`);
      }
      print(lines.join("\n"));
      return 0;
    }
    case "appsec-rules-alias": {
      const input = { scanner: invocation.scanner, rule: invocation.rule, aliasOf: invocation.aliasOf, reason: invocation.reason ?? null };
      if (invocation.withdraw) {
        withdrawRuleAlias(ctx.db, input, { actor });
        print(`Withdrew the alias: ${invocation.rule} and ${invocation.aliasOf} are two rules again for findings sorted from now on.`);
      } else {
        recordRuleAlias(ctx.db, input, { actor });
        print(
          `Recorded: ${invocation.scanner}'s ${invocation.rule} is ${invocation.aliasOf} under a new id. Findings sorted from now on follow it; merge issues already split by the rename.`,
        );
      }
      return 0;
    }
    case "appsec-rematch": {
      const pass = await runRematchPass(scanContext(), { trigger: "cli", scope: "all" });
      if (pass.sboms.length === 0) print("No SBOMs at any watched tip or tag yet: run `gitlib appsec scan` first.");
      else print(`Matched ${plural(pass.runs.length, "SBOM")} of ${pass.sboms.length} again.`);
      for (const failure of pass.failed) print(`${digest(failure.sbom)}: ${failure.error}`);
      if (pass.notAttempted.length > 0) print(`Not tried, the scan runner stopped answering: ${plural(pass.notAttempted.length, "SBOM")}.`);
      return pass.outcome === "ok" ? 0 : 1;
    }
    case "appsec-cve": {
      const id = invocation.id.trim();
      if (!ADVISORY_ID.test(id)) throw new GitLibError(`${JSON.stringify(invocation.id)} is not an advisory id. Give one such as CVE-2021-23337 or GHSA-35jh-r3h4-6jhm.`);
      // "Since when" reads the clones' git history; scanning first finds clones that moved.
      app.refresh();
      const exposure = cveExposure(ctx, id, invocation.asOf === undefined ? {} : { asOf: isoTime(invocation.asOf) });
      print(invocation.json ? renderJson(exposureToDict(exposure)) : renderExposure(exposure));
      return 0;
    }
    case "appsec-release-report": {
      const report = releaseReport(ctx, resolveWatchedCopy(ctx, invocation.repo), invocation.tag);
      if (!report) {
        throw new GitLibError(`gitlib has no release ${invocation.tag} of ${invocation.repo}. \`gitlib appsec releases ${invocation.repo}\` lists the tags it has seen.`);
      }
      print(invocation.json ? renderJson(releaseReportToDict(report)) : renderReleaseReport(report));
      return 0;
    }
    case "appsec-sbom": {
      const { view, packages } = readCommitSbom(ctx, invocation.repo, invocation.ref ?? "tip", invocation.image ?? null);
      print(invocation.json ? renderJson(commitSbomToDict(view, packages)) : renderCommitSbom(view, packages, invocation.image ?? null));
      return view.sbom || invocation.image ? 0 : 1;
    }
    case "appsec-sbom-diff": {
      const diff = readSbomDiff(ctx, invocation.repo, invocation.from, invocation.to);
      print(invocation.json ? renderJson(diff) : renderSbomDiff(diff));
      return 0;
    }
    case "appsec-export": {
      const { output, ...request } = invocation;
      const file = makeExport(ctx, app.config.appHome, request);
      if (!output) {
        // The file itself, so it can be piped; a note would spoil it.
        print(file.text.replace(/\r?\n$/, ""));
        return 0;
      }
      const written = writeExport(file, output);
      print(`Wrote ${written} (${file.mediaType}, ${file.text.length} characters).`);
      if (file.withheld > 0) print(`${plural(file.withheld, "string")} held a secret gitlib found and ${file.withheld === 1 ? "was" : "were"} withheld whole.`);
      return 0;
    }
  }
}
