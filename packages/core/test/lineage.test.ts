import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MIGRATIONS,
  PlanningStore,
  createApplication,
  hasCommit,
  lineageRoot,
  runCommand,
  type CommandResult,
} from "../src/index.js";
import { Fixture } from "./fixture.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

let fx: Fixture;
beforeEach(() => {
  fx = new Fixture();
  fx.writeConfig();
});
afterEach(() => fx.cleanup());

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

const git = (repoPath: string, ...args: string[]): string =>
  execFileSync("git", ["-C", repoPath, ...IDENTITY, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();

/** Adds an empty commit and returns its id. Messages differ so that two repos never make the same commit. */
const commit = (repoPath: string, message: string): string => {
  git(repoPath, "commit", "--allow-empty", "-m", message);
  return git(repoPath, "rev-parse", "HEAD");
};

/** Checks out a new orphan branch (a history with a root of its own) and returns that root. */
const orphan = (repoPath: string, branch: string, message: string): string => {
  git(repoPath, "checkout", "--quiet", "--orphan", branch);
  return commit(repoPath, message);
};

const rootOf = (repoPath: string) => lineageRoot(repoPath, runCommand);

/** How gitlib picked a repo's root commit before lineage roots: the lowest root reachable from HEAD. */
const oldRootOf = (repoPath: string) => git(repoPath, "rev-list", "--max-parents=0", "HEAD").split("\n").sort()[0];

const clone = (source: string, relativePath: string, ...options: string[]): string => {
  const target = path.join(fx.gitRoot, relativePath);
  execFileSync("git", ["clone", "--quiet", ...options, `file://${source}`, target], { stdio: "pipe" });
  return target;
};

describe("lineage roots", () => {
  it("is the first commit of a repo with one root", () => {
    const repo = fx.initRealGitRepo("alpha");
    const first = commit(repo, "first");
    commit(repo, "second");
    commit(repo, "third");

    expect(rootOf(repo)).toBe(first);
  });

  it("follows first parents from the default branch when an unrelated history is merged in, not the lowest root", () => {
    const repo = fx.initRealGitRepo("merged");
    const roots = { one: orphan(repo, "one", "history one"), two: orphan(repo, "two", "history two") };
    // Keep the history with the higher root on main, so the lowest root (the old answer) is the merged-in one.
    const [kept, merged] = roots.one > roots.two ? (["one", "two"] as const) : (["two", "one"] as const);
    git(repo, "branch", "-m", kept, "main");
    git(repo, "checkout", "--quiet", "main");
    expect(rootOf(repo)).toBe(roots[kept]);

    git(repo, "merge", "--quiet", "--allow-unrelated-histories", "--no-edit", merged);
    commit(repo, "after the merge");

    expect(rootOf(repo)).toBe(roots[kept]);
    expect(oldRootOf(repo)).toBe(roots[merged]);
  });

  it("does not change with the branch checked out, such as an orphan gh-pages", () => {
    const repo = fx.initRealGitRepo("site");
    const first = commit(repo, "first");
    commit(repo, "second");
    const pages = orphan(repo, "gh-pages", "published site");

    expect(rootOf(repo)).toBe(first);
    expect(oldRootOf(repo)).toBe(pages);
  });

  it("uses the remote's default branch in a clone, ahead of a local main", () => {
    const upstream = fx.initRealGitRepo("upstream");
    const trunk = orphan(upstream, "trunk", "trunk history");
    orphan(upstream, "main", "an unrelated main");
    git(upstream, "checkout", "--quiet", "trunk");
    const copy = clone(upstream, "copy");
    // A local main that has nothing to do with the remote's default branch, checked out.
    git(copy, "checkout", "--quiet", "-b", "main", "origin/main");

    expect(git(copy, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/trunk");
    expect(rootOf(copy)).toBe(trunk);
  });

  it("uses main, else master, in a repo without a remote", () => {
    const repo = fx.initRealGitRepo("local");
    const first = commit(repo, "first");
    orphan(repo, "master", "an unrelated master");
    expect(rootOf(repo)).toBe(first);

    git(repo, "branch", "-D", "main");
    expect(rootOf(repo)).toBe(git(repo, "rev-parse", "master"));
  });

  it("has none when no default branch is found, rather than guessing", () => {
    const repo = fx.initRealGitRepo("trunk-only");
    commit(repo, "first");
    git(repo, "branch", "-m", "main", "trunk");

    expect(rootOf(repo)).toBeNull();
    expect(rootOf(fx.initRealGitRepo("no-commits"))).toBeNull();
    expect(rootOf(fx.makeDir("not-a-repo"))).toBeNull();
  });

  it("has none in a shallow clone, whose oldest commit is a cut-off rather than the root", () => {
    const upstream = fx.initRealGitRepo("upstream");
    const first = commit(upstream, "first");
    commit(upstream, "second");
    const tip = commit(upstream, "third");
    const shallow = clone(upstream, "shallow", "--depth", "1");

    expect(git(shallow, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(oldRootOf(shallow)).toBe(tip);
    expect(rootOf(shallow)).toBeNull();

    git(shallow, "fetch", "--quiet", "--unshallow");
    expect(rootOf(shallow)).toBe(first);
  });

  it("asks git through the runCommand it is given", () => {
    const tip = "a".repeat(40);
    const root = "b".repeat(40);
    const ok = (stdout: string): CommandResult => ({ status: 0, stdout, stderr: "" });
    const asked: string[] = [];
    const fakeGit = (command: readonly string[]): CommandResult => {
      expect(command.slice(0, 3)).toEqual(["git", "-C", "/repo"]);
      const args = command.slice(3).join(" ");
      asked.push(args);
      if (args === "rev-parse --is-shallow-repository") return ok("false\n");
      if (args.startsWith("for-each-ref ")) return ok(`refs/heads/main\t\t${tip}\tcommit\n`);
      if (args === `rev-list --first-parent --max-parents=0 ${tip}`) return ok(`${root}\n`);
      return { status: 1, stdout: "", stderr: "" };
    };

    expect(lineageRoot("/repo", fakeGit)).toBe(root);
    expect(asked).toEqual([
      "rev-parse --is-shallow-repository",
      "for-each-ref --format=%(refname)%09%(symref)%09%(objectname)%09%(objecttype) refs/remotes/*/HEAD refs/heads/main refs/heads/master",
      `rev-list --first-parent --max-parents=0 ${tip}`,
    ]);
    // A shallow clone is not looked into any further, and a git that cannot start has no answer.
    expect(lineageRoot("/repo", () => ok("true\n"))).toBeNull();
    expect(
      lineageRoot("/repo", () => {
        throw new Error("spawn git ENOENT");
      }),
    ).toBeNull();
  });

  it("tells whether a repo holds a commit, and says maybe when git cannot say no", () => {
    const repo = fx.initRealGitRepo("alpha");
    const first = commit(repo, "first");
    const missing = "0".repeat(40);

    expect(hasCommit(repo, first, runCommand)).toBe(true);
    expect(hasCommit(repo, missing, runCommand)).toBe(false);
    expect(hasCommit(fx.makeDir("not-a-repo"), missing, runCommand)).toBe(true);

    // A partial clone would ask its remote for a commit it lacks, so it is never looked into.
    git(repo, "config", "uploadpack.allowFilter", "true");
    const partial = clone(repo, "partial", "--filter=blob:none");
    expect(hasCommit(partial, missing, runCommand)).toBe(true);
  });
});

describe("root commits recorded before lineage roots", () => {
  const planningDb = () => path.join(fx.appHome, "planning.db");
  const legacyRoots = () => new PlanningStore(planningDb()).legacyRootCommits();

  /** A planning database as an older gitlib left it, knowing the repo at `repoPath` by the root it recorded. */
  const oldPlanningRepo = (repoPath: string, rootCommit: string): void => {
    const before = MIGRATIONS.slice(0, 10);
    expect(before.at(-1)?.name).toBe("epics");
    new PlanningStore(planningDb(), before).createIssue({ repoPath, title: "Follow me", body: "" }, "2026-01-01T00:00:00Z");
    const db = new DatabaseSync(planningDb());
    db.prepare("UPDATE planning_repos SET root_commit = ? WHERE path = ?").run(rootCommit, repoPath);
    db.close();
  };

  it("does not trust a root commit gitlib.db cached the old way", () => {
    const repo = fx.initRealGitRepo("alpha");
    const first = commit(repo, "first");
    const pages = orphan(repo, "gh-pages", "published site");
    createApplication(fx.env()).refresh();
    // What an older gitlib left in gitlib.db: the root reachable from HEAD, in the old column.
    const db = new DatabaseSync(path.join(fx.appHome, "gitlib.db"));
    db.exec("ALTER TABLE repos DROP COLUMN lineage_root");
    db.exec("ALTER TABLE repos ADD COLUMN root_commit TEXT");
    db.prepare("UPDATE repos SET root_commit = ?").run(pages);
    db.close();

    const app = createApplication(fx.env());
    app.createLocalIssue("alpha", { title: "One" });

    expect(app.resolvePlanningRepo("alpha").rootCommit).toBe(first);
  });

  it("replaces an old root with the lineage root when the repo is found where it was", () => {
    const repo = fx.initRealGitRepo("alpha");
    const first = commit(repo, "first");
    const pages = orphan(repo, "gh-pages", "published site");
    oldPlanningRepo("alpha", pages);

    const app = createApplication(fx.env());
    // Upgrading keeps the old root aside as a hint; it is not the repo's lineage root.
    expect(app.resolvePlanningRepo("alpha").rootCommit).toBeNull();
    expect([...legacyRoots().values()]).toEqual([pages]);
    app.refresh();

    expect(app.resolvePlanningRepo("alpha").rootCommit).toBe(first);
    expect(legacyRoots().size).toBe(0);
  });

  it("follows a repo that moved before the upgrade when its old root names it alone", () => {
    const repo = fx.initRealGitRepo("alpha");
    const first = commit(repo, "first");
    commit(fx.initRealGitRepo("unrelated"), "something else");
    oldPlanningRepo("alpha", first);
    fs.mkdirSync(path.join(fx.gitRoot, "archive"));
    fs.renameSync(repo, path.join(fx.gitRoot, "archive", "alpha"));

    const app = createApplication(fx.env());
    app.refresh();

    expect(app.resolvePlanningRepo("alpha")).toMatchObject({ path: "archive/alpha", rootCommit: first });
    expect(app.listLocalIssues({ repoPath: "archive/alpha" }).map((issue) => issue.title)).toEqual(["Follow me"]);
    expect(legacyRoots().size).toBe(0);
  });

  it("leaves a moved repo for relinking when its old root is that of a history it merged in", () => {
    const one = fx.initRealGitRepo("one");
    const two = fx.initRealGitRepo("two");
    const roots = { one: commit(one, "history one"), two: commit(two, "history two") };
    // The repo with the lower root becomes a library, and the other merges the library's history in, so the old
    // rule knew that repo by the library's root.
    const [libRoot, ownRoot] = roots.one < roots.two ? [roots.one, roots.two] : [roots.two, roots.one];
    const lib = path.join(fx.gitRoot, "library");
    const app = path.join(fx.gitRoot, "app");
    fs.renameSync(roots.one < roots.two ? one : two, lib);
    fs.renameSync(roots.one < roots.two ? two : one, app);
    git(app, "pull", "--quiet", "--no-rebase", "--allow-unrelated-histories", "--no-edit", lib, "main");
    expect(oldRootOf(app)).toBe(libRoot);
    expect(rootOf(app)).toBe(ownRoot);
    oldPlanningRepo("app", libRoot);
    fs.renameSync(app, path.join(fx.gitRoot, "app-moved"));

    const gitlib = createApplication(fx.env());
    expect(gitlib.refresh().map((repo) => repo.relativePath).sort()).toEqual(["app-moved", "library"]);

    // The library's lineage root is the old root, but app-moved holds that commit too, so neither is picked.
    expect(gitlib.resolvePlanningRepo("app")).toMatchObject({ path: "app", rootCommit: null });
    expect(gitlib.listPlanningRepos().map((repo) => repo.found)).toEqual([false]);
    // Relinking by hand records the lineage root and drops the old one.
    expect(gitlib.relinkPlanningRepo("app", "app-moved")).toMatchObject({ path: "app-moved", rootCommit: ownRoot });
    expect(legacyRoots().size).toBe(0);
  });
});
