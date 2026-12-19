import { Link } from "@tanstack/react-router";
import { Play, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { RelativeTime } from "#/components/relative-time";
import { CodeText } from "#/components/watched-repos";
import { shortCommit, shortDigest, StateBadge, VulnerablePackageList } from "#/components/appsec-findings";
import { RepoIssues } from "#/components/appsec-issues";
import { RepoFindingIssues } from "#/components/appsec-finding-issues";
import { RepoSecrets } from "#/components/appsec-secrets";
import { FindingsExports, SbomCompare, SbomExportLinks } from "#/components/appsec-sbom";
import { getRepoSecurity, getSbomPackages, scanNow, type CommitScanView, type RepoSecurityView, type SbomPackagesView, type ScanAttemptView } from "#/server/appsec-scan";
import { watchRepositories } from "#/server/appsec-watch";

const POLL_MS = 3_000;

/**
 * A repository's Security tab: its dependency and code issues (open, suppressed, only in tags, gone) with their history
 * and triage, the secrets committed in its history with their rotation status, then for its default-branch tip and each
 * tag the code scan, the SBOM (packages, and the components that can't be matched), the vulnerable packages with their
 * advisories, and the match run that found them, with the OSV database snapshot it used and when. Scan now scans this
 * repository alone.
 */
export function RepoSecurity({ relativePath }: { relativePath: string }) {
  const [view, setView] = useState<RepoSecurityView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acting, setActing] = useState<"scan" | "rescan" | "watch" | null>(null);

  const load = useCallback(() => {
    getRepoSecurity({ data: { relativePath } })
      .then((loaded) => {
        setView(loaded);
        setError(null);
      })
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Could not load this repository's scans."));
  }, [relativePath]);
  useEffect(load, [load]);

  const busy = view ? view.scanning !== null || view.schedule.scanNow !== null : false;
  // Findings not yet sorted into issues are sorted in the background; look again until they are.
  const sorting = (view?.issues?.unsorted ?? 0) + (view?.codeIssues?.unsorted ?? 0) + (view?.infrastructureIssues?.unsorted ?? 0) > 0;
  useEffect(() => {
    if (!busy && !sorting) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [busy, sorting, load]);

  async function act(kind: "scan" | "rescan" | "watch") {
    setActing(kind);
    setError(null);
    try {
      const result =
        kind === "watch"
          ? await watchRepositories({ data: { paths: [relativePath] } })
          : await scanNow({ data: { copy: view?.copy ?? null, rescanTags: kind === "rescan" } });
      if (!result.ok) setError(result.error);
      load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong.");
    } finally {
      setActing(null);
    }
  }

  const errorLine = error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;

  if (!view) {
    return (
      <div className="grid gap-3 py-6" data-testid="repo-security">
        {errorLine ?? <p className="text-sm text-muted-foreground">Loading this repository's scans…</p>}
      </div>
    );
  }

  if (!view.watched) {
    return (
      <div className="grid gap-3 py-6" data-testid="repo-security">
        <p className="text-sm text-muted-foreground">
          This repository isn't on the{" "}
          <Link to="/security" className="underline">
            watched list
          </Link>
          , so it isn't scanned. Watch it to scan its default-branch tip and tags.
        </p>
        <div>
          <Button type="button" variant="outline" size="sm" disabled={acting !== null} onClick={() => void act("watch")}>
            {acting === "watch" ? "Watching…" : "Watch for security"}
          </Button>
        </div>
        {errorLine}
      </div>
    );
  }

  const [tip, ...rest] = view.commits;
  const tipIsBranch = tip?.refs.some((ref) => ref.kind === "branch") ?? false;
  const tags = tipIsBranch ? rest : view.commits;
  return (
    <div className="grid gap-6 py-4" data-testid="repo-security">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-xl text-sm text-muted-foreground">
          {view.scanning ? (
            <>
              {view.scanning.by} is scanning it (started <RelativeTime iso={view.scanning.since} />
              ).
            </>
          ) : (
            <>
              Scanned every {view.schedule.intervalHours} hours from a clean copy of each commit (never the working folder), and re-matched against new
              advisories daily.
            </>
          )}
        </p>
        <div className="flex flex-wrap items-center gap-1">
          <Button type="button" variant="outline" size="sm" disabled={busy || acting !== null || !view.canScan} onClick={() => void act("scan")}>
            <Play className="size-3.5" aria-hidden />
            {busy ? "Scanning…" : acting === "scan" ? "Starting…" : "Scan now"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || acting !== null || !view.canScan}
            onClick={() => void act("rescan")}
            title="Scan now, and also scan again every tag whose scan was made with older scanners or rules than the scan runner has now. The default-branch tip is rescanned after an upgrade on its own."
          >
            {acting === "rescan" ? "Starting…" : "Rescan tags"}
          </Button>
        </div>
      </div>
      {errorLine}
      {view.problem ? (
        <p role="status" className="inline-flex items-start gap-2 border bg-muted/40 px-3 py-2 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            <CodeText text={view.problem} />
          </span>
        </p>
      ) : null}
      {view.tipWarning ? (
        <p role="status" className="inline-flex items-start gap-2 border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-sm" data-testid="tip-behind">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {view.tipWarning} Fetch that remote, or push the commits, and gitlib follows the newest remote default branch on its next sync.
          </span>
        </p>
      ) : null}

      {view.issues ? <RepoIssues view={view.issues} copy={view.copy} tipState={tip && tipIsBranch ? tip.state : null} onChanged={load} /> : null}
      {view.codeIssues ? <RepoFindingIssues view={view.codeIssues} copy={view.copy} onChanged={load} /> : null}
      {view.infrastructureIssues ? <RepoFindingIssues view={view.infrastructureIssues} copy={view.copy} onChanged={load} /> : null}

      {view.secrets ? <RepoSecrets view={view.secrets} copy={view.copy} onChanged={load} /> : null}

      {view.commits.length > 0 ? (
        <h3 className="-mb-3 text-base font-semibold" id="scans-heading">
          Scans
        </h3>
      ) : null}
      {view.commits.length === 0 ? (
        <p className="border-y py-6 text-center text-sm text-muted-foreground">No default branch or tags recorded yet. Sync it on the Security page.</p>
      ) : null}
      {tip && tipIsBranch ? <CommitSection commit={tip} repo={view.path} open /> : null}
      {tags.length > 0 ? (
        <section className="grid gap-2" aria-labelledby="tags-heading">
          <h3 id="tags-heading" className="text-sm font-semibold">
            {tipIsBranch && tip!.refs.some((ref) => ref.kind === "tag") ? "Other tags" : "Tags"} (
            {tags.reduce((sum, commit) => sum + commit.refs.filter((ref) => ref.kind === "tag").length, 0)})
          </h3>
          <div className="divide-y border-y">
            {tags.map((commit) => (
              <CommitSection key={commit.commit} commit={commit} repo={view.path} />
            ))}
          </div>
        </section>
      ) : null}
      <SbomCompare relativePath={view.path} />
      <FindingsExports repo={view.path} />
      <p className="text-sm">
        <Link to="/security/releases" search={{ repo: view.path }} className="underline">
          Release reports
        </Link>
        <span className="text-muted-foreground">: for each tag, what gitlib knew when it shipped and what is known now.</span>
      </p>
      <Attempts attempts={view.attempts} />
    </div>
  );
}

/** One commit (the tip, or a tag): a summary line, and when opened its SBOM, match run and vulnerable packages. */
function CommitSection({ commit, repo, open = false }: { commit: CommitScanView; repo: string; open?: boolean }) {
  const names = commit.refs.map((ref) => ref.name);
  const summary = (
    <span className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-sm font-medium">{names.join(", ")}</span>
      <span className="font-mono text-xs text-muted-foreground">{shortCommit(commit.commit)}</span>
      <StateBadge state={commit.state} count={commit.packages.length} />
    </span>
  );
  if (open) {
    return (
      <section className="grid gap-3" aria-label={`Default branch ${names.join(", ")}`} data-testid="tip-commit">
        <h3 className="text-sm font-semibold">Default branch</h3>
        {summary}
        <CommitDetails commit={commit} repo={repo} />
      </section>
    );
  }
  return (
    <details className="group py-2" data-testid="tag-commit">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">{summary}</summary>
      <div className="mt-3 grid gap-3 pl-2">
        <CommitDetails commit={commit} repo={repo} />
      </div>
    </details>
  );
}

function CommitDetails({ commit, repo }: { commit: CommitScanView; repo: string }) {
  const { sbom, match } = commit;
  return (
    <div className="grid gap-3 text-sm">
      {!sbom ? (
        <p className="text-muted-foreground">
          {commit.state === "scan-failed" && commit.lastAttempt ? (
            <span className="text-destructive">
              The last scan failed <RelativeTime iso={commit.lastAttempt.endedAt ?? commit.lastAttempt.startedAt} />: {commit.lastAttempt.reason}
            </span>
          ) : commit.state === "scanning" ? (
            "Being scanned now."
          ) : (
            "Not scanned yet. The next scheduled scan or Scan now will make its SBOM."
          )}
        </p>
      ) : (
        <SbomLine sbom={sbom} repo={repo} commit={commit.commit} />
      )}

      {sbom && !match ? (
        <p className="text-muted-foreground">
          {commit.matchFailure ? (
            <span className="text-destructive">
              Matching failed <RelativeTime iso={commit.matchFailure.at} />: {commit.matchFailure.error}
            </span>
          ) : (
            "Not matched against the advisory databases yet."
          )}
        </p>
      ) : null}

      {match ? (
        <div className="grid gap-1" data-testid="match-run">
          <p className="text-xs text-muted-foreground">
            Matched <RelativeTime iso={match.recordedAt} /> by {match.matcher} against OSV database{" "}
            <span className="font-mono" title={match.databasesSha256}>
              {shortDigest(match.databasesSha256)}
            </span>
            .
          </p>
          {match.databases.length > 0 ? (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">Snapshots used ({match.databases.length})</summary>
              <ul className="mt-1 grid gap-0.5 pl-4">
                {match.databases.map((db) => (
                  <li key={db.ecosystem}>
                    {db.ecosystem}: <span className="font-mono">{shortDigest(db.sha256)}</span>, downloaded <RelativeTime iso={db.downloadedAt} />
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {commit.matchFailure ? (
            <p className="text-xs text-destructive">
              A later match failed <RelativeTime iso={commit.matchFailure.at} />: {commit.matchFailure.error}
            </p>
          ) : null}
        </div>
      ) : null}

      {match && match.unchecked.length > 0 ? (
        <p role="status" className="inline-flex items-start gap-2 border border-amber-500/50 bg-amber-500/5 px-3 py-2 text-xs" data-testid="unchecked">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>
            Not checked: {match.unchecked.map((item) => `${item.ecosystem} (${item.reason})`).join(", ")}. Their packages were not looked up, so this
            says nothing either way about them.
          </span>
        </p>
      ) : null}

      <FindingScanLine what="Code" scan={commit.code} failure={commit.codeFailure} />
      <FindingScanLine what="Configuration" scan={commit.infrastructure} failure={commit.infrastructureFailure} />
      <BaseImages commit={commit} repo={repo} />

      {commit.packages.length > 0 ? <VulnerablePackageList packages={commit.packages} /> : null}
      {match && commit.packages.length === 0 && commit.state === "clean" ? (
        <p className="text-xs text-muted-foreground">No known vulnerabilities in any of its packages, as of this match.</p>
      ) : null}
    </div>
  );
}

/** The commit's newest code (or infrastructure) scan: how many findings, by what, or why there is none. */
function FindingScanLine({ what, scan, failure }: { what: string; scan: CommitScanView["code"]; failure: CommitScanView["codeFailure"] }) {
  if (!scan && !failure) return <p className="text-xs text-muted-foreground">{what} not scanned yet.</p>;
  return (
    <div className="grid gap-0.5 text-xs" data-testid={`${what.toLowerCase()}-scan`}>
      {scan ? (
        <p className="text-muted-foreground">
          {what} scanned <RelativeTime iso={scan.recordedAt} /> by {scan.tools}
          {scan.rules ? ` with ${scan.rules}` : ""}: {scan.findings ?? "?"} {scan.findings === 1 ? "finding" : "findings"}
          {scan.errors > 0 ? `; ${scan.errors} ${scan.errors === 1 ? "file" : "files"} it could not read or parse` : ""}
          {scan.renames ? `; ${scan.renames} renamed ${scan.renames === 1 ? "file" : "files"} followed` : ""}.
        </p>
      ) : null}
      {failure ? (
        <p className="text-destructive">
          {scan ? `A later ${what.toLowerCase()} scan failed` : `The ${what.toLowerCase()} scan failed`} <RelativeTime iso={failure.at} />: {failure.error}
        </p>
      ) : null}
    </div>
  );
}

const IMAGE_STATE_TEXT: Record<string, string> = { ok: "resolved", "too-large": "over the size limit, not pulled", failed: "could not be resolved" };

/** The base images the commit's Dockerfiles name: what each resolved to, and whether it has an SBOM. */
function BaseImages({ commit, repo }: { commit: CommitScanView; repo: string }) {
  if (commit.images.length === 0 && commit.unresolvedImages.length === 0) return null;
  return (
    <div className="grid gap-1 text-xs" data-testid="base-images">
      <p className="font-medium">Base images ({commit.images.length})</p>
      <ul className="grid gap-1">
        {commit.images.map((image) => (
          <li key={`${image.file}:${image.line}`} className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-mono break-all">{image.name}</span>
            <span className="text-muted-foreground">
              in {image.file}:{image.line}
              {image.final ? "" : " (build stage)"}
            </span>
            <span className={image.state === "failed" ? "text-destructive" : "text-muted-foreground"}>
              {image.state === null ? "not resolved yet" : IMAGE_STATE_TEXT[image.state]}
              {image.digest ? (
                <>
                  {" "}
                  to <span className="font-mono">{shortDigest(image.digest.replace(/^sha256:/, ""))}</span> ({image.platform}
                  {image.sizeBytes !== null ? `, ${Math.round(image.sizeBytes / 1_048_576)} MB` : ""})
                </>
              ) : null}
              {image.error ? `: ${image.error}` : ""}
            </span>
            {image.sbom && image.digest ? <SbomLine sbom={image.sbom} repo={repo} commit={commit.commit} image={image.digest} /> : null}
          </li>
        ))}
        {commit.unresolvedImages.map((image) => (
          <li key={`${image.file}:${image.line}`} className="text-muted-foreground">
            {image.file}:{image.line}: {image.reason}
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground">Vulnerabilities in base images are listed with the dependency issues, under the Dockerfile and image.</p>
    </div>
  );
}

/**
 * An SBOM, a commit's or (with `image`) one of its base images': what it holds, its packages on demand, and downloads.
 */
function SbomLine({
  sbom,
  repo,
  commit,
  image,
}: {
  sbom: Pick<NonNullable<CommitScanView["sbom"]>, "sha256" | "recordedAt"> & Partial<NonNullable<CommitScanView["sbom"]>>;
  repo: string;
  commit: string;
  image?: string;
}) {
  const [packages, setPackages] = useState<SbomPackagesView | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggle() {
    setOpen(!open);
    if (!packages && !open) {
      getSbomPackages({ data: { sha256: sbom.sha256 } }).then(setPackages, () => setError("Could not load the SBOM's packages."));
    }
  }

  return (
    <div className="grid w-full gap-1" data-testid={image ? "image-sbom" : "sbom"}>
      <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        {sbom.components !== undefined && sbom.unmatchable !== undefined && sbom.projects !== undefined ? (
          <span>
            SBOM <span className="font-mono">{shortDigest(sbom.sha256)}</span>: {sbom.components - sbom.unmatchable - sbom.projects}{" "}
            {sbom.components - sbom.unmatchable - sbom.projects === 1 ? "package" : "packages"}
            {sbom.unmatchable > 0 ? `, ${sbom.unmatchable} that can't be matched` : ""}
            {sbom.projects > 0 ? `, ${sbom.projects} of the repository's own` : ""}. Made by {sbom.generator} <RelativeTime iso={sbom.recordedAt} />.
          </span>
        ) : (
          <span>
            SBOM <span className="font-mono">{shortDigest(sbom.sha256)}</span>, made <RelativeTime iso={sbom.recordedAt} />.
          </span>
        )}
        <Button type="button" variant="ghost" size="xs" onClick={toggle} aria-expanded={open}>
          {open ? "Hide packages" : "Show packages"}
        </Button>
      </p>
      {open ? (
        error ? (
          <p className="text-xs text-destructive">{error}</p>
        ) : !packages ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : (
          <SbomPackages packages={packages} />
        )
      ) : null}
      <SbomExportLinks repo={repo} commit={commit} {...(image ? { image } : {})} />
    </div>
  );
}

function SbomPackages({ packages }: { packages: SbomPackagesView }) {
  return (
    <div className="grid gap-2 text-xs">
      {packages.unmatchable.length > 0 ? (
        <div className="grid gap-1">
          <p className="font-medium">Can't be matched ({packages.unmatchable.length})</p>
          <p className="text-muted-foreground">No package URL, so no advisory database can be asked about these: they are never counted as clean.</p>
          <ul className="grid gap-0.5 pl-4">
            {packages.unmatchable.map((component, index) => (
              <li key={index} className="font-mono">
                {component.name}
                {component.version ? ` ${component.version}` : ""} <span className="text-muted-foreground">{component.locations.join(", ")}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {packages.projects.length > 0 ? (
        <div className="grid gap-1">
          <p className="font-medium">The repository's own ({packages.projects.length})</p>
          <p className="text-muted-foreground">
            Lockfile roots, workspace members and packages built from a directory of the repository. Advisories name public packages, so these are not matched.
          </p>
          <ul className="grid gap-0.5 pl-4">
            {packages.projects.map((component, index) => (
              <li key={index} className="font-mono">
                {component.name}
                {component.version ? ` ${component.version}` : ""} <span className="text-muted-foreground">{component.locations.join(", ")}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="grid gap-1">
        <p className="font-medium">Packages ({packages.packages.length})</p>
        <ul className="max-h-96 overflow-y-auto border-y">
          {packages.packages.map((pkg) => (
            <li key={pkg.purl} className="flex flex-wrap gap-x-3 border-b py-0.5 last:border-b-0">
              <span className="font-mono">
                {pkg.name} <span className="text-muted-foreground">{pkg.version}</span>
              </span>
              <span className="text-muted-foreground">{pkg.ecosystem ?? "no ecosystem"}</span>
              {pkg.licenses.length > 0 ? <span className="text-muted-foreground">{pkg.licenses.join(", ")}</span> : null}
              <span className="text-muted-foreground">{pkg.locations.join(", ")}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const OUTCOME: Record<string, string> = { ok: "scanned", failed: "failed", skipped: "skipped", partial: "partly scanned" };
const SCANNER_TEXT: Record<string, string> = { sbom: "SBOM", code: "code", infrastructure: "infrastructure" };

function Attempts({ attempts }: { attempts: readonly ScanAttemptView[] }) {
  if (attempts.length === 0) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-semibold">Recent scans ({attempts.length})</summary>
      <ul className="mt-2 divide-y border-y text-xs" aria-label="Recent scans">
        {attempts.map((attempt, index) => (
          <li key={index} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
            <RelativeTime iso={attempt.endedAt ?? attempt.startedAt} />
            <Badge variant={attempt.outcome === "failed" ? "destructive" : "outline"}>{attempt.outcome ? (OUTCOME[attempt.outcome] ?? attempt.outcome) : "unfinished"}</Badge>
            {attempt.commit ? <span className="text-muted-foreground">{SCANNER_TEXT[attempt.scanner] ?? attempt.scanner}</span> : null}
            {attempt.commit ? (
              <span>
                {attempt.refs.join(", ")} <span className="font-mono text-muted-foreground">{shortCommit(attempt.commit)}</span>
              </span>
            ) : null}
            {attempt.trigger ? <span className="text-muted-foreground">{attempt.trigger === "schedule" ? "scheduled" : `Scan now (${attempt.trigger})`}</span> : null}
            {attempt.reason ? (
              <span className={attempt.outcome === "failed" ? "text-destructive" : "text-muted-foreground"}>
                <CodeText text={attempt.reason} />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
