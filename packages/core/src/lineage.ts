import type { SystemDeps } from "./system.js";

/** A full commit id: SHA-1 (40 hex digits) or SHA-256 (64). */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Where a repo's default branch is looked for, in order (see `resolveDefaultBranch` for the whole rule): the default
 * branches the clone's remotes name (`refs/remotes/<remote>/HEAD`, the newest of them), else a local `main`, else
 * `master`. Any other branch name would be a guess, so a repo with none of these has no lineage root.
 */
export const DEFAULT_BRANCH_REFS = ["refs/remotes/*/HEAD", "refs/heads/main", "refs/heads/master"] as const;

/** The local branches that count as the default when no remote names one, in order. */
const LOCAL_DEFAULT_BRANCHES = ["refs/heads/main", "refs/heads/master"] as const;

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
  const branch = resolveDefaultBranch(repoPath, runCommand);
  if (branch === null || branch === "unexpected") return null;
  const roots = (git("rev-list", "--first-parent", "--max-parents=0", branch.tip) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => COMMIT_ID.test(line));
  return roots.length === 1 ? roots[0]! : null;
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

/** A branch that could be a repo's default branch, as `defaultBranchCandidates` lists it. */
export interface DefaultBranchCandidate {
  /** The ref it was found through: `refs/remotes/<remote>/HEAD`, or the local branch itself. */
  ref: string;
  /** The full name of the branch: what a remote's HEAD points at (`refs/remotes/gitlab/main`), or the local branch. */
  branch: string;
  /** The commit it points at. */
  tip: string;
  /** The remote whose default branch it is, or null for a local branch. */
  remote: string | null;
}

/**
 * Every branch the default-branch rule looks at, cheaply (one `git for-each-ref`): each remote's default branch
 * (`refs/remotes/<remote>/HEAD`, followed to the branch it names) sorted by remote name, then a local `main` and
 * `master`. Null when git cannot read the repo, "unexpected" when git names something that is not a commit id.
 */
export function defaultBranchCandidates(repoPath: string, runCommand: RunCommand): DefaultBranchCandidate[] | "unexpected" | null {
  const output = gitOutput(runCommand, repoPath, [
    "for-each-ref",
    "--format=%(refname)%09%(symref)%09%(objectname)%09%(objecttype)",
    "refs/remotes/*/HEAD",
    ...LOCAL_DEFAULT_BRANCHES,
  ]);
  if (output === null) return null;
  const remotes: DefaultBranchCandidate[] = [];
  const local = new Map<string, DefaultBranchCandidate>();
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [ref = "", symref = "", tip = "", type = ""] = line.split("\t");
    // A remote HEAD whose branch is gone has no object; one that names a tag or tree is not a branch.
    if (!tip) continue;
    if (!COMMIT_ID.test(tip)) return "unexpected";
    if (type !== "commit") continue;
    const remote = /^refs\/remotes\/([^/]+)\/HEAD$/.exec(ref)?.[1];
    if (remote !== undefined) {
      if (symref.startsWith(`refs/remotes/${remote}/`)) remotes.push({ ref, branch: symref, tip, remote });
    } else {
      local.set(ref, { ref, branch: ref, tip, remote: null });
    }
  }
  remotes.sort((a, b) => (a.remote! < b.remote! ? -1 : a.remote! > b.remote! ? 1 : 0));
  return [...remotes, ...LOCAL_DEFAULT_BRANCHES.flatMap((ref) => local.get(ref) ?? [])];
}

/** A repo's default branch, found by the rule in `resolveDefaultBranch`. */
export interface DefaultBranch extends DefaultBranchCandidate {
  /**
   * True when the remotes' default branches have diverged (none of them has all the others' commits), so the branch
   * was picked by name: origin's, else the one asked for, else the first remote by name.
   */
  diverged: boolean;
}

/** Whether `ancestor` is reachable from `descendant` (git merge-base --is-ancestor). Null when git cannot say. */
function isAncestor(runCommand: RunCommand, repoPath: string, ancestor: string, descendant: string): boolean | null {
  if (ancestor === descendant) return true;
  try {
    const status = runCommand(["git", "-C", repoPath, "merge-base", "--is-ancestor", ancestor, descendant]).status;
    return status === 0 ? true : status === 1 ? false : null;
  } catch {
    return null;
  }
}

/**
 * The repo's default branch and its tip, cheaply (no history walk beyond comparing the remotes' tips). The rule:
 *
 * 1. When remotes name default branches (`refs/remotes/<remote>/HEAD`), the newest of them: the one whose tip has
 *    every other remote's default-branch tip in its history. A clone that pushes to one remote and keeps another as
 *    a mirror thus follows whichever was fetched last and is ahead. Remotes on the same commit are a tie, kept by
 *    `options.prefer` (the branch followed before) when it is one of them, else origin's, else the first by name.
 *    When they have diverged, origin's (else `prefer`, else the first by name), with `diverged` set.
 * 2. Else a local `main`, else `master`.
 *
 * Null when there is none of these or git cannot read the repo, "unexpected" when git names something that is not
 * a commit id.
 */
export function resolveDefaultBranch(
  repoPath: string,
  runCommand: RunCommand,
  options: { prefer?: string | null } = {},
): DefaultBranch | "unexpected" | null {
  const candidates = defaultBranchCandidates(repoPath, runCommand);
  if (candidates === null || candidates === "unexpected") return candidates;
  const remotes = candidates.filter((candidate) => candidate.remote !== null);
  if (remotes.length === 0) {
    const local = candidates[0];
    return local ? { ...local, diverged: false } : null;
  }
  const pick = (among: DefaultBranchCandidate[]): DefaultBranchCandidate =>
    among.find((candidate) => options.prefer && candidate.branch === options.prefer) ??
    among.find((candidate) => candidate.remote === "origin") ??
    among[0]!;
  const tips = [...new Set(remotes.map((candidate) => candidate.tip))];
  const newest = tips.find((tip) => tips.every((other) => isAncestor(runCommand, repoPath, other, tip) === true));
  if (newest !== undefined) return { ...pick(remotes.filter((candidate) => candidate.tip === newest)), diverged: false };
  const origin = remotes.find((candidate) => candidate.remote === "origin");
  return { ...(origin ?? pick(remotes)), diverged: true };
}

/** A branch with commits that a scanned tip does not have, as `branchesAheadOf` finds it. */
export interface BranchAhead {
  /** The full name of the branch, e.g. `refs/remotes/gitlab/main` or `refs/heads/main`. */
  branch: string;
  tip: string;
  /** How many commits it has that the tip does not. */
  commits: number;
}

const aheadCache = new Map<string, number | null>();

/** `git rev-list --count base..tip`, cached: the answer for a pair of commits never changes. Null when git can't. */
function countAhead(runCommand: RunCommand, repoPath: string, base: string, tip: string): number | null {
  const key = `${repoPath}\u0000${base}\u0000${tip}`;
  if (aheadCache.has(key)) return aheadCache.get(key)!;
  const output = gitOutput(runCommand, repoPath, ["rev-list", "--count", `${base}..${tip}`]);
  const count = output !== null && /^\d+$/.test(output) ? Number(output) : null;
  // Only answers are kept: a failure may be a git that could not start this time.
  if (count !== null) {
    if (aheadCache.size >= 4096) aheadCache.clear();
    aheadCache.set(key, count);
  }
  return count;
}

/**
 * The default-branch candidates (every remote's default branch, a local `main` and `master`) that have commits `tip`
 * lacks, except `followed` (the branch `tip` was read from: its newer commits are simply not scanned yet). Used to
 * warn that a scanned tip is behind what the clone knows of. Empty when git cannot read the repo.
 */
export function branchesAheadOf(repoPath: string, runCommand: RunCommand, tip: string, followed: string | null): BranchAhead[] {
  if (!COMMIT_ID.test(tip)) return [];
  const candidates = defaultBranchCandidates(repoPath, runCommand);
  if (candidates === null || candidates === "unexpected") return [];
  const seen = new Set<string>();
  return candidates.flatMap((candidate): BranchAhead[] => {
    if (candidate.branch === followed || candidate.tip === tip || seen.has(candidate.branch)) return [];
    seen.add(candidate.branch);
    const commits = countAhead(runCommand, repoPath, tip, candidate.tip);
    return commits ? [{ branch: candidate.branch, tip: candidate.tip, commits }] : [];
  });
}

/** Why a repo has no lineage root, as `inspectLineage` reports it. */
export type LineageProblem =
  /** A shallow clone: its oldest commit is where the history was cut off. `git fetch --unshallow` fixes it. */
  | "shallow"
  /** No remote names a default branch and there is no local `main` or `master`, e.g. a local-only repo on `trunk`. */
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
  /** The ref the default branch was found through (`refs/remotes/gitlab/HEAD`, `refs/heads/main`), or null. */
  defaultBranchRef: string | null;
  /**
   * The full name of the branch that is the default: a remote's HEAD is followed to what it points at
   * (`refs/remotes/gitlab/main`); `refs/heads/main` and `refs/heads/master` are themselves. Null with no default.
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
 * the same rule (`resolveDefaultBranch`), so the root is the one `lineageRoot` returns; `options.prefer` only breaks
 * a tie between remotes on the same commit, which doesn't change the root.
 */
export function inspectLineage(repoPath: string, runCommand: RunCommand, options: { prefer?: string | null } = {}): LineageReport {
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

  const branch = resolveDefaultBranch(repoPath, runCommand, options);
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
      return "it has no default branch: no remote names one, and there is no main or master (for a clone, `git remote set-head origin --auto` records origin's)";
    case "no-commits":
      return "it has no commits yet";
    case "unexpected-history":
      return "git gave an answer gitlib does not understand for its default branch's history";
    case "unreadable":
      return "git cannot read it";
  }
}
