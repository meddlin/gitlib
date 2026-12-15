import type { SystemDeps } from "./system.js";

/** A full commit id: SHA-1 (40 hex digits) or SHA-256 (64). */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Where a repo's default branch is looked for, in order: the remote's default branch when the clone tracks one,
 * else a local `main`, else `master`. Any other branch name would be a guess, so a repo with none of these has no
 * lineage root.
 */
export const DEFAULT_BRANCH_REFS = ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"] as const;

type RunCommand = SystemDeps["runCommand"];

/** Runs git in `repoPath`; its trimmed output on success, null when it fails or cannot be started. */
const gitOutput = (runCommand: RunCommand, repoPath: string, args: readonly string[]): string | null => {
  try {
    const result = runCommand(["git", "-C", repoPath, ...args]);
    return result.status === 0 ? result.stdout.trim() : null;
  } catch {
    return null;
  }
};

/**
 * The repo's lineage root: the root commit reached by following first parents back from its default branch
 * (`git rev-list --first-parent --max-parents=0 <default branch>`). This is a repository's permanent identity.
 * Unlike the roots reachable from HEAD it does not depend on the branch checked out (an orphan branch such as
 * `gh-pages` has a root of its own), and merging in an unrelated history does not change it.
 *
 * Null when there is no answer to trust: a shallow clone (its oldest commit is a cut-off, not the real root), no
 * default branch found (see `DEFAULT_BRANCH_REFS`), no commits yet, or git cannot run.
 */
export function lineageRoot(repoPath: string, runCommand: RunCommand): string | null {
  const git = (...args: string[]) => gitOutput(runCommand, repoPath, args);
  if (git("rev-parse", "--is-shallow-repository") === "true") return null;
  for (const ref of DEFAULT_BRANCH_REFS) {
    const tip = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    if (tip === null) continue;
    if (!COMMIT_ID.test(tip)) return null;
    const roots = (git("rev-list", "--first-parent", "--max-parents=0", tip) ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => COMMIT_ID.test(line));
    return roots.length === 1 ? roots[0]! : null;
  }
  return null;
}

/**
 * Whether the repo has `commit` in its object database, reachable or not. Used only to spot a repo that might be
 * the one a stored root commit described, so anything short of a clear "no" counts as "maybe" (true): it can only
 * make gitlib more careful. A partial clone is always "maybe", because looking up a commit it lacks would make git
 * ask its remote for it (`--no-lazy-fetch` would prevent that, but older gits, Apple's among them, do not have it).
 */
export function hasCommit(repoPath: string, commit: string, runCommand: RunCommand): boolean {
  if (!COMMIT_ID.test(commit)) return false;
  const status = (...args: string[]) => {
    try {
      return runCommand(["git", "-C", repoPath, ...args]).status;
    } catch {
      return null;
    }
  };
  // Exit status 1 means "no such setting" here and "no such object" below; anything else is an error.
  if (status("config", "--get-regexp", "^(extensions\\.partialclone|remote\\..+\\.promisor)$") !== 1) return true;
  return status("cat-file", "-e", commit) !== 1;
}
