import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatBytes,
  formatExpiry,
  monthStorage,
  nextExpiry,
  reposToShow,
  storageByRepo,
  summarizeBilling,
  totalsOf,
  type GitHubUsageReport,
  type RepoUsage,
} from "../src/lib/github-usage";
import { scanGitHubUsage } from "../src/server/github-usage.server";

const MB = 1024 ** 2;

const repo = (fullName: string, overrides: Partial<RepoUsage> = {}): RepoUsage => ({
  fullName,
  url: `https://github.com/${fullName}`,
  isPrivate: true,
  isArchived: false,
  artifacts: [],
  artifactBytes: 0,
  cacheBytes: 0,
  cacheCount: 0,
  error: null,
  ...overrides,
});

describe("usage arithmetic", () => {
  it("counts only private artifacts toward the plan and finds the repository hogging it", () => {
    const totals = totalsOf([
      repo("me/big", { artifactBytes: 900 * MB, artifacts: [{ id: 1, name: "a", sizeBytes: 900 * MB, createdAt: null, expiresAt: null, runId: 1, branch: null }] }),
      repo("me/small", { artifactBytes: 100 * MB, cacheBytes: 5 * MB }),
      repo("me/public", { isPrivate: false, artifactBytes: 2000 * MB }),
      repo("me/empty", { error: "artifacts: GitHub responded with 500." }),
    ]);
    expect(totals.privateArtifactBytes).toBe(1000 * MB);
    expect(totals.privateArtifactCount).toBe(1);
    expect(totals.publicArtifactBytes).toBe(2000 * MB);
    expect(totals.cacheBytes).toBe(5 * MB);
    expect(totals.reposWithStorage).toBe(3);
    expect(totals.errors).toBe(1);
    expect(totals.top).toEqual({ fullName: "me/big", bytes: 900 * MB, share: 0.9 });
  });

  it("has no top repository when nothing private is stored", () => {
    expect(totalsOf([repo("me/public", { isPrivate: false, artifactBytes: MB })]).top).toBeNull();
  });

  it("lists repositories holding storage or errors, biggest first", () => {
    const shown = reposToShow([
      repo("me/none"),
      repo("me/cache", { cacheBytes: 10 }),
      repo("me/big", { artifactBytes: 100 }),
      repo("me/broken", { error: "x" }),
    ]);
    expect(shown.map((entry) => entry.fullName)).toEqual(["me/big", "me/cache", "me/broken"]);
  });

  it("finds the soonest expiry", () => {
    const base = { id: 1, name: "a", sizeBytes: 1, createdAt: null, runId: null, branch: null };
    expect(
      nextExpiry([
        { ...base, expiresAt: "2027-02-01T00:00:00Z" },
        { ...base, expiresAt: null },
        { ...base, expiresAt: "2027-01-05T00:00:00Z" },
      ]),
    ).toBe("2027-01-05T00:00:00Z");
    expect(nextExpiry([])).toBeNull();
  });

  it("sums billing rows per product and SKU", () => {
    const row = { product: "actions", sku: "Actions Linux", unitType: "minutes", quantity: 10, grossAmount: 0.06, netAmount: 0 };
    expect(
      summarizeBilling([row, { ...row, quantity: 5, grossAmount: 0.03 }, { ...row, sku: "Actions storage", unitType: "GigabyteHours", quantity: 7 }]),
    ).toEqual([
      { product: "actions", sku: "Actions Linux", unitType: "minutes", quantity: 15, grossAmount: expect.closeTo(0.09), netAmount: 0 },
      { product: "actions", sku: "Actions storage", unitType: "GigabyteHours", quantity: 7, grossAmount: 0.06, netAmount: 0 },
    ]);
  });

  it("measures this month's billed storage for private repositories against the plan", () => {
    const byRepo = storageByRepo([
      { sku: "Actions storage", quantity: 300, repositoryName: "console" },
      { sku: "Actions storage", quantity: 72, repositoryName: "console" },
      { sku: "Actions storage", quantity: 26, repositoryName: "site" },
      { sku: "Actions Linux", quantity: 1000, repositoryName: "console" },
    ]);
    expect(byRepo).toEqual({ console: 372, site: 26 });
    const report: GitHubUsageReport = {
      login: "me",
      plan: "free",
      // 14 days into December (31 days, 744 hours).
      scannedAt: "2026-12-15T00:00:00.000Z",
      repos: [repo("me/console"), repo("me/site", { isPrivate: false })],
      billing: { year: 2026, month: 12, lines: [], storageGbHoursByRepo: byRepo },
    };
    const month = monthStorage(report, 512 * MB)!;
    expect(month.privateGbHours).toBe(372);
    expect(month.includedGbHours).toBe(372);
    expect(month.averageBytes).toBeCloseTo((372 / (14 * 24)) * 1024 ** 3);
    expect(monthStorage({ ...report, billing: { error: "no" } }, 512 * MB)).toBeNull();
  });

  it("formats sizes and expiries", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1.5 * MB)).toBe("1.5 MB");
    expect(formatBytes(3.2 * 1024 * MB)).toBe("3.2 GB");
    expect(formatBytes(500 * MB)).toBe("500 MB");
    const now = Date.parse("2026-12-14T12:00:00Z");
    expect(formatExpiry("2026-12-14T15:00:00Z", now)).toBe("today");
    expect(formatExpiry("2026-12-15T12:00:00Z", now)).toBe("in 1 day");
    expect(formatExpiry("2027-02-01T12:00:00Z", now)).toBe("in 49 days");
    expect(formatExpiry("2026-12-10T12:00:00Z", now)).toBe("4 days ago");
  });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const artifact = (id: number, sizeBytes: number, expired = false) => ({
  id,
  name: `build-${id}`,
  size_in_bytes: sizeBytes,
  expired,
  created_at: "2026-11-03T00:00:00Z",
  expires_at: "2027-02-01T00:00:00Z",
  workflow_run: { id: 1000 + id, head_branch: "main" },
});

/** A fake GitHub that answers by path. */
function stubGitHub(routes: Record<string, () => Response>) {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    const handler = routes[url.pathname];
    return handler ? handler() : json({ message: "Not Found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("scanGitHubUsage", () => {
  const now = () => new Date("2026-12-14T12:00:00Z");

  it("reads every owned repository's artifacts and caches, leaving out expired artifacts", async () => {
    const fetchMock = stubGitHub({
      "/user": () => json({ login: "me", plan: { name: "free" } }),
      "/user/repos": () =>
        json([
          { full_name: "me/console", html_url: "https://github.com/me/console", private: true, archived: false },
          { full_name: "me/site", html_url: "https://github.com/me/site", private: false, archived: true },
          { full_name: "me/off", html_url: "https://github.com/me/off", private: true, archived: false },
        ]),
      "/repos/me/console/actions/artifacts": () => json({ total_count: 3, artifacts: [artifact(1, 100), artifact(2, 300), artifact(3, 999, true)] }),
      "/repos/me/console/actions/cache/usage": () => json({ full_name: "me/console", active_caches_size_in_bytes: 42, active_caches_count: 2 }),
      "/repos/me/site/actions/artifacts": () => json({ total_count: 0, artifacts: [] }),
      "/repos/me/site/actions/cache/usage": () => json({ message: "boom" }, 500),
      "/users/me/settings/billing/usage": () => json({ message: "Not Found" }, 404),
    });

    const report = await scanGitHubUsage("ghp_test", now);

    expect(report.login).toBe("me");
    expect(report.plan).toBe("free");
    expect(report.scannedAt).toBe("2026-12-14T12:00:00.000Z");
    const [consoleRepo, site, off] = report.repos;
    expect(consoleRepo).toMatchObject({ fullName: "me/console", artifactBytes: 400, cacheBytes: 42, cacheCount: 2, error: null });
    // Biggest first, expired one dropped.
    expect(consoleRepo!.artifacts.map((entry) => entry.id)).toEqual([2, 1]);
    expect(consoleRepo!.artifacts[0]).toMatchObject({ runId: 1002, branch: "main", expiresAt: "2027-02-01T00:00:00Z" });
    expect(site).toMatchObject({ isPrivate: false, isArchived: true, artifactBytes: 0, error: "cache: GitHub responded with 500." });
    // Actions turned off answers 404, which is nothing stored rather than an error.
    expect(off).toMatchObject({ artifactBytes: 0, cacheBytes: 0, error: null });
    expect(report.billing).toEqual({ error: expect.stringContaining("user scope") });

    const headers = fetchMock.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer ghp_test");
    const reposUrl = fetchMock.mock.calls.map(([input]) => new URL(String(input))).find((url) => url.pathname === "/user/repos")!;
    expect(reposUrl.searchParams.get("affiliation")).toBe("owner");
  });

  it("pages through artifacts until it has them all", async () => {
    const first = Array.from({ length: 100 }, (_, index) => artifact(index + 1, 1));
    let page = 0;
    stubGitHub({
      "/user": () => json({ login: "me", plan: null }),
      "/user/repos": () => json([{ full_name: "me/a", html_url: "https://github.com/me/a", private: true, archived: false }]),
      "/repos/me/a/actions/artifacts": () => {
        page += 1;
        return json({ total_count: 101, artifacts: page === 1 ? first : [artifact(101, 1)] });
      },
      "/users/me/settings/billing/usage": () => json({ usageItems: [] }),
    });

    const report = await scanGitHubUsage("ghp_test", now);
    expect(page).toBe(2);
    expect(report.plan).toBeNull();
    expect(report.repos[0]!.artifacts).toHaveLength(101);
    expect(report.billing).toEqual({ year: 2026, month: 12, lines: [], storageGbHoursByRepo: {} });
  });

  it("sums the billing report when the token may read it", async () => {
    stubGitHub({
      "/user": () => json({ login: "me" }),
      "/user/repos": () => json([]),
      "/users/me/settings/billing/usage": () =>
        json({
          usageItems: [
            { date: "2026-12-01", product: "actions", sku: "Actions storage", quantity: 3, unitType: "GigabyteHours", pricePerUnit: 0, grossAmount: 0.1, discountAmount: 0.1, netAmount: 0, repositoryName: "me/a" },
            { date: "2026-12-02", product: "actions", sku: "Actions storage", quantity: 4, unitType: "GigabyteHours", pricePerUnit: 0, grossAmount: 0.2, discountAmount: 0.2, netAmount: 0, repositoryName: "me/b" },
          ],
        }),
    });
    const report = await scanGitHubUsage("ghp_test", now);
    expect(report.billing).toMatchObject({
      lines: [{ sku: "Actions storage", quantity: 7, grossAmount: expect.closeTo(0.3) }],
      storageGbHoursByRepo: { "me/a": 3, "me/b": 4 },
    });
  });

  it("fails when GitHub won't say who the token belongs to", async () => {
    stubGitHub({ "/user": () => json({ message: "Bad credentials" }, 401) });
    await expect(scanGitHubUsage("bad", now)).rejects.toThrow("GitHub rejected the token (401).");
  });
});
