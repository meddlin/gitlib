/**
 * Types and arithmetic for the GitHub usage page. Kept apart from the rest of gitlib: it is about the account's
 * Actions storage quota, not about any repository gitlib catalogs.
 */

/** One stored Actions artifact (expired ones are left out: they no longer take space). */
export interface UsageArtifact {
  id: number;
  name: string;
  sizeBytes: number;
  createdAt: string | null;
  expiresAt: string | null;
  /** The workflow run that uploaded it, for a link to the run page (where GitHub lets you delete it). */
  runId: number | null;
  branch: string | null;
}

export interface RepoUsage {
  /** `owner/repo`. */
  fullName: string;
  url: string;
  isPrivate: boolean;
  isArchived: boolean;
  artifacts: UsageArtifact[];
  artifactBytes: number;
  /** Actions cache: a separate 10 GB per-repository allowance that does not count toward the account's storage. */
  cacheBytes: number;
  cacheCount: number;
  /** Why some of this repository's numbers could not be read; null when everything was. */
  error: string | null;
}

/** One line of GitHub's own billing report for the month, summed over days and repositories. */
export interface BillingLine {
  product: string;
  sku: string;
  unitType: string;
  quantity: number;
  grossAmount: number;
  netAmount: number;
}

export interface GitHubUsageReport {
  login: string;
  /** The plan's name as GitHub gives it (`free`, `pro`, …), or null when the token cannot read it. */
  plan: string | null;
  scannedAt: string;
  repos: RepoUsage[];
  /** GitHub's billing report for the current month, or why it could not be read. */
  billing: BillingReport | { error: string };
}

export interface BillingReport {
  year: number;
  month: number;
  lines: BillingLine[];
  /** "Actions storage" GB-hours billed so far this month, by repository name (GitHub gives the name without the owner). */
  storageGbHoursByRepo: Record<string, number>;
}

export interface GitHubUsageView {
  /** Null before the first scan. */
  report: GitHubUsageReport | null;
  /** A scan is running in this server right now. */
  scanning: boolean;
  /** Why the page cannot scan (no token), or why the last scan failed. */
  error: string | null;
}

/** Plans GitHub publishes allowances for, on personal accounts. */
export type PlanKey = "free" | "pro";

const GIB = 1024 ** 3;

/**
 * Included storage for Actions artifacts and GitHub Packages (one shared pool), per GitHub's billing docs. GitHub
 * counts storage in binary units. Public repositories' artifacts are free and do not use the pool.
 */
export const PLAN_STORAGE: Record<PlanKey, { label: string; bytes: number; size: string }> = {
  // GitHub's "500 MB" is half a binary GB: 0.5 GB × 744 hours = 372 GB-hours in a 31-day month.
  free: { label: "GitHub Free", bytes: 0.5 * GIB, size: "500 MB" },
  pro: { label: "GitHub Pro", bytes: 1 * GIB, size: "1 GB" },
};

/** The allowance to measure against: the plan the token reports when it is one we know, else the user's pick. */
export function planKeyFor(plan: string | null): PlanKey | null {
  const key = plan?.toLowerCase();
  return key === "free" || key === "pro" ? key : null;
}

export interface UsageTotals {
  /** Artifacts in private repositories: what draws on the plan's storage. */
  privateArtifactBytes: number;
  privateArtifactCount: number;
  /** Artifacts in public repositories: free, shown so they aren't mistaken for the problem. */
  publicArtifactBytes: number;
  cacheBytes: number;
  /** Repositories holding at least one artifact or cache entry. */
  reposWithStorage: number;
  /** The repository with the most private artifact storage, and its share of the total. */
  top: { fullName: string; bytes: number; share: number } | null;
  /** Repositories some numbers could not be read for. */
  errors: number;
}

export function totalsOf(repos: readonly RepoUsage[]): UsageTotals {
  let privateArtifactBytes = 0;
  let privateArtifactCount = 0;
  let publicArtifactBytes = 0;
  let cacheBytes = 0;
  let reposWithStorage = 0;
  let errors = 0;
  let top: RepoUsage | null = null;
  for (const repo of repos) {
    if (repo.isPrivate) {
      privateArtifactBytes += repo.artifactBytes;
      privateArtifactCount += repo.artifacts.length;
      if (repo.artifactBytes > 0 && (!top || repo.artifactBytes > top.artifactBytes)) top = repo;
    } else {
      publicArtifactBytes += repo.artifactBytes;
    }
    cacheBytes += repo.cacheBytes;
    if (repo.artifactBytes > 0 || repo.cacheBytes > 0) reposWithStorage += 1;
    if (repo.error) errors += 1;
  }
  return {
    privateArtifactBytes,
    privateArtifactCount,
    publicArtifactBytes,
    cacheBytes,
    reposWithStorage,
    top: top ? { fullName: top.fullName, bytes: top.artifactBytes, share: top.artifactBytes / privateArtifactBytes } : null,
    errors,
  };
}

/** Repositories worth listing (holding storage, or failed to read), biggest artifact storage first, then cache. */
export function reposToShow(repos: readonly RepoUsage[]): RepoUsage[] {
  return repos
    .filter((repo) => repo.artifactBytes > 0 || repo.cacheBytes > 0 || repo.error)
    .toSorted((a, b) => b.artifactBytes - a.artifactBytes || b.cacheBytes - a.cacheBytes || a.fullName.localeCompare(b.fullName));
}

/** The artifact that expires soonest, i.e. when this repository's storage first starts shrinking on its own. */
export function nextExpiry(artifacts: readonly UsageArtifact[]): string | null {
  let soonest: string | null = null;
  for (const artifact of artifacts) {
    if (artifact.expiresAt && (!soonest || Date.parse(artifact.expiresAt) < Date.parse(soonest))) soonest = artifact.expiresAt;
  }
  return soonest;
}

/** Sums the billing report's daily, per-repository rows into one line per product and SKU. */
export function summarizeBilling(
  items: readonly { product: string; sku: string; unitType: string; quantity: number; grossAmount: number; netAmount: number }[],
): BillingLine[] {
  const byKey = new Map<string, BillingLine>();
  for (const item of items) {
    const key = `${item.product}\u0000${item.sku}\u0000${item.unitType}`;
    const line = byKey.get(key) ?? { product: item.product, sku: item.sku, unitType: item.unitType, quantity: 0, grossAmount: 0, netAmount: 0 };
    line.quantity += Number(item.quantity) || 0;
    line.grossAmount += Number(item.grossAmount) || 0;
    line.netAmount += Number(item.netAmount) || 0;
    byKey.set(key, line);
  }
  return [...byKey.values()].toSorted((a, b) => a.product.localeCompare(b.product) || a.sku.localeCompare(b.sku));
}

/** The SKU GitHub bills artifact storage under, in GB-hours. */
export const STORAGE_SKU = "Actions storage";

/** "Actions storage" GB-hours by repository name, from the billing report's rows. */
export function storageByRepo(items: readonly { sku: string; quantity: number; repositoryName?: string }[]): Record<string, number> {
  const byRepo: Record<string, number> = {};
  for (const item of items) {
    if (item.sku !== STORAGE_SKU) continue;
    const name = item.repositoryName || "(no repository)";
    byRepo[name] = (byRepo[name] ?? 0) + (Number(item.quantity) || 0);
  }
  return byRepo;
}

export interface MonthStorage {
  /** GB-hours billed this month for private repositories (and any GitHub names that match no public one). */
  privateGbHours: number;
  /** The plan's allowance for the whole month in GB-hours: GitHub divides GB-hours by the month's hours. */
  includedGbHours: number;
  /** The average stored so far this month, in bytes. */
  averageBytes: number;
}

/**
 * This month's billed artifact storage against the plan, from GitHub's billing report. GitHub accrues storage every
 * hour, so a month can use up its allowance even after the space is freed. Public repositories' storage is free, so it
 * is left out; repositories are matched by name, since that is all the report gives.
 */
export function monthStorage(report: GitHubUsageReport, allowanceBytes: number): MonthStorage | null {
  if ("error" in report.billing) return null;
  const { year, month, storageGbHoursByRepo } = report.billing;
  const publicNames = new Set(report.repos.filter((repo) => !repo.isPrivate).map((repo) => repo.fullName.split("/")[1]));
  let privateGbHours = 0;
  for (const [name, gbHours] of Object.entries(storageGbHoursByRepo ?? {})) {
    if (!publicNames.has(name)) privateGbHours += gbHours;
  }
  const monthStart = Date.UTC(year, month - 1, 1);
  const hoursInMonth = (Date.UTC(year, month, 1) - monthStart) / 3_600_000;
  const hoursElapsed = Math.min(hoursInMonth, Math.max(1, (Date.parse(report.scannedAt) - monthStart) / 3_600_000));
  return {
    privateGbHours,
    includedGbHours: (allowanceBytes / 1024 ** 3) * hoursInMonth,
    averageBytes: (privateGbHours / hoursElapsed) * 1024 ** 3,
  };
}

/** "0 B", "812 KB", "3.2 GB": binary units, as GitHub bills storage, with the labels GitHub uses. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "in 3 days", "today", "2 days ago" for an expiry date. */
export function formatExpiry(iso: string, now: number = Date.now()): string {
  const days = Math.round((Date.parse(iso) - now) / 86_400_000);
  if (!Number.isFinite(days)) return "";
  if (days === 0) return "today";
  if (days > 0) return days === 1 ? "in 1 day" : `in ${days} days`;
  return days === -1 ? "1 day ago" : `${-days} days ago`;
}
