import { Link } from "@tanstack/react-router";
import { Play, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { RelativeTime } from "#/components/relative-time";
import { CodeText } from "#/components/watched-repos";
import { SEVERITY_ORDER, SeverityBadge, severityLabel, shortCommit, StateBadge, VulnerabilityLabel } from "#/components/appsec-findings";
import { getSecurityOverview, scanNow, type CoverageRowView, type ScheduleView, type SecurityOverviewView } from "#/server/appsec-scan";

/** While anything is scanning, the page looks again this often. */
const POLL_MS = 3_000;

const isBusy = (schedule: ScheduleView, coverage: readonly CoverageRowView[]) =>
  schedule.scanNow !== null || schedule.running !== null || coverage.some((row) => row.scanning !== null);

/**
 * The Security page's findings: the vulnerable packages at every watched repository's default-branch tip, by
 * severity, the ecosystems that could not be checked, and coverage (when each repository was last scanned, what
 * failed, what can't be scanned). Loaded after the page renders; while a scan runs it refreshes itself.
 */
export function SecurityOverview() {
  const [view, setView] = useState<SecurityOverviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const load = useCallback(() => {
    getSecurityOverview()
      .then((loaded) => {
        setView(loaded);
        setError(null);
      })
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Could not load what scans found."));
  }, []);
  useEffect(load, [load]);

  const busy = view ? isBusy(view.schedule, view.coverage) : false;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [busy, load]);

  async function startScan() {
    setStarting(true);
    setError(null);
    try {
      const result = await scanNow({ data: { copy: null } });
      if (!result.ok) setError(result.error);
      load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the scan.");
    } finally {
      setStarting(false);
    }
  }

  if (!view) {
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p className="border-y py-6 text-center text-sm text-muted-foreground" data-testid="security-overview">
        Loading what scans found…
      </p>
    );
  }

  return (
    <div className="grid gap-8" data-testid="security-overview">
      <ScheduleLine schedule={view.schedule} watched={view.coverage.length} busy={busy} starting={starting} onScan={() => void startScan()} />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <VulnerablePackages view={view} />
      <Coverage rows={view.coverage} />
    </div>
  );
}

function ScheduleLine({ schedule, watched, busy, starting, onScan }: { schedule: ScheduleView; watched: number; busy: boolean; starting: boolean; onScan: () => void }) {
  const last = schedule.lastPass;
  return (
    <section className="grid gap-2" aria-label="Scan schedule">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-xl text-sm text-muted-foreground">
          Each watched repository's default-branch tip and tags are scanned every {schedule.intervalHours} hours and when you press Scan now; SBOMs
          are matched against new advisories every day.{" "}
          {last ? (
            <>
              Last scan <RelativeTime iso={last.endedAt ?? last.startedAt} />
              {last.endedAt === null ? " (running)" : last.outcome === "partial" ? ", with failures" : last.outcome === "failed" ? ", failed" : ""}.
            </>
          ) : watched > 0 ? (
            "Nothing scanned yet."
          ) : null}
          {schedule.nextPassAt ? (
            <>
              {" "}
              Next <RelativeTime iso={schedule.nextPassAt} />.
            </>
          ) : null}
          {schedule.lastRematch?.endedAt ? (
            <>
              {" "}
              Last re-match <RelativeTime iso={schedule.lastRematch.endedAt} />.
            </>
          ) : null}
        </p>
        <Button type="button" variant="outline" size="sm" disabled={busy || starting || watched === 0} onClick={onScan}>
          <Play className="size-3.5" aria-hidden />
          {busy ? "Scanning…" : starting ? "Starting…" : "Scan now"}
        </Button>
      </div>
      {schedule.lastError || last?.stopped ? (
        <p role="status" className="inline-flex items-start gap-2 border bg-muted/40 px-3 py-2 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {schedule.lastError ?? last?.stopped} Check the scan runner under{" "}
            <Link to="/settings" className="underline">
              Settings
            </Link>
            .
          </span>
        </p>
      ) : null}
      {!schedule.active ? <p className="text-xs text-muted-foreground">The scan schedule is not running in this server yet.</p> : null}
    </section>
  );
}

function VulnerablePackages({ view }: { view: SecurityOverviewView }) {
  const scannedTips = view.coverage.filter((row) => row.tip && row.tip.state !== "not-scanned" && row.tip.state !== "scan-failed").length;
  const notCovered = view.coverage.filter((row) => row.tip?.state !== "clean" && row.tip?.state !== "vulnerable");
  return (
    <section className="grid gap-3" aria-labelledby="vulnerable-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id="vulnerable-heading" className="text-lg font-semibold tracking-tight">
            Vulnerable packages
          </h2>
          <p className="text-sm text-muted-foreground">
            At each watched repository's default-branch tip. Tags are on each repository's Security tab. One vulnerability can have several advisory ids
            (CVE, GHSA, …); it is shown once, by its CVE when it has one.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5" aria-label="By severity">
          {SEVERITY_ORDER.filter((level) => view.bySeverity[level] > 0).map((level) => (
            <span key={level} className="inline-flex items-center gap-1 text-xs">
              <SeverityBadge level={level} /> {view.bySeverity[level]}
            </span>
          ))}
        </div>
      </div>

      {view.unchecked.length > 0 ? (
        <div role="status" className="grid gap-1 border border-amber-500/50 bg-amber-500/5 px-3 py-2 text-sm" data-testid="unchecked-ecosystems">
          <p className="inline-flex items-start gap-2 font-medium">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            Not checked: the scan runner had no advisory database for these, so their packages were not looked up.
          </p>
          <ul className="ml-6 list-disc text-xs">
            {view.unchecked.map((item) => (
              <li key={item.ecosystem}>
                <span className="font-medium">{item.ecosystem}</span> ({item.reasons.join("; ")}) in {item.repos.map((repo) => repo.path).join(", ")}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {view.packages.length === 0 ? (
        <p className="border-y py-6 text-center text-sm text-muted-foreground">
          {scannedTips === 0
            ? "Nothing has been scanned and matched yet."
            : notCovered.length === 0
              ? "No known vulnerabilities at any watched default-branch tip."
              : `No vulnerable packages found so far. ${notCovered.length} of ${view.coverage.length} ${view.coverage.length === 1 ? "repository is" : "repositories are"} not fully checked: see Coverage.`}
        </p>
      ) : (
        <div className="grid gap-4">
          {SEVERITY_ORDER.filter((level) => view.bySeverity[level] > 0).map((level) => (
            <div key={level} className="grid gap-1">
              <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {severityLabel(level)} ({view.bySeverity[level]})
              </h3>
              <ul className="divide-y border-y" aria-label={`${severityLabel(level)} severity`}>
                {view.packages
                  .filter((item) => item.vulnerability.severity.level === level)
                  .map((item) => (
                    <li
                      key={`${item.ecosystem}/${item.name}@${item.version}/${item.vulnerability.ids[0]}`}
                      className="grid gap-1 py-2 sm:grid-cols-[14rem_minmax(0,1fr)_12rem] sm:gap-4"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-mono text-sm font-medium" title={item.purl ?? undefined}>
                          {item.name} <span className="text-muted-foreground">{item.version}</span>
                        </p>
                        <p className="text-xs text-muted-foreground">{item.ecosystem}</p>
                      </div>
                      <div className="flex min-w-0 items-start gap-2">
                        <SeverityBadge level={item.vulnerability.severity.level} score={item.vulnerability.severity.score} />
                        <VulnerabilityLabel vulnerability={item.vulnerability} />
                      </div>
                      <p className="flex flex-wrap gap-x-2 text-xs">
                        {item.repos.map((repo) => (
                          <Link key={repo.copy} to="/repos/$" params={{ _splat: repo.path }} search={{ tab: "security" }} className="font-mono hover:underline">
                            {repo.path}
                          </Link>
                        ))}
                      </p>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

const STATUS_BADGE: Record<CoverageRowView["status"], { text: string; variant: "secondary" | "destructive" | "outline" }> = {
  "cant-scan": { text: "Can't be scanned", variant: "secondary" },
  scanning: { text: "Scanning…", variant: "outline" },
  "not-scanned": { text: "Not scanned yet", variant: "outline" },
  failed: { text: "Scan failed", variant: "destructive" },
  scanned: { text: "Scanned", variant: "outline" },
};

function Coverage({ rows }: { rows: readonly CoverageRowView[] }) {
  return (
    <section className="grid gap-3" aria-labelledby="coverage-heading">
      <div>
        <h2 id="coverage-heading" className="text-lg font-semibold tracking-tight">
          Coverage
        </h2>
        <p className="text-sm text-muted-foreground">What has been scanned, what failed, and what can't be scanned. Not scanned is not the same as clean.</p>
      </div>
      {rows.length === 0 ? (
        <p className="border-y py-6 text-center text-sm text-muted-foreground">No repositories are watched yet.</p>
      ) : (
        <ul className="divide-y border-y" aria-label="Coverage" data-testid="coverage-list">
          {rows.map((row) => (
            <CoverageRow key={row.copy} row={row} />
          ))}
        </ul>
      )}
    </section>
  );
}

function CoverageRow({ row }: { row: CoverageRowView }) {
  const status = STATUS_BADGE[row.status];
  return (
    <li className="grid gap-1 py-3" data-status={row.status}>
      <p className="flex flex-wrap items-center gap-2">
        {row.found ? (
          <Link to="/repos/$" params={{ _splat: row.path }} search={{ tab: "security" }} className="font-mono font-medium hover:underline">
            {row.path}
          </Link>
        ) : (
          <span className="font-mono font-medium">{row.path}</span>
        )}
        <Badge variant={status.variant}>{status.text}</Badge>
        {row.tip && row.status !== "cant-scan" && !["not-scanned", "scan-failed", "scanning"].includes(row.tip.state) ? (
          <StateBadge state={row.tip.state} count={row.tip.vulnerable} />
        ) : null}
      </p>
      {row.reason ? (
        <p className="text-xs text-muted-foreground">
          <CodeText text={row.reason} />
        </p>
      ) : null}
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {row.tip ? (
          <span>
            {row.tip.name} @ <span className="font-mono">{shortCommit(row.tip.commit)}</span>
          </span>
        ) : null}
        {row.tags.total > 0 ? (
          <span>
            {row.tags.scanned} of {row.tags.total} {row.tags.total === 1 ? "tag" : "tags"} scanned
            {row.tags.vulnerable > 0 ? `, ${row.tags.vulnerable} vulnerable` : ""}
            {row.tags.failed > 0 ? `, ${row.tags.failed} failed` : ""}
          </span>
        ) : null}
        {row.tip && row.tip.unchecked.length > 0 ? <span>not checked: {row.tip.unchecked.join(", ")}</span> : null}
        {row.scanning ? (
          <span>
            {row.scanning.by} started <RelativeTime iso={row.scanning.since} />
          </span>
        ) : row.lastAttempt ? (
          <span>
            last attempt <RelativeTime iso={row.lastAttempt.endedAt ?? row.lastAttempt.startedAt} />
          </span>
        ) : null}
      </p>
      {row.lastFailure && row.status !== "cant-scan" ? (
        <p className="text-xs text-destructive">
          {row.lastFailure.commit ? `${row.lastFailure.refs.join(", ") || shortCommit(row.lastFailure.commit)}: ` : ""}
          {row.lastFailure.reason ?? "failed"}
        </p>
      ) : null}
    </li>
  );
}
