import { branchesAheadOf, describeLineageProblem, GitLibError, inspectLineage, type BranchAhead, type LineageProblem, type RepoRecord } from "@gitlib/core";
import type { Actor, RecordedRun } from "../db/database.js";
import { isLocalCopyKey, newLocalCopyKey, parseForgeCopyKey, type ForgeProvider, type LocalCopyKey } from "./keys.js";
import { copyLineages, forgeCopies, localCopies, readerOf, refsOf, releaseRowsOf, remotesOf, watchedCopies, type FactReader } from "./read.js";
import { followMoves, IDENTITY_SYNC_ACTOR, syncIdentities, type IdentityContext, type SyncResult, type SyncTrigger } from "./sync.js";

/** A watch request that cannot be done as asked: an unknown repo, a worktree, a path another copy holds. */
export class AppsecWatchError extends GitLibError {}

const WATCH_SOURCE = "watched list";

/**
 * The actor for something a person did from a client. gitlib has no login yet (LAN beta), so the actor says which
 * client it came from; actors can map to accounts later (docs/appsec-identities.md, "Other identities").
 */
export const clientActor = (client: "cli" | "web"): Actor => `user:${client}`;

function requireClone(record: RepoRecord): RepoRecord {
  if (record.isWorktree) {
    throw new AppsecWatchError(`${record.relativePath} is a linked worktree. Watch the clone it belongs to instead; it has the same history.`);
  }
  return record;
}

/** The copy currently at `path`, among every copy gitlib knows (watched or not). */
function copyAtPath(read: FactReader, path: string): LocalCopyKey | null {
  for (const [copy, row] of localCopies(read)) if (row.path === path && isLocalCopyKey(copy)) return copy;
  return null;
}

/**
 * The watched copy `selector` names: its copy key, the path it was last known at (it may be gone from there), or
 * anything `gitlib list` accepts for the repo now at a watched copy's path.
 */
export function resolveWatchedCopy(ctx: IdentityContext, selector: string): LocalCopyKey {
  const read = readerOf(ctx.db);
  const watched = watchedCopies(read);
  if (isLocalCopyKey(selector) && watched.has(selector)) return selector;
  const known = localCopies(read);
  const atPath = (path: string) => [...watched.keys()].find((copy) => known.get(copy)?.path === path);
  let found = atPath(selector.replace(/\/+$/, ""));
  if (!found) {
    try {
      found = atPath(ctx.app.store.resolveRepository(selector).relativePath);
    } catch {
      found = undefined;
    }
  }
  if (!found || !isLocalCopyKey(found)) throw new AppsecWatchError(`${selector} is not on the watched list. \`gitlib appsec watch list\` shows what is.`);
  return found;
}

export interface WatchResult {
  /** Copies added to the watched list by this call. */
  added: { copy: LocalCopyKey; path: string }[];
  /** Paths that were already watched. */
  alreadyWatched: string[];
  /** The sync that recorded the added copies' identities, or null when nothing was added. */
  sync: SyncResult | null;
}

/**
 * Adds scanned repos to the watched list, as one recording, then syncs them (`syncIdentities`). A clone gitlib
 * already knows keeps its copy key; moves are followed first, so a clone that moved is not added a second time.
 */
export async function watchRepos(
  ctx: IdentityContext,
  selectors: readonly string[],
  options: { actor: Actor; trigger?: SyncTrigger },
): Promise<WatchResult> {
  const records = [...new Map(selectors.map((selector) => requireClone(ctx.app.store.resolveRepository(selector))).map((r) => [r.relativePath, r])).values()];
  followMoves(ctx);

  const { result } = ctx.db.record({ kind: "user", actor: options.actor, source: WATCH_SOURCE, detail: { action: "watch" } }, (facts) => {
    const read = readerOf(facts.db);
    const watched = watchedCopies(read);
    const outcome: Omit<WatchResult, "sync"> = { added: [], alreadyWatched: [] };
    for (const record of records) {
      let copy = copyAtPath(read, record.relativePath);
      if (copy && watched.has(copy)) {
        outcome.alreadyWatched.push(record.relativePath);
        continue;
      }
      if (!copy) {
        copy = newLocalCopyKey();
        facts.insert("local_copies", { copy, path: record.relativePath });
      }
      facts.insert("watched_copies", { copy, removed: 0 });
      outcome.added.push({ copy, path: record.relativePath });
    }
    return outcome;
  });
  const sync = result.added.length > 0 ? await syncIdentities(ctx, { copies: result.added.map((entry) => entry.copy), trigger: options.trigger ?? "watch" }) : null;
  return { ...result, sync };
}

/** Takes copies off the watched list, as one recording. Their facts stay; watching one again picks them up. */
export function unwatchRepos(ctx: IdentityContext, selectors: readonly string[], options: { actor: Actor }): { removed: { copy: LocalCopyKey; path: string }[] } {
  const copies = [...new Set(selectors.map((selector) => resolveWatchedCopy(ctx, selector)))];
  return ctx.db.record({ kind: "user", actor: options.actor, source: WATCH_SOURCE, detail: { action: "unwatch" } }, (facts) => {
    const read = readerOf(facts.db);
    const watched = watchedCopies(read);
    const known = localCopies(read);
    const removed: { copy: LocalCopyKey; path: string }[] = [];
    for (const copy of copies) {
      if (!watched.has(copy)) continue;
      facts.insert("watched_copies", { copy, removed: 1 });
      removed.push({ copy, path: known.get(copy)?.path ?? "" });
    }
    return { removed };
  }).result;
}

/**
 * Points a watched copy at where its clone is now, when gitlib could not tell on its own (two clones could have been
 * the one that moved, or it never had a lineage root). Then syncs it.
 */
export async function relinkCopy(
  ctx: IdentityContext,
  selector: string,
  repoSelector: string,
  options: { actor: Actor },
): Promise<SyncResult> {
  const copy = resolveWatchedCopy(ctx, selector);
  const record = requireClone(ctx.app.store.resolveRepository(repoSelector));
  ctx.db.record({ kind: "user", actor: options.actor, source: WATCH_SOURCE, detail: { action: "relink" } }, (facts) => {
    const read = readerOf(facts.db);
    const holder = copyAtPath(read, record.relativePath);
    if (holder && holder !== copy) {
      throw new AppsecWatchError(`${record.relativePath} is already another copy gitlib knows. Remove that one from the watched list first.`);
    }
    if (localCopies(read).get(copy)?.path !== record.relativePath) facts.insert("local_copies", { copy, path: record.relativePath });
  });
  return syncIdentities(ctx, { copies: [copy], trigger: "relink" });
}

export interface WatchedForgeCopy {
  remote: string;
  copy: string;
  provider: ForgeProvider;
  host: string;
  repoId: number;
  /** What the forge called it when gitlib last looked. */
  slug: string | null;
  webUrl: string | null;
}

export interface WatchedRepo {
  copy: LocalCopyKey;
  /** Where the clone is, or was last seen. */
  path: string;
  /** When it was (last) added to the watched list. */
  watchedSince: string;
  /** False when no scanned repo is at `path`. */
  found: boolean;
  lineage: { root: string; defaultBranch: string } | null;
  /** Why there is no lineage, when there is none and the clone was found. */
  lineageProblem: LineageProblem | null;
  /**
   * False when appsec cannot scan it: not found, or no lineage (findings are keyed by lineage, and a fact with no
   * stable key is not recorded). `problem` says why in words.
   */
  canScan: boolean;
  problem: string | null;
  defaultTip: { ref: string; commit: string } | null;
  /**
   * Branches the clone has (another remote's default branch, a local `main` or `master`) with commits the recorded
   * default-branch tip lacks: appsec scans an older tip than the clone knows of. Empty when none, or not found.
   */
  tipBehind: BranchAhead[];
  tags: number;
  releases: number;
  forgeCopies: WatchedForgeCopy[];
}

/** A ref's short name: `refs/remotes/gitlab/main` is `gitlab/main`, `refs/heads/main` is `main`. */
export const shortRefName = (ref: string): string => ref.replace(/^refs\/(?:heads|tags|remotes)\//, "");

/**
 * The warning for a scanned tip that is behind other branches of the clone, in words, or null when it isn't: e.g.
 * "The scanned tip, origin/main @ 99843fc, is behind: gitlab/main has 3 commits it lacks."
 */
export function tipBehindWarning(repo: Pick<WatchedRepo, "defaultTip" | "tipBehind">): string | null {
  if (!repo.defaultTip || repo.tipBehind.length === 0) return null;
  const ahead = repo.tipBehind.map(
    (branch) => `${branch.branch.startsWith("refs/heads/") ? "local " : ""}${shortRefName(branch.branch)} has ${branch.commits} ${branch.commits === 1 ? "commit" : "commits"}`,
  );
  return `The scanned tip, ${shortRefName(repo.defaultTip.ref)} @ ${repo.defaultTip.commit.slice(0, 7)}, is behind: ${ahead.join(", ")} it lacks.`;
}

/** Why a watched repo cannot be scanned, in words, or null when it can. */
function problemFor(repo: Pick<WatchedRepo, "found" | "lineage" | "lineageProblem" | "path">): string | null {
  if (!repo.found) {
    return `can't be scanned: not found at ${repo.path}. If it moved and gitlib could not tell where, run \`gitlib appsec watch relink ${repo.path} <new path>\`.`;
  }
  if (repo.lineage) return null;
  if (repo.lineageProblem) return `can't be scanned: ${describeLineageProblem(repo.lineageProblem)}.`;
  return "can't be scanned yet: its lineage has not been recorded. Sync it.";
}

/**
 * The watched list as recorded, with each repo's lineage, forge copies, default-branch tip, tags and releases. It
 * reads git only to say why a found repo has no lineage. Run `syncIdentities` first for an up-to-date picture.
 */
export function listWatched(ctx: IdentityContext): WatchedRepo[] {
  const read = readerOf(ctx.db);
  const known = localCopies(read);
  const lineages = copyLineages(read);
  const forges = forgeCopies(read);
  const scanned = new Map(ctx.app.loadRepositories().map((repo) => [repo.relativePath, repo]));
  const run = (command: readonly string[]) => ctx.app.system.runCommand(command);

  return [...watchedCopies(read).values()]
    .flatMap((row): WatchedRepo[] => {
      const copy = row.copy;
      const path = known.get(copy)?.path;
      if (!isLocalCopyKey(copy) || path === undefined) return [];
      const record = scanned.get(path);
      const lineageRow = lineages.get(copy);
      const lineage = lineageRow ? { root: lineageRow.lineage_root, defaultBranch: lineageRow.default_branch } : null;
      const lineageProblem = !lineage && record ? inspectLineage(record.absolutePath, run).problem : null;
      const refs = refsOf(read, copy);
      const tip = lineage ? refs.get(lineage.defaultBranch) : undefined;
      const forgeLinks = remotesOf(read, copy).flatMap((link): WatchedForgeCopy[] => {
        const key = parseForgeCopyKey(link.forge_copy);
        if (!key) return [];
        const forge = forges.get(link.forge_copy);
        return [{ remote: link.remote, copy: link.forge_copy, ...key, slug: forge?.slug ?? null, webUrl: forge?.web_url ?? null }];
      });
      const repo = {
        copy,
        path,
        watchedSince: row.recorded_at,
        found: record !== undefined,
        lineage,
        lineageProblem,
        defaultTip: tip ? { ref: tip.ref, commit: tip.commit_sha } : null,
        tipBehind: tip && record ? branchesAheadOf(record.absolutePath, run, tip.commit_sha, tip.ref) : [],
        tags: [...refs.keys()].filter((ref) => ref.startsWith("refs/tags/")).length,
        releases: new Set(releaseRowsOf(read, copy).filter((r) => r.source !== "forge").map((r) => r.tag)).size,
        forgeCopies: forgeLinks,
      };
      const problem = problemFor(repo);
      return [{ ...repo, canScan: problem === null, problem }];
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The newest identity sync, finished or not. */
export function lastIdentitySync(ctx: IdentityContext): RecordedRun | null {
  return ctx.db.listRuns({ kind: "job" }).find((run) => run.actor === IDENTITY_SYNC_ACTOR && run.source.startsWith("gitlib identities")) ?? null;
}


