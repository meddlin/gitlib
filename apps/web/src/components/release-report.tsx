import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { LearnedItem, ReportView } from "@gitlib/appsec";
import { Badge } from "#/components/ui/badge";
import { SeverityBadge, shortCommit, shortDigest, StateBadge, VulnerabilityLabel, VulnerablePackageList } from "#/components/appsec-findings";
import { getReleaseChoices, getReleaseReport, type ReleaseReportView, type ReleaseRepoView } from "#/server/appsec-reports";

/** "2026-03-14 09:30 UTC" from a stored time. */
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const SOURCE_TEXT = {
  manual: "set by hand",
  forge: "the forge's release",
  tag_date: "the date on the tag",
  tag_seen: "when gitlib first saw the tag",
} as const;

/** Why an approximate ship time is approximate, by its source. */
const APPROXIMATE_TEXT: Partial<Record<keyof typeof SOURCE_TEXT, string>> = {
  tag_date:
    "it is the date on the tag (its tagger date, else its commit's date), because the tag was there before gitlib watched the repository. Whoever made the tag set that date, and the release may have shipped later.",
  tag_seen: "it is when gitlib first saw the tag, which can be long after the release.",
};

/** The release reports: pick a watched repository's release, or read the report on one. */
export function ReleaseReports({ repo, tag }: { repo: string | undefined; tag: string | undefined }) {
  return repo && tag ? <ReleaseReportPage repo={repo} tag={tag} /> : <ReleasePicker repo={repo} />;
}

/** The watched repositories and their releases, newest ship time first. */
function ReleasePicker({ repo }: { repo: string | undefined }) {
  const [repos, setRepos] = useState<ReleaseRepoView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getReleaseChoices()
      .then(setRepos)
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Could not load the releases."));
  }, []);

  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  }
  if (!repos) return <p className="border-y py-6 text-center text-sm text-muted-foreground">Loading releases…</p>;
  const shown = repo ? repos.filter((item) => item.path === repo) : repos;
  if (shown.length === 0) {
    return (
      <p className="border-y py-6 text-center text-sm text-muted-foreground">
        {repo ? `${repo} is not on the watched list.` : "No repositories are watched yet."} Watch one on the{" "}
        <Link to="/security" className="underline">
          Security
        </Link>{" "}
        page.
      </p>
    );
  }
  return (
    <div className="grid gap-6" data-testid="release-picker">
      <p className="max-w-2xl text-sm text-muted-foreground">
        A release is a tag gitlib has seen in a watched clone. Its ship time is the time you set by hand, else the forge's release time, else, for a tag
        that was there before gitlib watched the repository, the date on the tag (approximate), else when gitlib first saw the tag (approximate). Set one with <code className="font-mono">gitlib appsec ship-time</code>.
      </p>
      {shown.map((item) => (
        <section key={item.copy} className="grid gap-2" aria-label={item.path}>
          <h2 className="font-mono text-sm font-semibold">{item.path}</h2>
          {item.releases.length === 0 ? (
            <p className="text-sm text-muted-foreground">No releases: gitlib records one for each tag it sees.</p>
          ) : (
            <ul className="divide-y border-y">
              {item.releases.map((release) => (
                <li key={release.tag} className="flex flex-wrap items-baseline gap-x-3 py-2 text-sm">
                  <Link to="/security/releases" search={{ repo: item.path, tag: release.tag }} className="font-medium hover:underline">
                    {release.tag}
                  </Link>
                  <span className="text-xs text-muted-foreground">
                    shipped {when(release.shippedAt)} ({SOURCE_TEXT[release.source]}
                    {release.approximate ? ", approximate" : ""})
                  </span>
                  {release.commit ? <span className="font-mono text-xs text-muted-foreground">{shortCommit(release.commit)}</span> : <span className="text-xs">tag gone</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

function ReleaseReportPage({ repo, tag }: { repo: string; tag: string }) {
  const [report, setReport] = useState<ReleaseReportView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setReport(null);
    setError(null);
    getReleaseReport({ data: { repo, tag } })
      .then((answer) => {
        if (!live) return;
        if (answer.ok) setReport(answer.report);
        else setError(answer.error);
      })
      .catch((caught: unknown) => live && setError(caught instanceof Error ? caught.message : "Could not load the report."));
    return () => {
      live = false;
    };
  }, [repo, tag]);

  const back = (
    <Link to="/security/releases" search={{ repo }} className="text-sm text-muted-foreground hover:text-foreground">
      ← Releases of {repo}
    </Link>
  );
  if (error) {
    return (
      <div className="grid gap-3">
        {back}
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      </div>
    );
  }
  if (!report) {
    return (
      <div className="grid gap-3">
        {back}
        <p className="border-y py-6 text-center text-sm text-muted-foreground">Loading the report…</p>
      </div>
    );
  }
  return (
    <div className="grid gap-8" data-testid="release-report">
      <div className="grid gap-2">
        {back}
        <h2 className="text-lg font-semibold tracking-tight">
          <span className="font-mono">{report.path}</span> {report.tag}
        </h2>
        <p className="flex flex-wrap gap-x-3 text-sm text-muted-foreground">
          <span>
            Shipped <strong className="text-foreground">{when(report.shippedAt)}</strong>: {SOURCE_TEXT[report.source]}
          </span>
          {report.commit ? <span className="font-mono">{shortCommit(report.commit)}</span> : <span>the tag's commit is unknown</span>}
          {report.firstScannedAt ? <span>first scanned {when(report.firstScannedAt)}</span> : <span>never scanned</span>}
        </p>
        {report.approximate ? (
          <p role="note" className="flex items-start gap-2 border bg-muted/40 px-3 py-2 text-sm">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              The ship time is approximate: {APPROXIMATE_TEXT[report.source]} Set the real one with{" "}
              <code className="font-mono">
                gitlib appsec ship-time {report.path} {report.tag} &lt;time&gt;
              </code>
              .
            </span>
          </p>
        ) : null}
        {report.movedTo ? (
          <p role="note" className="text-sm">
            The tag has moved since it shipped: it now points at <span className="font-mono">{shortCommit(report.movedTo)}</span>. This report is on the
            commit it pointed at then.
          </p>
        ) : null}
      </div>

      <ViewSection
        id="knew"
        title="What gitlib knew at ship time"
        explain="The commit's SBOM, its newest match run and the advisories, all as gitlib had recorded them by the ship time."
        view={report.knewAtShipTime}
        empty={
          report.knewAtShipTime.state === "not-scanned"
            ? `Not scanned by ship time.${report.firstScannedAt ? ` gitlib first scanned this commit ${when(report.firstScannedAt)}.` : ""}`
            : report.knewAtShipTime.state === "not-matched"
              ? "Scanned, but not matched against advisories by ship time."
              : undefined
        }
      />
      <ViewSection
        id="public"
        title="Publicly known at ship time"
        badge={<Badge variant="secondary">Reconstructed</Badge>}
        explain="Today's advisories for this commit, kept by their own published date. Reconstructed from the newest version of each advisory gitlib holds: an advisory whose affected versions changed after the ship time can differ from what was public then."
        view={report.publicAtShipTime}
        empty={
          report.publicAtShipTime.state === "not-scanned"
            ? "The commit has not been scanned, so this can't be worked out yet."
            : report.publicAtShipTime.state === "not-matched"
              ? "The commit has not been matched against advisories, so this can't be worked out yet."
              : undefined
        }
        footer={report.publicAtShipTime.undated > 0 ? `${report.publicAtShipTime.undated} advisories give no published date and are left out.` : undefined}
      />
      <ViewSection
        id="now"
        title="Known now"
        explain={`The commit's SBOM and its newest match run as of ${when(report.readAt)}.`}
        view={report.knownNow}
        empty={
          report.knownNow.state === "not-scanned"
            ? "The commit has not been scanned yet."
            : report.knownNow.state === "not-matched"
              ? report.matchFailedNow
                ? `Scanned, but matching its SBOM failed: ${report.matchFailedNow}`
                : "Scanned, not matched yet."
              : undefined
        }
      />
      <Learned report={report} />
    </div>
  );
}

const imageName = (image: { image: string; reference: string }) => `${image.image}${image.reference.startsWith("sha256:") ? "@" : ":"}${image.reference}`;

const IMAGE_STATE_TEXT: Record<ReportView["state"], string> = {
  "not-scanned": "no SBOM (not looked up yet, over the size limit, or its registry failed)",
  "not-matched": "not matched against advisories yet",
  vulnerable: "vulnerable",
  clean: "no known vulnerabilities",
  "clean-unchecked": "none found in the ecosystems checked",
  "no-packages": "no packages to look up",
};

function ViewSection({
  id,
  title,
  badge,
  explain,
  view,
  empty,
  footer,
}: {
  id: string;
  title: string;
  badge?: ReactNode;
  explain: string;
  view: ReportView;
  empty?: string;
  footer?: string;
}) {
  return (
    <section className="grid gap-2" aria-labelledby={`${id}-heading`} data-testid={`view-${id}`} data-state={view.state}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${id}-heading`} className="text-base font-semibold">
          {title}
        </h3>
        {badge}
        {view.state === "not-scanned" || view.state === "not-matched" ? null : (
          <StateBadge state={view.state} count={view.packages.length + view.baseImages.reduce((sum, image) => sum + image.packages.length, 0)} />
        )}
      </div>
      <p className="max-w-2xl text-xs text-muted-foreground">{explain}</p>
      {empty ? (
        <p className="border-y py-4 text-center text-sm font-medium">{empty}</p>
      ) : (
        <>
          {view.match ? (
            <p className="text-xs text-muted-foreground">
              {view.sbom ? `SBOM ${shortDigest(view.sbom.sha256)} recorded ${when(view.sbom.scannedAt)}; ` : ""}
              matched {when(view.match.recordedAt)} by {view.match.matcher.name} {view.match.matcher.version} against OSV databases{" "}
              {shortDigest(view.match.databasesSha256)}
              {view.match.unchecked.length > 0 ? `; not checked: ${view.match.unchecked.map((item) => item.ecosystem).join(", ")}` : ""}
            </p>
          ) : null}
          {view.packages.length > 0 ? <VulnerablePackageList packages={view.packages} /> : null}
          {view.baseImages.map((image) => (
            <div key={`${image.file}\u0000${image.image}`} className="grid gap-1" data-testid="report-base-image">
              <p className="text-xs">
                <span className="font-medium">Base image</span> <span className="font-mono">{imageName(image)}</span>{" "}
                <span className="text-muted-foreground">
                  ({image.file}): {IMAGE_STATE_TEXT[image.state]}
                </span>
              </p>
              {image.packages.length > 0 ? <VulnerablePackageList packages={image.packages} /> : null}
            </div>
          ))}
        </>
      )}
      {footer ? <p className="text-xs text-muted-foreground">{footer}</p> : null}
    </section>
  );
}

function LearnedList({ items, label }: { items: readonly LearnedItem[]; label: string }) {
  return (
    <ul className="divide-y border-y" aria-label={label}>
      {items.map((item) => (
        <li key={`${item.baseImage?.file ?? ""}/${item.ecosystem}/${item.name}@${item.version}/${item.vulnerability.ids[0]}`} className="grid gap-1 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:gap-4">
          <p className="truncate font-mono text-sm font-medium" title={item.purl ?? undefined}>
            {item.name} <span className="text-muted-foreground">{item.version}</span>
            {item.baseImage ? <span className="block truncate font-sans text-xs font-normal text-muted-foreground">in base image {item.baseImage.image} ({item.baseImage.file})</span> : null}
          </p>
          <div className="flex min-w-0 flex-wrap items-start gap-2">
            <SeverityBadge level={item.vulnerability.severity.level} score={item.vulnerability.severity.score} />
            <VulnerabilityLabel vulnerability={item.vulnerability} />
            {item.publicAtShipTime === true ? (
              <Badge variant="outline">Public at ship time</Badge>
            ) : item.publicAtShipTime === false ? (
              <Badge variant="outline">Published after shipping</Badge>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Learned({ report }: { report: ReleaseReportView }) {
  const { comparable, learned, noLongerReported } = report.learnedSinceShipping;
  return (
    <section className="grid gap-2" aria-labelledby="learned-heading" data-testid="view-learned">
      <h3 id="learned-heading" className="text-base font-semibold">
        Learned since shipping
      </h3>
      <p className="max-w-2xl text-xs text-muted-foreground">
        What is known now that gitlib did not know at ship time. "Public at ship time" means an advisory was already published then: gitlib had not
        matched it yet.
      </p>
      {!comparable ? (
        <p className="text-sm">
          gitlib had {report.knewAtShipTime.state === "not-scanned" ? "not scanned" : "not matched"} this commit by ship time, so everything known now was
          learned after it shipped.
        </p>
      ) : null}
      {learned.length === 0 && noLongerReported.length === 0 ? (
        <p className="border-y py-4 text-center text-sm text-muted-foreground">
          {report.knownNow.state === "not-scanned"
            ? "Nothing to compare: the commit has not been scanned."
            : report.knownNow.state === "not-matched"
              ? "Nothing to compare: the commit has not been matched against advisories yet."
              : "Nothing new since it shipped."}
        </p>
      ) : null}
      {learned.length > 0 ? <LearnedList items={learned} label="Learned since shipping" /> : null}
      {noLongerReported.length > 0 ? (
        <>
          <h4 className="text-sm font-medium">No longer reported ({noLongerReported.length})</h4>
          <p className="text-xs text-muted-foreground">Known at ship time and not now: withdrawn, or the matcher stopped reporting it.</p>
          <LearnedList items={noLongerReported} label="No longer reported" />
        </>
      ) : null}
    </section>
  );
}
