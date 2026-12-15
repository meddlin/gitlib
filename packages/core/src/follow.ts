import type { RepoRecord } from "./models.js";

/**
 * Following a repository across moves, shared by planning (planning repos) and appsec (local copies): anything
 * gitlib keeps about a clone by its path, and wants to keep when the clone moves.
 *
 * A repo that is no longer at its path is matched to a scanned repo with the same lineage root, but only when the
 * match is certain. Forks and second clones share a lineage root, so when more than one repo could be the one that
 * moved, or one repo could be more than one lost repo, nothing is moved and the person is asked instead.
 */

/** One repo gitlib follows that was not found at its path. */
export interface LostRepo<T> {
  /** The caller's own record of it (a planning repo, an appsec copy); handed back with its match. */
  item: T;
  /** Its lineage root (see `lineageRoot`), or null when it never had one. */
  root: string | null;
  /**
   * Planning only: a root commit recorded before lineage roots (the lowest root reachable from HEAD), used when
   * `root` is null. See `matchMovedRepos` for why it is matched more carefully.
   */
  legacyRoot?: string | null;
}

/** A lost repo and the scanned repo it certainly moved to. */
export interface MovedRepo<T> {
  item: T;
  repo: RepoRecord;
}

export interface FollowDeps {
  /** A scanned repo's lineage root, or null. Called at most once per candidate. */
  rootOf(record: RepoRecord): string | null;
  /** Whether a scanned repo holds `commit` at all; anything short of a clear "no" should be true (see `hasCommit`). */
  holdsCommit(record: RepoRecord, commit: string): boolean;
}

/**
 * Where each lost repo went, for those whose new place is certain. The candidates are the scanned repos that are not
 * linked worktrees and whose path nobody claims (`claimed`: every path the caller still keeps something under,
 * including put-away ones, so a repo that moved is never handed one of them). A lost repo moves when exactly one
 * candidate has its root and no other lost repo could be that candidate. Every other lost repo is left out of the
 * result, for the person to relink.
 *
 * A legacy root (planning's, from before lineage roots) may instead be the root of an unrelated history the repo
 * had merged in, in which case the one candidate with that lineage root is a clone of that other history. So when
 * one candidate matches a legacy root, every other candidate holding that commit at all counts as a match too,
 * which leaves the choice to the person rather than attaching the repo to the wrong clone.
 */
export function matchMovedRepos<T>(
  lost: readonly LostRepo<T>[],
  repositories: readonly RepoRecord[],
  claimed: ReadonlySet<string>,
  deps: FollowDeps,
): MovedRepo<T>[] {
  if (lost.length === 0) return [];
  const candidates = repositories.filter((record) => !record.isWorktree && !claimed.has(record.relativePath));
  const byRoot = new Map<string, RepoRecord[]>();
  for (const record of candidates) {
    const root = deps.rootOf(record);
    if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), record]);
  }

  const legacyMatches = (legacyRoot: string): RepoRecord[] => {
    const matches = [...(byRoot.get(legacyRoot) ?? [])];
    if (matches.length !== 1) return matches;
    const holders = candidates.filter((record) => record !== matches[0] && deps.holdsCommit(record, legacyRoot));
    return [...matches, ...holders];
  };

  // Every repo each lost repo could be.
  const options = lost.map((entry) => ({
    entry,
    matches:
      entry.root !== null
        ? (byRoot.get(entry.root) ?? [])
        : entry.legacyRoot
          ? legacyMatches(entry.legacyRoot)
          : [],
  }));

  const moved: MovedRepo<T>[] = [];
  for (const { entry, matches } of options) {
    const match = matches.length === 1 ? matches[0]! : null;
    if (!match || options.filter((other) => other.matches.includes(match)).length !== 1) continue;
    moved.push({ item: entry.item, repo: match });
  }
  return moved;
}
