// `gitlib appsec cve` and `gitlib appsec release-report`: the CVE exposure search (question 1) and the release report
// (question 3), as text and as JSON.

import type { CveExposure, LearnedItem, PackageSinceWhen, ReleaseReport, ReportView, VulnerablePackage } from "@gitlib/appsec";

const short = (commit: string) => commit.slice(0, 12);
const day = (iso: string) => iso.slice(0, 10);
const digest = (sha256: string) => `sha256:${sha256.slice(0, 12)}`;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function sinceWhenLine(entry: PackageSinceWhen): string | null {
  const what = `${entry.name} ${entry.version} in ${entry.manifest.replace(/^\/+/, "")}`;
  const result = entry.result;
  if (!result) return null;
  if (!result.ok) return `${what}: since when unknown, ${result.message}`;
  const found = result.sinceWhen;
  const date = found.committedAt ? day(found.committedAt) : "an unknown date";
  const subject = found.subject ? ` "${found.subject}"` : "";
  switch (found.bound) {
    case "exact":
      return `${what}: since ${date} (${short(found.commit)}${subject})`;
    case "root":
      return `${what}: since the branch's first commit, ${date} (${short(found.commit)})`;
    case "limit":
      return `${what}: at or before ${date} (${short(found.commit)}); gitlib looked back ${found.commitsChecked} commits and stopped`;
  }
}

const GAP_WORDS = {
  "not-scanned": "not scanned",
  "not-matched": "scanned, not matched against advisories",
  unchecked: "matched without a database for its ecosystem",
  "image-not-checked": "a base image was not checked",
  "cant-scan": "can't be scanned",
} as const;

/** A package as a line names it: `musl 1.2.5-r0 (base image alpine:3.20 in Dockerfile)`. */
const packageWords = (pkg: CveExposure["exposed"][number]["commits"][number]["packages"][number]): string =>
  `${pkg.name} ${pkg.version}${pkg.baseImage ? ` (base image ${pkg.baseImage.image}${pkg.baseImage.reference.startsWith("sha256:") ? "@" : ":"}${pkg.baseImage.reference} in ${pkg.baseImage.file})` : ""}`;

const TIP_WORDS = { affected: "at the default-branch tip", "not-affected": "not at the tip any more", "not-checked": "tip not checked" } as const;

/** The CVE exposure search as text. */
export function renderExposure(exposure: CveExposure): string {
  const lines: string[] = [];
  const vulnerability = exposure.vulnerability;
  if (exposure.asOf) lines.push(`As gitlib knew it at ${exposure.asOf}.`, "");
  if (!vulnerability) {
    lines.push(
      `No match run has reported an advisory with the id or alias ${exposure.query.trim()}, so none of the scanned commits is known to have it.`,
      "gitlib only holds advisories that affected a scanned commit: check the id.",
    );
  } else {
    const score = vulnerability.severity.score === null ? "" : ` (CVSS ${vulnerability.severity.score})`;
    lines.push(`${vulnerability.displayId}  ${vulnerability.severity.level}${score}${vulnerability.withdrawn ? "  withdrawn" : ""}${vulnerability.summary ? `  ${vulnerability.summary}` : ""}`);
    const others = vulnerability.ids.filter((id) => id !== vulnerability.displayId);
    const facts = [
      ...(others.length > 0 ? [`also ${others.join(", ")}`] : []),
      ...(vulnerability.published ? [`published ${day(vulnerability.published)}`] : []),
      ...(vulnerability.ecosystems.length > 0 ? [vulnerability.ecosystems.join(", ")] : []),
    ];
    if (facts.length > 0) lines.push(`  ${facts.join("; ")}`);
    lines.push("", `Affected: ${exposure.exposed.length} of ${plural(exposure.watched, "watched repository", "watched repositories")}`);
    for (const repo of exposure.exposed) {
      lines.push(`${repo.path}${repo.tip ? `  ${TIP_WORDS[repo.tip.state]}` : ""}`);
      for (const commit of repo.commits) {
        const refs = commit.refs.length > 0 ? commit.refs.map((ref) => ref.name).join(", ") : "earlier scan";
        lines.push(`  ${refs} @ ${short(commit.commit)}  ${commit.packages.map(packageWords).join(", ")}`);
      }
      for (const entry of repo.sinceWhen) {
        const line = sinceWhenLine(entry);
        if (line) lines.push(`  ${line}`);
      }
    }
  }
  if (exposure.notAffected.length > 0) lines.push("", `Not affected (every followed commit checked): ${exposure.notAffected.map((repo) => repo.path).join(", ")}`);
  if (exposure.gaps.length > 0) {
    lines.push("", "Not checked (these say nothing either way):");
    for (const gap of exposure.gaps) {
      const refs = gap.refs.length > 0 ? ` ${gap.refs.map((ref) => ref.name).join(", ")}` : "";
      const commit = gap.commit ? ` @ ${short(gap.commit)}` : "";
      lines.push(`  ${gap.path}${refs}${commit}: ${GAP_WORDS[gap.state]}${gap.detail ? ` (${gap.detail})` : ""}`);
    }
  }
  return lines.join("\n");
}

/** The CVE exposure search as JSON. */
export function exposureToDict(exposure: CveExposure): Record<string, unknown> {
  const vulnerability = exposure.vulnerability;
  return {
    query: exposure.query,
    as_of: exposure.asOf,
    vulnerability: vulnerability
      ? {
          display_id: vulnerability.displayId,
          ids: vulnerability.ids,
          severity: vulnerability.severity.level,
          score: vulnerability.severity.score,
          withdrawn: vulnerability.withdrawn,
          summary: vulnerability.summary,
          published: vulnerability.published,
          ecosystems: vulnerability.ecosystems,
          advisories: vulnerability.advisories.map((advisory) => advisory.id),
        }
      : null,
    watched: exposure.watched,
    affected: exposure.exposed.map((repo) => ({
      copy: repo.copy,
      path: repo.path,
      lineage_root: repo.lineageRoot,
      tip: repo.tip ? { commit: repo.tip.commit, ref: repo.tip.ref.ref, state: repo.tip.state } : null,
      commits: repo.commits.map((commit) => ({
        commit: commit.commit,
        refs: commit.refs.map((ref) => ref.ref),
        sbom: commit.sbom,
        matched_at: commit.matchedAt,
        packages: commit.packages.map((pkg) => ({
          ecosystem: pkg.ecosystem,
          name: pkg.name,
          version: pkg.version,
          purl: pkg.purl,
          manifests: pkg.manifests,
          advisories: pkg.advisories,
          base_image: pkg.baseImage,
        })),
      })),
      since_when: repo.sinceWhen.map((entry) => ({
        ecosystem: entry.ecosystem,
        name: entry.name,
        version: entry.version,
        manifest: entry.manifest,
        from: entry.from,
        ...(entry.result === null
          ? { known: false }
          : entry.result.ok
            ? {
                known: true,
                commit: entry.result.sinceWhen.commit,
                committed_at: entry.result.sinceWhen.committedAt,
                subject: entry.result.sinceWhen.subject,
                bound: entry.result.sinceWhen.bound,
                commits_checked: entry.result.sinceWhen.commitsChecked,
              }
            : { known: false, problem: entry.result.problem, message: entry.result.message }),
      })),
    })),
    not_affected: exposure.notAffected.map((repo) => ({ copy: repo.copy, path: repo.path, commits: repo.commits })),
    not_checked: exposure.gaps.map((gap) => ({ copy: gap.copy, path: gap.path, commit: gap.commit, refs: gap.refs.map((ref) => ref.ref), state: gap.state, detail: gap.detail })),
  };
}

const SOURCE_WORDS = {
  manual: "set by hand",
  forge: "the forge's release",
  tag_date: "the date on the tag, which was there before gitlib watched the repo",
  tag_seen: "when gitlib first saw the tag",
} as const;

function packageLines(packages: readonly VulnerablePackage[]): string[] {
  return packages.flatMap((pkg) =>
    pkg.vulnerabilities.map((vulnerability) => {
      const others = vulnerability.advisories.map((advisory) => advisory.id).filter((id) => id !== vulnerability.displayId);
      return `  ${vulnerability.severity.level.padEnd(8)}  ${pkg.name} ${pkg.version} (${pkg.ecosystem})  ${vulnerability.displayId}${others.length > 0 ? ` (${others.join(", ")})` : ""}`;
    }),
  );
}

const vulnerabilities = (packages: readonly VulnerablePackage[]) => packages.reduce((sum, pkg) => sum + pkg.vulnerabilities.length, 0);
const count = (view: ReportView) => vulnerabilities(view.packages) + view.baseImages.reduce((sum, image) => sum + vulnerabilities(image.packages), 0);

const IMAGE_STATE_WORDS: Record<ReportView["state"], string> = {
  "not-scanned": "no SBOM (not looked up, over the size limit, or the registry failed)",
  "not-matched": "not matched against advisories",
  vulnerable: "vulnerable",
  clean: "no known vulnerabilities",
  "clean-unchecked": "none found in the ecosystems checked",
  "no-packages": "no packages to look up",
};

/** A view's base images: each one's state, then its vulnerable packages. */
function imageLines(view: ReportView): string[] {
  return view.baseImages.flatMap((image) => [
    `  base image ${image.image}${image.reference.startsWith("sha256:") ? "@" : ":"}${image.reference} (${image.file}): ${
      image.state === "vulnerable" ? plural(vulnerabilities(image.packages), "vulnerability", "vulnerabilities") : IMAGE_STATE_WORDS[image.state]
    }`,
    ...packageLines(image.packages).map((line) => `  ${line}`),
  ]);
}

function viewLines(title: string, view: ReportView, notScanned: string): string[] {
  switch (view.state) {
    case "not-scanned":
      return [`${title}: ${notScanned}`];
    case "not-matched":
      return [`${title}: scanned, not matched against advisories`];
    case "clean":
      return [`${title}: no known vulnerabilities`, ...imageLines(view)];
    case "clean-unchecked": {
      const unchecked = view.match?.unchecked.map((item) => item.ecosystem) ?? [];
      return [`${title}: none found in what was checked${unchecked.length > 0 ? ` (not checked: ${unchecked.join(", ")})` : ""}`, ...imageLines(view)];
    }
    case "no-packages":
      return [`${title}: no packages to look up`, ...imageLines(view)];
    case "vulnerable":
      return [`${title}: ${plural(count(view), "vulnerability", "vulnerabilities")}`, ...packageLines(view.packages), ...imageLines(view)];
  }
}

function learnedLine(item: LearnedItem): string {
  const when = item.publicAtShipTime === true ? "  public at ship time" : item.publicAtShipTime === false ? "  published after shipping" : "";
  const where = item.baseImage ? `  in base image ${item.baseImage.image} (${item.baseImage.file})` : "";
  return `  ${item.vulnerability.severity.level.padEnd(8)}  ${item.name} ${item.version} (${item.ecosystem})  ${item.vulnerability.displayId}${where}${when}`;
}

/** The release report as text. */
export function renderReleaseReport(report: ReleaseReport): string {
  const lines = [`${report.path} ${report.tag}${report.commit ? ` @ ${short(report.commit)}` : ""}`];
  lines.push(`Shipped ${report.shippedAt}: ${SOURCE_WORDS[report.source]}${report.approximate ? " (approximate)" : ""}.`);
  if (report.approximate) lines.push(`  Set the real ship time with \`gitlib appsec ship-time ${report.path} ${report.tag} <time>\`.`);
  if (report.movedTo) lines.push(`The tag has moved since: it now points at ${short(report.movedTo)}. This report is on the commit it pointed at when it shipped.`);
  lines.push(report.firstScannedAt ? `First scanned ${report.firstScannedAt}.` : "Never scanned.");
  if (report.knewAtShipTime.match) {
    lines.push(`At ship time: matched ${report.knewAtShipTime.match.recordedAt} against OSV databases ${digest(report.knewAtShipTime.match.databasesSha256)}.`);
  }
  lines.push(
    "",
    ...viewLines("What gitlib knew at ship time", report.knewAtShipTime, "not scanned by ship time"),
    "",
    ...viewLines("Publicly known at ship time (reconstructed from today's advisories by their published dates)", report.publicAtShipTime, "not scanned yet"),
    ...(report.publicAtShipTime.undated > 0 ? [`  ${plural(report.publicAtShipTime.undated, "advisory gives", "advisories give")} no published date and ${report.publicAtShipTime.undated === 1 ? "is" : "are"} left out.`] : []),
    "",
    ...viewLines(`Known now (${report.readAt})`, report.knownNow, "not scanned yet"),
    "",
  );
  const { comparable, learned, noLongerReported } = report.learnedSinceShipping;
  // With no match run now there is nothing to compare, which is not the same as nothing learned.
  const unknownNow =
    report.knownNow.state === "not-scanned"
      ? "not known: the commit has not been scanned"
      : report.knownNow.state === "not-matched"
        ? report.matchFailedNow
          ? `not known: matching the commit's SBOM failed (${report.matchFailedNow})`
          : "not known: the commit has not been matched against advisories yet"
        : null;
  lines.push(`Learned since shipping: ${unknownNow ?? (learned.length === 0 && noLongerReported.length === 0 ? "nothing" : plural(learned.length, "vulnerability", "vulnerabilities"))}`);
  if (!comparable) lines.push(`  gitlib had ${report.knewAtShipTime.state === "not-scanned" ? "not scanned" : "not matched"} this commit by ship time, so all of it was learned after.`);
  lines.push(...learned.map(learnedLine));
  if (noLongerReported.length > 0) lines.push("No longer reported (withdrawn, or the matcher stopped reporting it):", ...noLongerReported.map(learnedLine));
  return lines.join("\n");
}

function viewToDict(view: ReportView): Record<string, unknown> {
  return {
    state: view.state,
    sbom: view.sbom ? { sha256: view.sbom.sha256, scanned_at: view.sbom.scannedAt, generator: view.sbom.generator } : null,
    match: view.match
      ? { recorded_at: view.match.recordedAt, matcher: view.match.matcher, databases_sha256: view.match.databasesSha256, unchecked: view.match.unchecked, complete: view.match.complete }
      : null,
    vulnerable_packages: packagesToDict(view.packages),
    base_images: view.baseImages.map((image) => ({
      file: image.file,
      image: image.image,
      reference: image.reference,
      digest: image.digest,
      state: image.state,
      vulnerable_packages: packagesToDict(image.packages),
    })),
  };
}

function packagesToDict(packages: readonly VulnerablePackage[]): Record<string, unknown>[] {
  return packages.map((pkg) => ({
    ecosystem: pkg.ecosystem,
    name: pkg.name,
    version: pkg.version,
    purl: pkg.purl,
    vulnerabilities: pkg.vulnerabilities.map((vulnerability) => ({ display_id: vulnerability.displayId, ids: vulnerability.ids, severity: vulnerability.severity.level })),
  }));
}

const learnedToDict = (item: LearnedItem) => ({
  ecosystem: item.ecosystem,
  name: item.name,
  version: item.version,
  display_id: item.vulnerability.displayId,
  ids: item.vulnerability.ids,
  severity: item.vulnerability.severity.level,
  base_image: item.baseImage,
  public_at_ship_time: item.publicAtShipTime,
});

/** The release report as JSON. */
export function releaseReportToDict(report: ReleaseReport): Record<string, unknown> {
  return {
    copy: report.copy,
    path: report.path,
    tag: report.tag,
    commit: report.commit,
    moved_to: report.movedTo,
    shipped_at: report.shippedAt,
    source: report.source,
    approximate: report.approximate,
    first_scanned_at: report.firstScannedAt,
    read_at: report.readAt,
    knew_at_ship_time: viewToDict(report.knewAtShipTime),
    public_at_ship_time: { ...viewToDict(report.publicAtShipTime), reconstructed: true, undated: report.publicAtShipTime.undated },
    known_now: viewToDict(report.knownNow),
    learned_since_shipping: {
      comparable: report.learnedSinceShipping.comparable,
      learned: report.learnedSinceShipping.learned.map(learnedToDict),
      no_longer_reported: report.learnedSinceShipping.noLongerReported.map(learnedToDict),
    },
  };
}
