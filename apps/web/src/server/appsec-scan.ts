import { createServerFn } from "@tanstack/react-start";
import { requireAppsec } from "./appsec.server";
import {
  attemptScan,
  buildRepoSecurity,
  buildSbomPackages,
  buildSecurityOverview,
  startScanNow,
  syncAppsecBackground,
  type RepoSecurityView,
  type SbomPackagesView,
  type SecurityOverviewView,
} from "./appsec-scan.server";

export type {
  CommitScanView,
  CoverageRowView,
  RepoSecurityView,
  SbomPackagesView,
  ScanAttemptView,
  ScheduleView,
  SecurityOverviewView,
} from "./appsec-scan.server";

// Every function here exists only while appsec is on: with it off, requireAppsec answers 404 and nothing reaches the
// scan runner. The pages' reads also start the scan schedule if nothing has yet (in development, where the boot route
// is not called).

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

/** The Security page: coverage of the watched repositories and the vulnerable packages at their default-branch tips. */
export const getSecurityOverview = createServerFn({ method: "GET" }).handler(async (): Promise<SecurityOverviewView> => {
  requireAppsec();
  syncAppsecBackground();
  return buildSecurityOverview();
});

/** A repository's Security tab, by its path as the repository list shows it. */
export const getRepoSecurity = createServerFn({ method: "GET" })
  .validator((input: { relativePath: string }): { relativePath: string } => {
    if (typeof input?.relativePath !== "string" || input.relativePath === "") throw new Error("Choose a repository.");
    return { relativePath: input.relativePath };
  })
  .handler(async ({ data }): Promise<RepoSecurityView> => {
    requireAppsec();
    syncAppsecBackground();
    return buildRepoSecurity(data.relativePath);
  });

/** The packages and unmatchable components of one stored SBOM. */
export const getSbomPackages = createServerFn({ method: "GET" })
  .validator((input: { sha256: string }): { sha256: string } => {
    if (typeof input?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256)) throw new Error("Choose an SBOM.");
    return { sha256: input.sha256 };
  })
  .handler(async ({ data }): Promise<SbomPackagesView> => {
    requireAppsec();
    return buildSbomPackages(data.sha256);
  });

/**
 * Scan now: one watched repository (by copy key) or every one. It runs in the background; the page follows it. With
 * `rescanTags`, tags scanned with older scanners or rules than the runner has now are scanned again too.
 */
export const scanNow = createServerFn({ method: "POST" })
  .validator((input: { copy: string | null; rescanTags?: boolean }): { copy: string | null; rescanTags: boolean } => {
    const copy = input?.copy ?? null;
    if (copy !== null && (typeof copy !== "string" || !copy.startsWith("local:"))) throw new Error("Choose a watched repository.");
    return { copy, rescanTags: input?.rescanTags === true };
  })
  .handler(async ({ data }): Promise<Result<{ started: true }>> => {
    requireAppsec();
    const started = attemptScan(() => startScanNow(data.copy, undefined, { rescanTags: data.rescanTags }));
    if (!started.ok) return started;
    return started.value === null ? { ok: true, started: true } : { ok: false, error: started.value };
  });
