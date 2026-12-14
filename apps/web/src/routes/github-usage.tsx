import { Link, createFileRoute } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight, ExternalLink, Lock, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RelativeTime } from "#/components/relative-time";
import { Button } from "#/components/ui/button";
import { formatDate } from "#/lib/format";
import {
  PLAN_STORAGE,
  formatBytes,
  formatExpiry,
  monthStorage,
  nextExpiry,
  planKeyFor,
  reposToShow,
  totalsOf,
  type GitHubUsageReport,
  type GitHubUsageView,
  type PlanKey,
  type RepoUsage,
} from "#/lib/github-usage";
import { cn } from "#/lib/utils";
import { getGitHubUsage, scanGitHubUsageNow } from "#/server/github-usage";

/**
 * The account's GitHub Actions storage and billing, apart from the rest of gitlib: the root layout leaves out its nav
 * bar and chat on this page.
 */
export const Route = createFileRoute("/github-usage")({
  loader: () => getGitHubUsage(),
  head: () => ({ meta: [{ title: "GitHub usage · Gitlib" }] }),
  component: GitHubUsage,
});

const PLAN_PICK_KEY = "gitlib.githubUsage.plan";
/** How often to look again while a scan started elsewhere (another tab) is running. */
const WATCH_MS = 3_000;

function GitHubUsage() {
  const loaded = Route.useLoaderData();
  const [view, setView] = useState<GitHubUsageView>(loaded);
  const [scanning, setScanning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => setView(loaded), [loaded]);

  async function scan() {
    setScanning(true);
    setFailure(null);
    try {
      setView(await scanGitHubUsageNow());
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : "Something went wrong.");
    } finally {
      setScanning(false);
    }
  }

  // The first visit has nothing to show yet, so it asks GitHub straight away.
  const canScan = view.error === null || view.report !== null;
  useEffect(() => {
    if (started.current || view.report || view.scanning || !canScan) return;
    started.current = true;
    void scan();
  }, [view.report, view.scanning, canScan]);

  // A scan someone else started: pick up its result when it finishes.
  const watching = view.scanning && !scanning;
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => void getGitHubUsage().then(setView).catch(() => undefined), WATCH_MS);
    return () => clearInterval(timer);
  }, [watching]);

  const busy = scanning || view.scanning;
  const { report } = view;
  const error = failure ?? view.error;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex h-12 max-w-5xl items-center gap-3 px-4 sm:px-6">
          <Link
            to="/"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            Gitlib
          </Link>
          <span className="text-muted-foreground" aria-hidden>
            /
          </span>
          <span className="text-sm font-semibold tracking-tight">GitHub usage</span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-tight">GitHub usage{report ? <span className="text-muted-foreground"> · {report.login}</span> : null}</h1>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Actions artifacts and caches across every repository your account owns. Artifacts in private repositories share one storage
              pool with GitHub Packages; when it fills, every workflow that uploads an artifact fails.
            </p>
          </div>
          <Button type="button" onClick={scan} disabled={busy || !canScan}>
            <RefreshCw className={cn(busy && "animate-spin")} aria-hidden />
            {busy ? "Scanning…" : "Scan now"}
          </Button>
        </div>

        <p className="text-sm text-muted-foreground" aria-live="polite">
          {busy ? (
            "Asking GitHub about each of your repositories. This takes a little while with many repositories."
          ) : report ? (
            <>
              Scanned <RelativeTime iso={report.scannedAt} />, {report.repos.length} repositories.
            </>
          ) : null}
        </p>

        {error ? <Banner tone="error">{error}</Banner> : null}

        {report ? <Report report={report} /> : busy ? <LoadingCards /> : null}
      </main>
    </div>
  );
}

function Report({ report }: { report: GitHubUsageReport }) {
  const totals = totalsOf(report.repos);
  const shown = reposToShow(report.repos);
  const reported = planKeyFor(report.plan);
  const [picked, setPicked] = usePlanPick();
  const plan: PlanKey = reported ?? picked;
  const allowance = PLAN_STORAGE[plan].bytes;
  const share = totals.privateArtifactBytes / allowance;
  const topRepo = totals.top ? report.repos.find((repo) => repo.fullName === totals.top!.fullName) : undefined;
  const month = monthStorage(report, allowance);
  const billedByRepo = "error" in report.billing ? null : report.billing.storageGbHoursByRepo;
  const topBilled = billedByRepo
    ? Object.entries(billedByRepo)
        .filter(([name]) => report.repos.some((repo) => repo.isPrivate && repo.fullName.split("/")[1] === name))
        .toSorted((a, b) => b[1] - a[1])[0]
    : undefined;

  return (
    <>
      <section aria-labelledby="storage-heading" className="flex flex-col gap-4 rounded-xl border p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="storage-heading" className="text-lg font-medium">
            Shared storage
          </h2>
          {reported ? (
            <span className="text-sm text-muted-foreground">{PLAN_STORAGE[plan].label} includes {PLAN_STORAGE[plan].size}</span>
          ) : (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              Your plan
              <select
                value={plan}
                onChange={(event) => setPicked(event.target.value as PlanKey)}
                className="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground dark:[&>option]:bg-background"
              >
                {(Object.keys(PLAN_STORAGE) as PlanKey[]).map((key) => (
                  <option key={key} value={key}>
                    {PLAN_STORAGE[key].label} ({PLAN_STORAGE[key].size})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div>
          <p className="text-3xl font-semibold tabular-nums">
            {formatBytes(totals.privateArtifactBytes)}
            <span className="text-base font-normal text-muted-foreground">
              {" "}
              of {PLAN_STORAGE[plan].size} · {Math.round(share * 100)}%
            </span>
          </p>
          <Meter share={share} label={`Private artifact storage: ${Math.round(share * 100)}% of the plan's ${PLAN_STORAGE[plan].size}`} />
          <p className="mt-2 text-xs text-muted-foreground">
            {totals.privateArtifactCount} artifacts in private repositories, stored right now. GitHub measures the month&rsquo;s average and
            updates its own figure 6&ndash;12 hours after artifacts are added or deleted, so it can disagree with this for a while. Packages
            share the pool but aren&rsquo;t counted here.
          </p>
        </div>

        {month && "lines" in report.billing ? (
          <div className="border-t pt-4">
            <p className="text-sm font-medium">
              This month, as GitHub bills it{" "}
              <span className="font-normal text-muted-foreground">
                · {gbHours.format(month.privateGbHours)} of {gbHours.format(month.includedGbHours)} GB-hours ·{" "}
                {Math.round((month.privateGbHours / month.includedGbHours) * 100)}%
              </span>
            </p>
            <Meter
              share={month.privateGbHours / month.includedGbHours}
              label={`Storage billed this month: ${Math.round((month.privateGbHours / month.includedGbHours) * 100)}% of the month's allowance`}
            />
            <p className="mt-2 text-xs text-muted-foreground">
              GitHub charges storage by the hour, so space used earlier in the month still counts after it&rsquo;s freed. That&rsquo;s an
              average of {formatBytes(month.averageBytes)} stored since the 1st; the plan&rsquo;s {PLAN_STORAGE[plan].size} for a full month is{" "}
              {gbHours.format(month.includedGbHours)} GB-hours. It starts again from zero next month.
            </p>
          </div>
        ) : null}

        {month && topBilled && month.privateGbHours >= month.includedGbHours * 0.5 && topBilled[1] >= month.privateGbHours * 0.5 ? (
          <Banner tone="warning">
            <strong>{topBilled[0]}</strong> accounts for {Math.round((topBilled[1] / month.privateGbHours) * 100)}% of this month&rsquo;s billed
            storage ({gbHours.format(topBilled[1])} GB-hours). A shorter <code className="font-mono text-xs">retention-days</code> on its upload
            step, or deleting old artifacts there, keeps it from filling the pool again.
          </Banner>
        ) : null}

        {totals.top && topRepo && totals.top.share >= 0.5 && totals.privateArtifactBytes >= allowance * 0.5 ? (
          <Banner tone="warning">
            <strong>{totals.top.fullName}</strong> holds {Math.round(totals.top.share * 100)}% of it: {formatBytes(totals.top.bytes)} in{" "}
            {topRepo.artifacts.length} {topRepo.artifacts.length === 1 ? "artifact" : "artifacts"}
            {nextExpiry(topRepo.artifacts) ? <>, the first of which expires <InBrowser text={() => formatExpiry(nextExpiry(topRepo.artifacts)!)} /></> : null}. Deleting
            old artifacts there frees the space for every repository; a shorter <code className="font-mono text-xs">retention-days</code> on
            its upload step keeps it from filling up again.
          </Banner>
        ) : null}

        <dl className="grid gap-3 border-t pt-4 text-sm sm:grid-cols-3">
          <Stat label="Public repo artifacts" value={formatBytes(totals.publicArtifactBytes)} hint="Free; not counted against the plan." />
          <Stat label="Actions caches" value={formatBytes(totals.cacheBytes)} hint="Separate allowance of 10 GB per repository." />
          <Stat
            label="Repositories using storage"
            value={String(totals.reposWithStorage)}
            hint={`of ${report.repos.length} you own${totals.errors > 0 ? `; ${totals.errors} could not be read fully` : ""}.`}
          />
        </dl>
      </section>

      <Billing billing={report.billing} />

      <section aria-labelledby="repos-heading" className="flex flex-col gap-3">
        <div>
          <h2 id="repos-heading" className="text-lg font-medium">
            By repository
          </h2>
          <p className="text-sm text-muted-foreground">
            Largest artifact storage first. Open a repository to see its artifacts; each links to the workflow run where GitHub lets you delete
            it.
          </p>
        </div>
        {shown.length === 0 ? (
          <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">None of your repositories stores artifacts or caches.</p>
        ) : (
          <ul className="flex flex-col divide-y rounded-xl border">
            {shown.map((repo) => (
              <RepoRow key={repo.fullName} repo={repo} billedGbHours={billedByRepo ? (billedByRepo[repo.fullName.split("/")[1]!] ?? 0) : null} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function RepoRow({ repo, billedGbHours }: { repo: RepoUsage; billedGbHours: number | null }) {
  const expiry = nextExpiry(repo.artifacts);
  return (
    <li>
      <details className="group">
        <summary className="grid cursor-pointer list-none grid-cols-[1rem_1fr_auto] items-center gap-x-3 gap-y-1 px-4 py-3 outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-[1rem_1fr_7rem_7rem_8rem] [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium">{repo.fullName}</span>
            {repo.isPrivate ? <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="Private" /> : null}
            {repo.isArchived ? <span className="shrink-0 rounded border px-1 text-[0.7rem] text-muted-foreground">archived</span> : null}
            {repo.error ? <TriangleAlert className="size-3.5 shrink-0 text-amber-600" aria-label="Some numbers could not be read" /> : null}
          </span>
          <span className="text-right tabular-nums">
            <span className="font-medium">{formatBytes(repo.artifactBytes)}</span>
            <span className="block text-xs text-muted-foreground">
              {repo.artifacts.length} {repo.artifacts.length === 1 ? "artifact" : "artifacts"}
            </span>
          </span>
          <span className="text-right tabular-nums max-sm:col-start-2 max-sm:text-left max-sm:text-xs max-sm:text-muted-foreground">
            {formatBytes(repo.cacheBytes)}
            <span className="block text-xs text-muted-foreground max-sm:inline"> cache</span>
          </span>
          <span className="text-right text-xs text-muted-foreground max-sm:hidden">{expiry ? <>expires <InBrowser text={() => formatExpiry(expiry)} /></> : "—"}</span>
        </summary>
        <div className="flex flex-col gap-3 px-4 pb-4 pl-11">
          {repo.error ? <p className="text-xs text-amber-700 dark:text-amber-300">Could not read everything: {repo.error}.</p> : null}
          {repo.artifacts.length > 0 ? (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 font-normal">Artifact</th>
                  <th className="py-1 text-right font-normal">Size</th>
                  <th className="py-1 pl-4 font-normal max-sm:hidden">Created</th>
                  <th className="py-1 pl-4 font-normal">Expires</th>
                </tr>
              </thead>
              <tbody>
                {repo.artifacts.map((artifact) => (
                  <tr key={artifact.id} className="border-t">
                    <td className="py-1.5">
                      {artifact.runId ? (
                        <a
                          href={`${repo.url}/actions/runs/${artifact.runId}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
                        >
                          {artifact.name}
                          <ExternalLink className="size-3 text-muted-foreground" aria-hidden />
                        </a>
                      ) : (
                        artifact.name
                      )}
                      {artifact.branch ? <span className="ml-2 text-xs text-muted-foreground">{artifact.branch}</span> : null}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{formatBytes(artifact.sizeBytes)}</td>
                    <td className="py-1.5 pl-4 text-muted-foreground max-sm:hidden">{artifact.createdAt ? <InBrowser text={() => formatDate(artifact.createdAt!)} /> : "—"}</td>
                    <td className="py-1.5 pl-4 text-muted-foreground">{artifact.expiresAt ? <InBrowser text={() => formatExpiry(artifact.expiresAt!)} /> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {billedGbHours !== null ? (
              <span className="text-muted-foreground">
                {gbHours.format(billedGbHours)} GB-hours of storage billed this month{repo.isPrivate ? "" : " (free: public)"}
              </span>
            ) : null}
            <a href={`${repo.url}/actions`} target="_blank" rel="noreferrer" className="text-muted-foreground underline-offset-2 hover:underline">
              Actions on GitHub
            </a>
            {repo.cacheCount > 0 ? (
              <a href={`${repo.url}/actions/caches`} target="_blank" rel="noreferrer" className="text-muted-foreground underline-offset-2 hover:underline">
                {repo.cacheCount} {repo.cacheCount === 1 ? "cache entry" : "cache entries"} on GitHub
              </a>
            ) : null}
          </div>
        </div>
      </details>
    </li>
  );
}

const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const quantity = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const gbHours = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const monthName = (year: number, month: number) =>
  new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" }).format(Date.UTC(year, month - 1, 1));

function Billing({ billing }: { billing: GitHubUsageReport["billing"] }) {
  return (
    <section aria-labelledby="billing-heading" className="flex flex-col gap-3">
      <div>
        <h2 id="billing-heading" className="text-lg font-medium">
          Billed by GitHub{"lines" in billing ? <span className="font-normal text-muted-foreground"> · {monthName(billing.year, billing.month)}</span> : null}
        </h2>
        <p className="text-sm text-muted-foreground">GitHub&rsquo;s own billing report for this month: minutes, storage, and anything else it charges for.</p>
      </div>
      {"error" in billing ? (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{billing.error}</p>
      ) : billing.lines.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Nothing billed yet this month.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-normal">Product</th>
                <th className="px-4 py-2 font-normal">Item</th>
                <th className="px-4 py-2 text-right font-normal">Used</th>
                <th className="px-4 py-2 text-right font-normal">Before discounts</th>
                <th className="px-4 py-2 text-right font-normal">You pay</th>
              </tr>
            </thead>
            <tbody>
              {billing.lines.map((line) => (
                <tr key={`${line.product}/${line.sku}/${line.unitType}`} className="border-t">
                  <td className="px-4 py-2 capitalize">{line.product}</td>
                  <td className="px-4 py-2">{line.sku}</td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {quantity.format(line.quantity)} <span className="text-muted-foreground">{line.unitType}</span>
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums text-muted-foreground">{currency.format(line.grossAmount)}</td>
                  <td className="px-4 py-2 text-right font-medium tabular-nums">{currency.format(line.netAmount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/**
 * Text that depends on the browser's clock or time zone ("in 3 days", a local date). The server can't know either, so
 * it renders nothing there and fills in once the page is running in the browser.
 */
function InBrowser({ text }: { text: () => string }) {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => setValue(text()), [text]);
  return <span suppressHydrationWarning>{value ?? ""}</span>;
}

function Meter({ share, label }: { share: number; label: string }) {
  const percent = Math.min(100, Math.max(0, share * 100));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn("h-full rounded-full transition-[width]", share >= 1 ? "bg-destructive" : share >= 0.8 ? "bg-amber-500" : "bg-primary")}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-lg font-medium tabular-nums">{value}</dd>
      <dd className="text-xs text-muted-foreground">{hint}</dd>
    </div>
  );
}

function Banner({ tone, children }: { tone: "warning" | "error"; children: ReactNode }) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex items-start gap-2 rounded-lg border p-3 text-sm",
        tone === "error" ? "border-destructive/40 text-destructive" : "border-amber-500/40 text-amber-800 dark:text-amber-300",
      )}
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div>{children}</div>
    </div>
  );
}

function LoadingCards() {
  return (
    <div className="flex flex-col gap-4" aria-hidden>
      <div className="h-48 animate-pulse rounded-xl bg-muted" />
      <div className="h-24 animate-pulse rounded-xl bg-muted" />
      <div className="h-64 animate-pulse rounded-xl bg-muted" />
    </div>
  );
}

/** The plan to measure against when the token can't say; saved in this browser. */
function usePlanPick(): [PlanKey, (plan: PlanKey) => void] {
  const [plan, setPlan] = useState<PlanKey>("free");
  useEffect(() => {
    const saved = window.localStorage.getItem(PLAN_PICK_KEY);
    if (saved === "free" || saved === "pro") setPlan(saved);
  }, []);
  return [
    plan,
    (next) => {
      setPlan(next);
      window.localStorage.setItem(PLAN_PICK_KEY, next);
    },
  ];
}
