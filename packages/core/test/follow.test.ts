import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  describeLineageProblem,
  inspectLineage,
  lineageRoot,
  matchMovedRepos,
  resolveDefaultBranch,
  runCommand,
  branchesAheadOf,
  type FollowDeps,
  type RepoRecord,
} from "../src/index.js";
import { Fixture } from "./fixture.js";

const record = (relativePath: string, options: Partial<RepoRecord> = {}): RepoRecord => ({
  id: 0,
  rootPath: "/git",
  relativePath,
  absolutePath: `/git/${relativePath}`,
  name: relativePath,
  lastSeenAt: "",
  lastScannedAt: null,
  isMissing: false,
  isWorktree: false,
  isFavorite: false,
  technologies: [],
  notes: "",
  hasNotes: false,
  description: "",
  ...options,
});

/** Lineage roots by path, and which repos hold which other commits. */
const deps = (roots: Record<string, string>, holds: Record<string, string[]> = {}): FollowDeps => ({
  rootOf: (repo) => roots[repo.relativePath] ?? null,
  holdsCommit: (repo, commit) => (holds[repo.relativePath] ?? []).includes(commit),
});

describe("matching repos that moved", () => {
  it("moves a lost repo to the one unclaimed clone with its lineage root", () => {
    const moved = record("archive/alpha");
    const result = matchMovedRepos([{ item: "alpha", root: "r1" }], [moved, record("beta")], new Set(["beta"]), deps({ "archive/alpha": "r1", beta: "r2" }));
    expect(result).toEqual([{ item: "alpha", repo: moved }]);
  });

  it("asks when two clones share the root, or one clone could be two lost repos", () => {
    const repos = [record("copy-one"), record("copy-two")];
    expect(matchMovedRepos([{ item: "a", root: "r1" }], repos, new Set(), deps({ "copy-one": "r1", "copy-two": "r1" }))).toEqual([]);
    expect(
      matchMovedRepos([{ item: "a", root: "r1" }, { item: "b", root: "r1" }], [record("one")], new Set(), deps({ one: "r1" })),
    ).toEqual([]);
  });

  it("never hands over a claimed path or a linked worktree", () => {
    const repos = [record("kept"), record("wt", { isWorktree: true })];
    expect(matchMovedRepos([{ item: "a", root: "r1" }], repos, new Set(["kept"]), deps({ kept: "r1", wt: "r1" }))).toEqual([]);
  });

  it("matches a legacy root only when no other clone holds that commit", () => {
    const repos = [record("one"), record("two")];
    const roots = { one: "old", two: "r2" };
    expect(matchMovedRepos([{ item: "a", root: null, legacyRoot: "old" }], repos, new Set(), deps(roots))).toEqual([{ item: "a", repo: repos[0] }]);
    expect(matchMovedRepos([{ item: "a", root: null, legacyRoot: "old" }], repos, new Set(), deps(roots, { two: ["old"] }))).toEqual([]);
    expect(matchMovedRepos([{ item: "a", root: null }], repos, new Set(), deps(roots))).toEqual([]);
  });
});

describe("inspecting a repo's lineage", () => {
  let fx: Fixture;
  beforeEach(() => {
    fx = new Fixture();
  });
  afterEach(() => fx.cleanup());

  const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
  const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...IDENTITY, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
  const commit = (repo: string, message: string) => {
    git(repo, "commit", "--quiet", "--allow-empty", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  };

  it("reports the default branch, its tip and every root, with the root lineageRoot gives", () => {
    const repo = fx.initRealGitRepo("alpha");
    const first = commit(repo, "first");
    git(repo, "checkout", "--quiet", "--orphan", "other");
    const otherRoot = commit(repo, "unrelated");
    git(repo, "checkout", "--quiet", "main");
    git(repo, "merge", "--quiet", "--allow-unrelated-histories", "-m", "merge", "other");
    const tip = git(repo, "rev-parse", "HEAD");

    expect(inspectLineage(repo, runCommand)).toEqual({
      root: first,
      problem: null,
      shallow: false,
      defaultBranchRef: "refs/heads/main",
      defaultBranch: "refs/heads/main",
      tip,
      roots: [first, otherRoot].sort(),
    });
    expect(lineageRoot(repo, runCommand)).toBe(first);
  });

  it("follows origin/HEAD to the branch it names", () => {
    const upstream = fx.initRealGitRepo("upstream");
    const first = commit(upstream, "first");
    const clone = path.join(fx.gitRoot, "clone");
    execFileSync("git", ["clone", "--quiet", `file://${upstream}`, clone], { stdio: "pipe" });

    expect(resolveDefaultBranch(clone, runCommand)).toEqual({
      ref: "refs/remotes/origin/HEAD",
      branch: "refs/remotes/origin/main",
      tip: first,
      remote: "origin",
      diverged: false,
    });
    expect(inspectLineage(clone, runCommand)).toMatchObject({ root: first, defaultBranch: "refs/remotes/origin/main" });
  });

  it("follows the newest remote default branch, and says which branches the scanned tip is behind", () => {
    // A GitHub mirror (origin) and the primary remote (gitlab), as a clone that switched remotes has them.
    const upstream = fx.initRealGitRepo("upstream");
    const first = commit(upstream, "first");
    const clone = path.join(fx.gitRoot, "clone");
    execFileSync("git", ["clone", "--quiet", `file://${upstream}`, clone], { stdio: "pipe" });
    const primary = path.join(fx.gitRoot, "primary.git");
    execFileSync("git", ["clone", "--quiet", "--bare", `file://${upstream}`, primary], { stdio: "pipe" });
    git(clone, "remote", "add", "gitlab", `file://${primary}`);
    git(clone, "fetch", "--quiet", "gitlab");
    git(clone, "remote", "set-head", "gitlab", "main");

    // Both on the same commit: a tie, kept by the branch followed before, else origin.
    expect(resolveDefaultBranch(clone, runCommand)).toMatchObject({ branch: "refs/remotes/origin/main", remote: "origin", diverged: false });
    expect(resolveDefaultBranch(clone, runCommand, { prefer: "refs/remotes/gitlab/main" })).toMatchObject({ branch: "refs/remotes/gitlab/main", tip: first });

    // gitlab moves ahead: it is followed, and origin's branch is not ahead of it.
    const work = path.join(fx.gitRoot, "work");
    execFileSync("git", ["clone", "--quiet", `file://${primary}`, work], { stdio: "pipe" });
    commit(work, "second");
    const ahead = commit(work, "third");
    git(work, "push", "--quiet", "origin", "main");
    git(clone, "fetch", "--quiet", "gitlab");
    expect(resolveDefaultBranch(clone, runCommand, { prefer: "refs/remotes/origin/main" })).toEqual({
      ref: "refs/remotes/gitlab/HEAD",
      branch: "refs/remotes/gitlab/main",
      tip: ahead,
      remote: "gitlab",
      diverged: false,
    });
    expect(inspectLineage(clone, runCommand)).toMatchObject({ root: first, defaultBranch: "refs/remotes/gitlab/main", defaultBranchRef: "refs/remotes/gitlab/HEAD" });
    expect(lineageRoot(clone, runCommand)).toBe(first);

    // A tip scanned from origin is behind gitlab's branch; the branch it was read from never counts.
    expect(branchesAheadOf(clone, runCommand, first, "refs/remotes/origin/main")).toEqual([{ branch: "refs/remotes/gitlab/main", tip: ahead, commits: 2 }]);
    expect(branchesAheadOf(clone, runCommand, ahead, "refs/remotes/gitlab/main")).toEqual([]);

    // A local main with a commit pushed nowhere yet is ahead too.
    git(clone, "merge", "--quiet", "--ff-only", "gitlab/main");
    const local = commit(clone, "local only");
    expect(branchesAheadOf(clone, runCommand, ahead, "refs/remotes/gitlab/main")).toEqual([{ branch: "refs/heads/main", tip: local, commits: 1 }]);

    // origin gets a commit gitlab lacks: diverged, so origin's is followed and gitlab's is ahead of it.
    commit(upstream, "only on the mirror");
    git(clone, "fetch", "--quiet", "origin");
    const diverged = resolveDefaultBranch(clone, runCommand, { prefer: "refs/remotes/gitlab/main" });
    expect(diverged).toMatchObject({ branch: "refs/remotes/origin/main", diverged: true });
    const originTip = git(clone, "rev-parse", "origin/main");
    expect(branchesAheadOf(clone, runCommand, originTip, "refs/remotes/origin/main").map((branch) => branch.branch)).toEqual(["refs/remotes/gitlab/main", "refs/heads/main"]);
  });

  it("falls back to a local main, then master, when no remote names a default branch", () => {
    const repo = fx.initRealGitRepo("solo");
    const first = commit(repo, "first");
    git(repo, "branch", "-m", "main", "master");
    expect(resolveDefaultBranch(repo, runCommand)).toEqual({ ref: "refs/heads/master", branch: "refs/heads/master", tip: first, remote: null, diverged: false });
    // A remote without a recorded HEAD names no default branch.
    const other = fx.initRealGitRepo("other");
    commit(other, "elsewhere");
    git(repo, "remote", "add", "other", `file://${other}`);
    git(repo, "fetch", "--quiet", "other");
    git(repo, "remote", "set-head", "other", "--delete");
    expect(resolveDefaultBranch(repo, runCommand)).toMatchObject({ branch: "refs/heads/master" });
  });

  it("says why there is no lineage root", () => {
    const trunk = fx.initRealGitRepo("trunk");
    commit(trunk, "first");
    git(trunk, "branch", "-m", "main", "trunk");
    expect(inspectLineage(trunk, runCommand)).toMatchObject({ root: null, problem: "no-default-branch", tip: null });
    expect(inspectLineage(fx.initRealGitRepo("empty"), runCommand)).toMatchObject({ root: null, problem: "no-commits" });
    expect(inspectLineage(fx.makeDir("not-a-repo"), runCommand)).toMatchObject({ root: null, problem: "unreadable" });

    const upstream = fx.initRealGitRepo("upstream");
    commit(upstream, "first");
    const tip = commit(upstream, "second");
    const shallow = path.join(fx.gitRoot, "shallow");
    execFileSync("git", ["clone", "--quiet", "--depth", "1", `file://${upstream}`, shallow], { stdio: "pipe" });
    // A shallow clone still has a default branch and a tip to scan; only its root is unknown.
    expect(inspectLineage(shallow, runCommand)).toMatchObject({ root: null, problem: "shallow", shallow: true, tip });

    expect(describeLineageProblem("no-default-branch")).toMatch(/no remote names one, and there is no main or master/);
  });
});
