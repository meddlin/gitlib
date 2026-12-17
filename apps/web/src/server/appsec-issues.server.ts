import {
  allIssuesOverview,
  clientActor,
  copyFindingIssues,
  copyIssues,
  copySecrets,
  secretOverview,
  setRotation,
  type CopySecrets,
  type RotationStatus,
  type RotationWritten,
  type SecretOverview,
  correctAliases,
  mergeIssue,
  recordStatement,
  splitIssue,
  syncIssues,
  unmergeIssue,
  withdrawAliasCorrection,
  withdrawStatement,
  type AllIssuesOverview,
  type CopyFindingIssues,
  type CopyIssues,
  type FindingKind,
  type IdentityContext,
  type StatementInput,
  type StatementWritten,
  type VexJustification,
  type VexStatus,
} from "@gitlib/appsec";
import type { GitLibApp } from "@gitlib/core";
import { identityContext } from "./appsec-watch.server";
import { getApp } from "./gitlib.server";

// Dependency issues and triage for the Security page and a repository's Security tab (E6, E7 steps 1–2). Everything
// here is reached only through server functions that refuse with 404 while appsec is off.

const actor = clientActor("web");

interface SortHolder {
  /** A background sort of unsorted findings into issues, while it runs. */
  sorting?: Promise<void>;
}

const holder = ((globalThis as { __gitlibAppsecIssues?: SortHolder }).__gitlibAppsecIssues ??= {});

/**
 * Sorts findings not yet in issues, in the background, when a page saw some (after an upgrade, or between a scan and the
 * sort at its end). One at a time per server; the page shows them on its next load.
 */
export function sortUnsortedSoon(app: GitLibApp = getApp()): void {
  if (holder.sorting || !app.config.appsec.enabled) return;
  holder.sorting = new Promise<void>((resolve) => {
    setTimeout(() => {
      try {
        syncIssues(identityContext(app).db, { trigger: "web" });
      } catch (error) {
        console.warn("Sorting findings into issues failed:", error instanceof Error ? error.message : error);
      } finally {
        holder.sorting = undefined;
        resolve();
      }
    }, 0);
  });
}

/** Resolves once a background sort, if any, has finished. */
export async function settleIssueSort(): Promise<void> {
  await holder.sorting;
}

/** A watched copy's issues, for its Security tab; starts a background sort when some findings are not sorted yet. */
export function buildCopyIssues(ctx: IdentityContext, copy: string, app: GitLibApp = getApp()): CopyIssues {
  const issues = copyIssues(ctx, copy);
  if (issues.unsorted > 0) sortUnsortedSoon(app);
  return issues;
}

/** A watched copy's code (or infrastructure) issues, for its Security tab, the same way. */
export function buildCopyFindingIssues(ctx: IdentityContext, copy: string, kind: FindingKind, app: GitLibApp = getApp()): CopyFindingIssues {
  const issues = copyFindingIssues(ctx, copy, kind);
  if (issues.unsorted > 0) sortUnsortedSoon(app);
  return issues;
}

/** The secrets committed in a watched copy's history, for its Security tab. */
export function buildCopySecrets(ctx: IdentityContext, copy: string): CopySecrets {
  return copySecrets(ctx, copy);
}

/** Secrets across the watched repositories, for the Security page. */
export function buildSecretOverview(ctx: IdentityContext): SecretOverview {
  return secretOverview(ctx);
}

/** Open issues of every kind across the watched repositories, for the Security page. */
export function buildIssueOverview(ctx: IdentityContext, app: GitLibApp = getApp()): AllIssuesOverview {
  const overview = allIssuesOverview(ctx);
  if (overview.unsorted > 0) sortUnsortedSoon(app);
  return overview;
}

export interface StatementRequest {
  issue: string;
  status: VexStatus;
  justification: VexJustification | null;
  reason: string | null;
  /** A date or time; empty for now. */
  validFrom: string | null;
  /** A date or time; empty for never. */
  validTo: string | null;
  /** A copy key, to cover that copy only; null for every copy of the repository. */
  copy: string | null;
}

/** Records an OpenVEX statement (suppression) on an issue. */
export function suppressFromWeb(request: StatementRequest, app: GitLibApp = getApp()): StatementWritten {
  const input: StatementInput = {
    status: request.status,
    justification: request.justification,
    reason: request.reason,
    validFrom: request.validFrom,
    validTo: request.validTo,
    copy: request.copy,
  };
  return recordStatement(identityContext(app).db, request.issue, input, { actor });
}

/** Withdraws the statement on an issue for its repository or one copy (unsuppress). */
export function withdrawFromWeb(request: { issue: string; copy: string | null; reason: string | null }, app: GitLibApp = getApp()) {
  return withdrawStatement(identityContext(app).db, request.issue, { actor, copy: request.copy, reason: request.reason });
}

export function mergeFromWeb(request: { issue: string; into: string; reason: string | null }, app: GitLibApp = getApp()) {
  return mergeIssue(identityContext(app).db, request.issue, request.into, { actor, reason: request.reason });
}

export function unmergeFromWeb(request: { issue: string; reason: string | null }, app: GitLibApp = getApp()) {
  return unmergeIssue(identityContext(app).db, request.issue, { actor, reason: request.reason });
}

export function splitFromWeb(request: { issue: string; advisory: string; reason: string | null }, app: GitLibApp = getApp()) {
  return splitIssue(identityContext(app).db, request.issue, request.advisory, { actor, reason: request.reason });
}

export interface RotationRequest {
  issue: string;
  status: RotationStatus;
  reason: string | null;
  /** When it happened, a date or time; empty for now. */
  at: string | null;
}

/** Sets a secret's rotation status. */
export function rotationFromWeb(request: RotationRequest, app: GitLibApp = getApp()): RotationWritten {
  return setRotation(identityContext(app).db, request.issue, { status: request.status, reason: request.reason, at: request.at }, { actor });
}

/** Records (or withdraws) a correction to the feed's aliases of two advisories. */
export function aliasFromWeb(request: { a: string; b: string; kind: "same" | "different" | "withdraw"; reason: string | null }, app: GitLibApp = getApp()): void {
  const db = identityContext(app).db;
  if (request.kind === "withdraw") withdrawAliasCorrection(db, request.a, request.b, { actor, reason: request.reason });
  else correctAliases(db, request.a, request.b, request.kind, { actor, reason: request.reason });
}
