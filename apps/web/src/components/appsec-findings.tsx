import type { CommitState, PackageVulnerability, SeverityLevel, VulnerablePackage } from "@gitlib/appsec";
import { cn } from "#/lib/utils";

// Shared by the Security page and a repository's Security tab: how severities, commit states and vulnerable packages
// look. Types only from @gitlib/appsec, so nothing of it is bundled for the browser.

export const SEVERITY_ORDER: readonly SeverityLevel[] = ["critical", "high", "medium", "low", "none", "unknown"];

const SEVERITY_LABEL: Record<SeverityLevel, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "None",
  unknown: "Unknown",
};

const SEVERITY_STYLE: Record<SeverityLevel, string> = {
  critical: "border-red-700/40 bg-red-700/10 text-red-800 dark:text-red-300",
  high: "border-orange-600/40 bg-orange-600/10 text-orange-800 dark:text-orange-300",
  medium: "border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300",
  low: "border-sky-600/40 bg-sky-600/10 text-sky-800 dark:text-sky-300",
  none: "border-border text-muted-foreground",
  unknown: "border-border text-muted-foreground",
};

export const severityLabel = (level: SeverityLevel) => SEVERITY_LABEL[level];

export function SeverityBadge({ level, score }: { level: SeverityLevel; score?: number | null }) {
  return (
    <span
      className={cn("inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap", SEVERITY_STYLE[level])}
      title={score != null ? `CVSS base score ${score}` : level === "unknown" ? "No severity the advisory gives could be read" : undefined}
    >
      {SEVERITY_LABEL[level]}
    </span>
  );
}

/**
 * What a commit's state means, in words. "No known vulnerabilities" only for `clean`: the matcher said so and checked
 * every ecosystem. Anything less says what it is.
 */
export const STATE_TEXT: Record<CommitState, string> = {
  scanning: "Scanning…",
  "not-scanned": "Not scanned yet",
  "scan-failed": "Scan failed",
  "not-matched": "SBOM made, not matched yet",
  "match-failed": "SBOM made, matching failed",
  vulnerable: "Vulnerable packages",
  clean: "No known vulnerabilities",
  "clean-unchecked": "None found in the ecosystems checked",
  "no-packages": "No packages to look up",
};

const STATE_STYLE: Record<CommitState, string> = {
  scanning: "border-border text-muted-foreground",
  "not-scanned": "border-border text-muted-foreground",
  "scan-failed": "border-destructive/50 text-destructive",
  "not-matched": "border-border text-muted-foreground",
  "match-failed": "border-destructive/50 text-destructive",
  vulnerable: "border-orange-600/40 bg-orange-600/10 text-orange-800 dark:text-orange-300",
  clean: "border-emerald-600/40 bg-emerald-600/10 text-emerald-800 dark:text-emerald-300",
  "clean-unchecked": "border-amber-500/50 text-amber-800 dark:text-amber-300",
  "no-packages": "border-border text-muted-foreground",
};

export function StateBadge({ state, count }: { state: CommitState; count?: number }) {
  const text = state === "vulnerable" && count !== undefined ? `${count} vulnerable ${count === 1 ? "package" : "packages"}` : STATE_TEXT[state];
  return (
    <span className={cn("inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap", STATE_STYLE[state])} data-state={state}>
      {text}
    </span>
  );
}

/** OSV's page for an advisory id (CVE, GHSA, PYSEC, …). */
export const advisoryUrl = (id: string) => `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;

export function VulnerabilityLabel({ vulnerability }: { vulnerability: PackageVulnerability }) {
  const others = vulnerability.advisories.map((advisory) => advisory.id).filter((id) => id !== vulnerability.displayId);
  return (
    <span className="min-w-0">
      <a href={advisoryUrl(vulnerability.displayId)} target="_blank" rel="noreferrer" className="font-mono text-xs font-medium hover:underline">
        {vulnerability.displayId}
      </a>
      {others.length > 0 ? <span className="font-mono text-xs text-muted-foreground"> ({others.join(", ")})</span> : null}
      {vulnerability.withdrawn ? <span className="text-xs text-muted-foreground"> withdrawn</span> : null}
      {vulnerability.summary ? <span className="block text-xs text-muted-foreground">{vulnerability.summary}</span> : null}
    </span>
  );
}

/** A commit's vulnerable packages, most severe first, each with its vulnerabilities and the advisories that name them. */
export function VulnerablePackageList({ packages }: { packages: readonly VulnerablePackage[] }) {
  return (
    <ul className="divide-y border-y" aria-label="Vulnerable packages">
      {packages.map((pkg) => (
        <li key={`${pkg.ecosystem}/${pkg.name}@${pkg.version}`} className="grid gap-1.5 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:gap-4">
          <div className="min-w-0">
            <p className="truncate font-mono text-sm font-medium" title={pkg.purl ?? undefined}>
              {pkg.name} <span className="text-muted-foreground">{pkg.version}</span>
            </p>
            <p className="text-xs text-muted-foreground">{pkg.ecosystem}</p>
          </div>
          <ul className="grid gap-1.5">
            {pkg.vulnerabilities.map((vulnerability) => (
              <li key={vulnerability.ids[0]} className="flex items-start gap-2">
                <SeverityBadge level={vulnerability.severity.level} score={vulnerability.severity.score} />
                <VulnerabilityLabel vulnerability={vulnerability} />
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

/** "sha256:1a2b3c4d5e6f" for a digest. */
export const shortDigest = (sha256: string) => `sha256:${sha256.slice(0, 12)}`;
export const shortCommit = (commit: string) => commit.slice(0, 12);
