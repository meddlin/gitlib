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

/** A repo's default branch, found by the rule in `DEFAULT_BRANCH_REFS`. */
export interface DefaultBranch {
  /** The entry of `DEFAULT_BRANCH_REFS` that resolved. */
  ref: (typeof DEFAULT_BRANCH_REFS)[number];
  /**
   * The full name of the branch: `refs/remotes/origin/HEAD` is followed to what it points at
   * (`refs/remotes/origin/main`); `refs/heads/main` and `refs/heads/master` are themselves.
   */
  branch: string;
  /** The commit it points at. */
  tip: string;
}

/**
 * The repo's default branch and its tip, cheaply (no history walk): null when none of `DEFAULT_BRANCH_REFS` exists or
 * git cannot read the repo, "unexpected" when git names something that is not a commit id.
 */
export function resolveDefaultBranch(repoPath: string, runCommand: RunCommand): DefaultBranch | "unexpected" | null {
  const git = (...args: string[]) => gitOutput(runCommand, repoPath, args);
  for (const ref of DEFAULT_BRANCH_REFS) {
    const tip = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    if (tip === null) continue;
    if (!COMMIT_ID.test(tip)) return "unexpected";
    // origin/HEAD is a symbolic ref to the remote's default branch; a plain branch is its own name.
    const target = ref === "refs/remotes/origin/HEAD" ? git("symbolic-ref", "--quiet", ref) : null;
    return { ref, branch: target && target.startsWith("refs/") ? target : ref, tip };
  }
  return null;
}

/** Why a repo has no lineage root, as `inspectLineage` reports it. */
export type LineageProblem =
  /** A shallow clone: its oldest commit is where the history was cut off. `git fetch --unshallow` fixes it. */
  | "shallow"
  /** None of `DEFAULT_BRANCH_REFS` exists, e.g. a local-only repo on `trunk`, or a clone without origin/HEAD. */
  | "no-default-branch"
  /** Nothing has been committed yet. */
  | "no-commits"
  /** More than one root on the default branch's first-parent line, which git does not make; or odd output. */
  | "unexpected-history"
  /** git cannot read the folder (not a repository, or git cannot start). */
  | "unreadable";

/** Everything `inspectLineage` finds out about a repo's default branch and lineage. */
export interface LineageReport {
  /** The lineage root, exactly as `lineageRoot` gives it; null when `problem` says why not. */
  root: string | null;
  problem: LineageProblem | null;
  shallow: boolean;
  /** The entry of `DEFAULT_BRANCH_REFS` that resolved, or null. */
  defaultBranchRef: (typeof DEFAULT_BRANCH_REFS)[number] | null;
  /**
   * The full name of the branch that is the default: `refs/remotes/origin/HEAD` is followed to what it points at
   * (`refs/remotes/origin/main`); `refs/heads/main` and `refs/heads/master` are themselves. Null with no default.
   */
  defaultBranch: string | null;
  /** The commit the default branch points at, or null. Known even in a shallow clone. */
  tip: string | null;
  /** Every root reachable from the tip, sorted, kept as data beside the lineage root. Empty without a root. */
  roots: string[];
}

/**
 * `lineageRoot` plus what appsec needs around it: which branch is the default, its tip, whether the clone is shallow,
 * every root reachable from the tip, and why there is no root when there is none. The default branch is chosen by
 * the same rule (`DEFAULT_BRANCH_REFS`) and the root is always the one `lineageRoot` returns.
 */
export function inspectLineage(repoPath: string, runCommand: RunCommand): LineageReport {
  const git = (...args: string[]) => gitOutput(runCommand, repoPath, args);
  const report: LineageReport = {
    root: null,
    problem: null,
    shallow: false,
    defaultBranchRef: null,
    defaultBranch: null,
    tip: null,
    roots: [],
  };
  const shallow = git("rev-parse", "--is-shallow-repository");
  if (shallow === null) return { ...report, problem: "unreadable" };
  report.shallow = shallow === "true";

  const branch = resolveDefaultBranch(repoPath, runCommand);
  if (branch === "unexpected") return { ...report, problem: "unexpected-history" };
  if (branch !== null) Object.assign(report, { defaultBranchRef: branch.ref, defaultBranch: branch.branch, tip: branch.tip });

  if (report.tip === null) {
    const anyCommit = git("rev-list", "-n", "1", "--all");
    return { ...report, problem: anyCommit ? "no-default-branch" : "no-commits" };
  }
  if (report.shallow) return { ...report, problem: "shallow" };

  const roots = (output: string | null) =>
    (output ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => COMMIT_ID.test(line));
  const firstParent = roots(git("rev-list", "--first-parent", "--max-parents=0", report.tip));
  if (firstParent.length !== 1) return { ...report, problem: "unexpected-history" };
  report.root = firstParent[0]!;
  report.roots = [...new Set(roots(git("rev-list", "--max-parents=0", report.tip)))].sort();
  return report;
}

/** What a missing lineage means for a repo, in words a person can act on. */
export function describeLineageProblem(problem: LineageProblem): string {
  switch (problem) {
    case "shallow":
      return "it is a shallow clone, so its first commit is unknown; run `git fetch --unshallow` in it";
    case "no-default-branch":
      return "it has no default branch: no origin/HEAD, main or master (for a clone, `git remote set-head origin --auto` sets origin/HEAD)";
    case "no-commits":
      return "it has no commits yet";
    case "unexpected-history":
      return "git gave an answer gitlib does not understand for its default branch's history";
    case "unreadable":
      return "git cannot read it";
  }
}
