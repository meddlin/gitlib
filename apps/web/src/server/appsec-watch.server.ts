import fs from "node:fs";
import {
  clientActor,
  lastIdentitySync,
  listWatched,
  openAppsecDatabase,
  readerOf,
  syncIdentities,
  tipBehindWarning,
  watchedCopies,
  unwatchRepos,
  watchRepos,
  type ForgeClient,
  type IdentityContext,
  type LocalCopyKey,
  type SyncResult,
  type SyncTrigger,
  type WatchedRepo,
} from "@gitlib/appsec";
import type { GitLibApp } from "@gitlib/core";
import { createWebForgeClient } from "./appsec-forge.server";
import { getApp } from "./gitlib.server";

/** One watched repository, as the Security page shows it. */
export interface WatchedRepoView {
  copy: string;
  path: string;
  found: boolean;
  canScan: boolean;
  /** Why it can't be scanned, in words; null when it can. */
  problem: string | null;
  lineageRoot: string | null;
  defaultBranch: string | null;
  defaultTip: string | null;
  /** Says the scanned default-branch tip is behind other branches of the clone; null when it isn't. */
  tipWarning: string | null;
  tags: number;
  releases: number;
  forgeCopies: { remote: string; label: string; url: string | null }[];
  watchedSince: string;
}

export interface WatchedListView {
  repos: WatchedRepoView[];
  /** The newest identity sync: when it started and ended (null while running) and how it went. */
  lastSync: { startedAt: string; endedAt: string | null; outcome: string | null; errors: string[] } | null;
}

export interface WatchOutcome {
  added: string[];
  alreadyWatched: string[];
  view: WatchedListView;
}

/** A forge client for the running server; tests replace it. */
const state = ((globalThis as { __gitlibAppsecWatch?: { forge?: () => ForgeClient; syncing?: Promise<unknown> } }).__gitlibAppsecWatch ??= {});

export function setForgeClientFactory(factory: (() => ForgeClient) | undefined): void {
  state.forge = factory;
}

/** appsec.db, the scanned repositories and the forge client, for identity work and scans in this server. */
export function identityContext(app: GitLibApp): IdentityContext {
  return { app, db: openAppsecDatabase(app.config), forge: (state.forge ?? createWebForgeClient)() };
}
const context = identityContext;

/**
 * Runs `work` once no other identity sync in this server is running, so Sync now, the sync after a rescan and the one
 * each scan pass starts with never run at the same time. Each caller still runs its own sync afterwards: it wants
 * the refs as they are when it asks.
 */
async function singleFlight<T>(work: () => Promise<T>): Promise<T> {
  while (state.syncing) await state.syncing.catch(() => undefined);
  const syncing = work();
  state.syncing = syncing;
  try {
    return await syncing;
  } finally {
    if (state.syncing === syncing) state.syncing = undefined;
  }
}

/** The identity sync a scan pass runs first, through the same single-flight guard as Sync now. */
export function syncBeforeScan(app: GitLibApp, trigger: SyncTrigger, copies?: readonly LocalCopyKey[]): Promise<SyncResult> {
  return singleFlight(() => syncIdentities(context(app), { trigger, ...(copies ? { copies } : {}) }));
}

const toView = (repo: WatchedRepo): WatchedRepoView => ({
  copy: repo.copy,
  path: repo.path,
  found: repo.found,
  canScan: repo.canScan,
  problem: repo.problem,
  lineageRoot: repo.lineage?.root ?? null,
  defaultBranch: repo.lineage?.defaultBranch ?? null,
  defaultTip: repo.defaultTip?.commit ?? null,
  tipWarning: tipBehindWarning(repo),
  tags: repo.tags,
  releases: repo.releases,
  forgeCopies: repo.forgeCopies.map((forge) => ({
    remote: forge.remote,
    label: `${forge.host}/${forge.slug ?? `#${forge.repoId}`}`,
    url: forge.webUrl,
  })),
  watchedSince: repo.watchedSince,
});

export function buildWatchedView(app: GitLibApp = getApp()): WatchedListView {
  const ctx = context(app);
  const run = lastIdentitySync(ctx);
  const errors = run?.outcomeDetail && Array.isArray(run.outcomeDetail["errors"]) ? (run.outcomeDetail["errors"] as unknown[]).map(String) : [];
  return {
    repos: listWatched(ctx).map(toView),
    lastSync: run ? { startedAt: run.startedAt, endedAt: run.endedAt, outcome: run.outcome, errors } : null,
  };
}

/** Adds repos (by path) to the watched list from the repository list's bulk add, and syncs them. */
export async function watchFromWeb(paths: readonly string[], app: GitLibApp = getApp()): Promise<WatchOutcome> {
  const result = await watchRepos(context(app), paths, { actor: clientActor("web"), trigger: "web" });
  return { added: result.added.map((entry) => entry.path), alreadyWatched: result.alreadyWatched, view: buildWatchedView(app) };
}

export function unwatchFromWeb(copy: string, app: GitLibApp = getApp()): WatchedListView {
  unwatchRepos(context(app), [copy], { actor: clientActor("web") });
  return buildWatchedView(app);
}

/** Syncs every watched repo now (Sync now on the Security page), waiting for one already running to finish first. */
export async function syncFromWeb(app: GitLibApp = getApp()): Promise<WatchedListView> {
  await singleFlight(() => syncIdentities(context(app), { trigger: "web" }));
  return buildWatchedView(app);
}

/**
 * After the repository list is rescanned, syncs the watched repos in the background so a clone that moved is
 * followed. Only while appsec is on, never two at once, and a failure is logged rather than breaking the rescan.
 */
export function syncAfterRescan(app: GitLibApp = getApp()): void {
  // Nothing watched, nothing to follow: and a rescan should not be what creates appsec.db.
  if (!app.config.appsec.enabled || state.syncing || !fs.existsSync(app.config.appsecDbPath)) return;
  const syncing = (async () => {
    const ctx = context(app);
    if (watchedCopies(readerOf(ctx.db)).size === 0) return;
    await syncIdentities(ctx, { trigger: "rescan" });
  })()
    .catch((error: unknown) => console.warn("Appsec identities not synced:", error instanceof Error ? error.message : error))
    .finally(() => {
      if (state.syncing === syncing) state.syncing = undefined;
    });
  state.syncing = syncing;
}

/** Resolves once a background sync started by `syncAfterRescan`, if any, has finished. */
export async function settleAppsecSync(): Promise<void> {
  await state.syncing?.catch(() => undefined);
}
