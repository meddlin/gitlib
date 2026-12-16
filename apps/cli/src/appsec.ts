import { GitLibError, type GitLibApp } from "@gitlib/core";
import {
  ADVISORY_ID,
  clientActor,
  copyScanResults,
  cveExposure,
  isoTime,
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
  type CopyScanResults,
  type IdentityContext,
  type ReleaseView,
  type ScanContext,
  type ScanEvent,
  type ScanRunner,
  type SyncResult,
  type WatchedRepo,
} from "@gitlib/appsec";
import { exposureToDict, releaseReportToDict, renderExposure, renderReleaseReport } from "./appsec-reports.js";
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
  | { name: "appsec-scan"; repo?: string }
  | { name: "appsec-results"; repo: string; json?: boolean }
  | { name: "appsec-rematch" }
  | { name: "appsec-cve"; id: string; json?: boolean; asOf?: string }
  | { name: "appsec-release-report"; repo: string; tag: string; json?: boolean };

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
};

export const isAppsecInvocation = (invocation: { name: string }): invocation is AppsecInvocation => invocation.name in APPSEC_COMMAND_WORDS;

const short = (commit: string) => commit.slice(0, 12);
const branchName = (ref: string) => ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "");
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
      return `${name}  ${parts.join("  ")}`;
    })
    .join("\n");
}

function renderReleases(releases: readonly ReleaseView[]): string {
  if (releases.length === 0) return "No releases yet: gitlib records one for each tag it sees.";
  const width = Math.max(...releases.map((release) => release.tag.length));
  const SOURCES = { manual: "set by hand", forge: "forge release", tag_seen: "first seen by gitlib (approximate)" } as const;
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
    case "match":
      return event.outcome === "failed"
        ? `  matching ${digest(event.sbom)} failed: ${event.error}`
        : `  matched ${digest(event.sbom)}: ${plural(event.results ?? 0, "finding")}${event.outcome === "partial" ? " (some ecosystems not checked)" : ""}`;
    case "skipped":
      return `${event.path}: skipped: ${event.reason}`;
    case "busy":
      return `${event.path}: not scanned: ${event.heldBy.holder.split(":").slice(0, 2).join(":")} is scanning it (since ${event.heldBy.takenAt})`;
    case "up-to-date":
      return `${event.path}: up to date (every ref's commit has an SBOM)`;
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
  for (const commit of results.commits) {
    const names = commit.refs.map((ref) => ref.name).join(", ");
    const state = commit.state === "vulnerable" ? `${plural(commit.packages.length, "vulnerable package")}` : STATE_WORDS[commit.state];
    lines.push("", `${names} @ ${short(commit.commit)}  ${state}`);
    if (commit.sbom) {
      const packages = commit.sbom.componentCount - commit.sbom.unmatchableCount;
      lines.push(
        `  SBOM ${digest(commit.sbom.sha256)}: ${plural(packages, "package")}${commit.sbom.unmatchableCount > 0 ? `, ${commit.sbom.unmatchableCount} that can't be matched` : ""}; ${commit.observation?.generator.name ?? commit.sbom.generator.name} ${commit.observation?.generator.version ?? commit.sbom.generator.version}, ${commit.observation?.recordedAt ?? commit.sbom.recordedAt}`,
      );
    } else if (commit.lastAttempt?.outcome === "failed") {
      lines.push(`  last scan failed ${commit.lastAttempt.endedAt ?? commit.lastAttempt.startedAt}: ${commit.lastAttempt.reason}`);
    }
    if (commit.match) {
      lines.push(`  matched ${commit.match.recordedAt} by ${commit.match.matcher.name} ${commit.match.matcher.version} against OSV databases ${digest(commit.match.databasesSha256)}`);
      for (const db of commit.match.databases) lines.push(`    ${db.ecosystem}: ${digest(db.sha256)}, downloaded ${db.downloadedAt}`);
      if (commit.match.unchecked.length > 0) {
        lines.push(`  not checked: ${commit.match.unchecked.map((item) => `${item.ecosystem} (${item.reason})`).join(", ")}`);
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
      const pass = await runScanPass(scanContext(), { trigger: "cli", ...(copies ? { copies } : {}), onEvent: (event) => print(scanEventLine(event)) });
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
  }
}
