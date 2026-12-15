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

    expect(resolveDefaultBranch(clone, runCommand)).toEqual({ ref: "refs/remotes/origin/HEAD", branch: "refs/remotes/origin/main", tip: first });
    expect(inspectLineage(clone, runCommand)).toMatchObject({ root: first, defaultBranch: "refs/remotes/origin/main" });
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

    expect(describeLineageProblem("no-default-branch")).toMatch(/no origin\/HEAD, main or master/);
  });
});
