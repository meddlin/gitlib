import "./env.server";
import { storageByRepo, summarizeBilling, type BillingLine, type GitHubUsageReport, type GitHubUsageView, type RepoUsage, type UsageArtifact } from "#/lib/github-usage";
import { githubToken } from "./github.server";

/** Pages of 100 for every listing; ten pages is a thousand repositories or artifacts per repository. */
const PER_PAGE = 100;
const MAX_PAGES = 10;
/** Repositories asked about at once: quick enough for a few hundred, gentle on GitHub's secondary rate limits. */
const CONCURRENCY = 8;

const NO_TOKEN = "Set GITLIB_GITHUB_TOKEN to see your GitHub account's usage.";
const BILLING_SCOPE =
  "Your token can't read GitHub's billing report. Give it the user scope (classic token) or the Plan read permission (fine-grained) to see minutes and storage as GitHub bills them.";

interface Answer<T> {
  status: number;
  data: T | null;
}

/** GETs a GitHub REST path. Only network failures throw; every HTTP status comes back for the caller to judge. */
async function ghGet<T>(token: string, path: string, params: Record<string, string> = {}): Promise<Answer<T>> {
  const url = new URL(`https://api.github.com${path}`);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "gitlib",
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, data: response.ok ? ((await response.json()) as T) : null };
}

function describeStatus(status: number): string {
  if (status === 401) return "GitHub rejected the token (401).";
  if (status === 403 || status === 429) return "GitHub refused (rate limit or missing permission). Try again later.";
  return `GitHub responded with ${status}.`;
}

interface GitHubRepo {
  full_name: string;
  html_url: string;
  private: boolean;
  archived: boolean;
}

interface GitHubArtifact {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  created_at: string | null;
  expires_at: string | null;
  workflow_run: { id?: number; head_branch?: string } | null;
}

/** Every repository the token's user owns: the ones whose Actions storage the personal account pays for. */
async function listOwnedRepos(token: string): Promise<GitHubRepo[]> {
  const repos: GitHubRepo[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = await ghGet<GitHubRepo[]>(token, "/user/repos", {
      affiliation: "owner",
      per_page: String(PER_PAGE),
      page: String(page),
      sort: "full_name",
    });
    if (!answer.data) throw new Error(`Could not list your repositories. ${describeStatus(answer.status)}`);
    repos.push(...answer.data);
    if (answer.data.length < PER_PAGE) break;
  }
  return repos;
}

async function readRepo(token: string, repo: GitHubRepo): Promise<RepoUsage> {
  const usage: RepoUsage = {
    fullName: repo.full_name,
    url: repo.html_url,
    isPrivate: repo.private,
    isArchived: repo.archived,
    artifacts: [],
    artifactBytes: 0,
    cacheBytes: 0,
    cacheCount: 0,
    error: null,
  };
  const problems: string[] = [];
  const base = `/repos/${repo.full_name.split("/").map(encodeURIComponent).join("/")}/actions`;

  try {
    let seen = 0;
    for (let page = 1; ; page += 1) {
      if (page > MAX_PAGES) {
        problems.push(`only the first ${MAX_PAGES * PER_PAGE} artifacts were read`);
        break;
      }
      const answer = await ghGet<{ total_count: number; artifacts: GitHubArtifact[] }>(token, `${base}/artifacts`, {
        per_page: String(PER_PAGE),
        page: String(page),
      });
      // A repository with Actions turned off has nothing stored.
      if (answer.status === 404) break;
      if (!answer.data) {
        problems.push(`artifacts: ${describeStatus(answer.status)}`);
        break;
      }
      for (const item of answer.data.artifacts) {
        if (item.expired) continue;
        const artifact: UsageArtifact = {
          id: item.id,
          name: item.name,
          sizeBytes: item.size_in_bytes,
          createdAt: item.created_at,
          expiresAt: item.expires_at,
          runId: item.workflow_run?.id ?? null,
          branch: item.workflow_run?.head_branch ?? null,
        };
        usage.artifacts.push(artifact);
        usage.artifactBytes += artifact.sizeBytes;
      }
      seen += answer.data.artifacts.length;
      if (answer.data.artifacts.length < PER_PAGE || seen >= answer.data.total_count) break;
    }
  } catch (error) {
    problems.push(`artifacts: ${error instanceof Error ? error.message : String(error)}`);
  }
  usage.artifacts.sort((a, b) => b.sizeBytes - a.sizeBytes);

  try {
    const answer = await ghGet<{ active_caches_size_in_bytes: number; active_caches_count: number }>(token, `${base}/cache/usage`);
    if (answer.data) {
      usage.cacheBytes = answer.data.active_caches_size_in_bytes;
      usage.cacheCount = answer.data.active_caches_count;
    } else if (answer.status !== 404) {
      problems.push(`cache: ${describeStatus(answer.status)}`);
    }
  } catch (error) {
    problems.push(`cache: ${error instanceof Error ? error.message : String(error)}`);
  }

  usage.error = problems.length > 0 ? problems.join("; ") : null;
  return usage;
}

/** Runs `work` over `items`, at most `limit` at a time, keeping the input order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

interface BillingItem {
  product: string;
  sku: string;
  unitType: string;
  quantity: number;
  grossAmount: number;
  netAmount: number;
  repositoryName?: string;
}

/** This month's billing report, as GitHub bills it. Needs a permission most tokens don't have, so failing is normal. */
async function readBilling(token: string, login: string, now: Date): Promise<GitHubUsageReport["billing"]> {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  try {
    const answer = await ghGet<{ usageItems?: BillingItem[] }>(token, `/users/${encodeURIComponent(login)}/settings/billing/usage`, {
      year: String(year),
      month: String(month),
    });
    if (answer.status === 403 || answer.status === 404) return { error: BILLING_SCOPE };
    if (!answer.data) return { error: `Could not read the billing report. ${describeStatus(answer.status)}` };
    const items = answer.data.usageItems ?? [];
    const lines: BillingLine[] = summarizeBilling(items);
    return { year, month, lines, storageGbHoursByRepo: storageByRepo(items) };
  } catch (error) {
    return { error: `Could not read the billing report: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Asks GitHub about every repository the token's user owns. Throws when the scan cannot start at all. */
export async function scanGitHubUsage(token: string, now: () => Date = () => new Date()): Promise<GitHubUsageReport> {
  const user = await ghGet<{ login: string; plan?: { name?: string } | null }>(token, "/user");
  if (!user.data) throw new Error(`Could not read your GitHub account. ${describeStatus(user.status)}`);
  const { login } = user.data;

  const [repos, billing] = await Promise.all([
    listOwnedRepos(token).then((owned) => mapLimited(owned, CONCURRENCY, (repo) => readRepo(token, repo))),
    readBilling(token, login, now()),
  ]);
  return { login, plan: user.data.plan?.name ?? null, scannedAt: now().toISOString(), repos, billing };
}

interface UsageState {
  report: GitHubUsageReport | null;
  error: string | null;
  scan: Promise<void> | null;
}

// Kept in memory only, on globalThis so dev-server reloads keep it: this page doesn't touch gitlib's database.
const state = ((globalThis as { __gitlibGitHubUsage?: UsageState }).__gitlibGitHubUsage ??= { report: null, error: null, scan: null });

export function usageView(): GitHubUsageView {
  return { report: state.report, scanning: state.scan !== null, error: githubToken() ? state.error : NO_TOKEN };
}

/** Starts a scan unless one is running, and waits for it. A failed scan keeps the last good report. */
export async function refreshUsage(): Promise<GitHubUsageView> {
  const token = githubToken();
  if (!token) return usageView();
  state.scan ??= scanGitHubUsage(token)
    .then((report) => {
      state.report = report;
      state.error = null;
    })
    .catch((error: unknown) => {
      state.error = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      state.scan = null;
    });
  await state.scan;
  return usageView();
}
