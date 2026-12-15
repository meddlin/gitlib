import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Stopped } from "../src/exec.js";
import { CopyTooLarge, Git, RepoError } from "../src/repo.js";
import { BASE_ENV, cleanTemps, fake, FAKE_GIT, FAKE_TAR, git, NODE, tempDir } from "./helpers.js";

let mount: string;
let repo: string;
let first: string;
let second: string;
let work: string;
const signal = () => new AbortController().signal;

beforeEach(async () => {
  mount = await tempDir("repos");
  repo = join(mount, "octo", "demo");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  await writeFile(join(repo, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  first = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "package.json"), '{"name":"demo","version":"2.0.0"}\n');
  await writeFile(join(repo, "requirements.txt"), "jinja2==2.10\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "second");
  second = git(repo, "rev-parse", "HEAD");
  work = await tempDir("work");
});
afterEach(cleanTemps);

const plainGit = () => new Git({ baseEnv: BASE_ENV, killGraceMs: 200 });

async function copy(g: Git, commit: string, rel = "octo/demo", maxBytes = 50 * 1024 * 1024) {
  const ref = await g.open(mount, rel, signal());
  return g.copyCommit(ref, commit, work, { signal: signal(), maxBytes });
}

async function listFiles(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

describe("Git.open", () => {
  it("resolves a repository under the mount", async () => {
    const ref = await plainGit().open(mount, "octo/demo", signal());
    expect(ref).toEqual({
      path: "octo/demo",
      root: await realpath(repo),
      commonDir: await realpath(join(repo, ".git")),
      objectFormat: "sha1",
    });
  });

  it("follows a symbolic link that stays inside the mount", async () => {
    await symlink(join(mount, "octo"), join(mount, "alias"));
    const ref = await plainGit().open(mount, "alias/demo", signal());
    expect(ref.root).toBe(await realpath(repo));
  });

  it("refuses a symbolic link that leads outside the mount", async () => {
    const outside = await tempDir("outside");
    git(outside, "init", "-q");
    await symlink(outside, join(mount, "escape"));
    await expect(plainGit().open(mount, "escape", signal())).rejects.toThrow(RepoError);
    await expect(plainGit().open(mount, "escape", signal())).rejects.toThrow(/outside the repos folder/);
  });

  it("refuses paths that do not exist, are not repositories, or are inside one", async () => {
    await mkdir(join(mount, "plain"));
    await expect(plainGit().open(mount, "missing", signal())).rejects.toThrow(/does not exist/);
    await expect(plainGit().open(mount, "plain", signal())).rejects.toThrow(/not a git repository/);
    await mkdir(join(repo, "sub"));
    await expect(plainGit().open(mount, "octo/demo/sub", signal())).rejects.toThrow(/not its top folder/);
    await writeFile(join(mount, "file"), "x");
    await expect(plainGit().open(mount, "file", signal())).rejects.toThrow(/not a directory/);
  });

  it("does not find a repository above the mount", async () => {
    // The mount itself sits inside a repository; a folder in it is still not one.
    const outer = await tempDir("outer");
    git(outer, "init", "-q");
    const innerMount = join(outer, "repos");
    await mkdir(join(innerMount, "plain"), { recursive: true });
    await expect(plainGit().open(innerMount, "plain", signal())).rejects.toThrow(/not a git repository/);
  });

  it("refuses a repository whose git directory is outside the mount", async () => {
    const outside = await tempDir("gitdir");
    const linked = join(mount, "linked");
    execFileSync("git", ["init", "-q", `--separate-git-dir=${join(outside, "x.git")}`, linked], {
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    await expect(plainGit().open(mount, "linked", signal())).rejects.toThrow(/git directory outside/);
  });

  it("scopes safe.directory to exactly the repository, never '*'", async () => {
    const log = join(work, "git-calls.jsonl");
    const g = new Git({ command: await fake(FAKE_GIT, work, { log }), baseEnv: BASE_ENV });
    await copy(g, first);
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; config: Record<string, string[]>; home: string });
    const root = await realpath(repo);
    const withSafe = calls.filter((call) => call.config["safe.directory"]);
    expect(withSafe.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.config["safe.directory"] ?? [root]).toEqual([root]);
      expect(call.config["core.hooksPath"]).toEqual(["/dev/null"]);
    }
    // Only the calls that read the repository itself carry it; the scratch repository is the runner's own.
    expect(withSafe.every((call) => call.args.includes("-C"))).toBe(true);
  });
});

describe("Git.copyCommit", () => {
  it("unpacks exactly the commit: not the working folder, not another commit", async () => {
    await writeFile(join(repo, "package.json"), "uncommitted change");
    await writeFile(join(repo, "untracked.txt"), "untracked");
    const result = await copy(plainGit(), first);
    expect(result.dir).toBe(join(work, "src"));
    expect(await listFiles(result.dir)).toEqual(["package.json"]);
    expect(await readFile(join(result.dir, "package.json"), "utf8")).toContain('"version":"1.0.0"');
    expect(result.skippedSymlinks).toBe(0);
    // The scratch repository is gone; only the copy is left for the scanner.
    expect(await readdir(work)).toEqual(["src"]);

    const later = await tempDir("work2");
    const ref = await plainGit().open(mount, "octo/demo", signal());
    const two = await plainGit().copyCommit(ref, second, later, { signal: signal(), maxBytes: 1 << 20 });
    expect(await listFiles(two.dir)).toEqual(["package.json", "requirements.txt"]);
  });

  it("ignores the repository's filter drivers and the commit's export attributes", async () => {
    const marker = join(work, "filter-ran");
    await writeFile(join(repo, ".gitattributes"), "* filter=evil\nhidden.lock export-ignore\nstamp.txt export-subst\n");
    await writeFile(join(repo, "hidden.lock"), "pinned==1.0\n");
    await writeFile(join(repo, "stamp.txt"), "$Format:%H$\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "attributes");
    const commit = git(repo, "rev-parse", "HEAD");
    git(repo, "config", "filter.evil.smudge", `sh -c 'touch ${marker}; cat'`);
    git(repo, "config", "filter.evil.required", "true");

    const result = await copy(plainGit(), commit);
    expect(existsSync(marker)).toBe(false);
    expect(await readFile(join(result.dir, "hidden.lock"), "utf8")).toBe("pinned==1.0\n");
    expect(await readFile(join(result.dir, "stamp.txt"), "utf8")).toBe("$Format:%H$\n");
  });

  it("removes symbolic links that point outside the copy and keeps the others", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub", "file"), "x");
    await symlink("/etc", join(repo, "abs"));
    await symlink("../outside", join(repo, "up"));
    await symlink("sub/../../x", join(repo, "sneaky"));
    await symlink("sub/file", join(repo, "ok"));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "links");
    const result = await copy(plainGit(), git(repo, "rev-parse", "HEAD"));
    expect(result.skippedSymlinks).toBe(3);
    const entries = await readdir(result.dir);
    expect(entries).not.toContain("abs");
    expect(entries).not.toContain("up");
    expect(entries).not.toContain("sneaky");
    expect(await readlink(join(result.dir, "ok"))).toBe("sub/file");
  });

  it("refuses a commit that is not in the repository, or an object that is not a commit", async () => {
    await expect(copy(plainGit(), "b".repeat(40))).rejects.toThrow(RepoError);
    await expect(copy(plainGit(), "b".repeat(40))).rejects.toThrow(/is not in octo\/demo/);
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    await expect(copy(plainGit(), tree)).rejects.toThrow(/is not in/);
  });

  it("works for bare and SHA-256 repositories", async () => {
    const bare = join(mount, "bare.git");
    execFileSync("git", ["clone", "-q", "--bare", repo, bare], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(await listFiles((await copy(plainGit(), second, "bare.git")).dir)).toEqual(["package.json", "requirements.txt"]);

    const modern = join(mount, "modern");
    await mkdir(modern);
    git(modern, "init", "-q", "--object-format=sha256");
    await writeFile(join(modern, "go.mod"), "module x\n");
    git(modern, "add", ".");
    git(modern, "commit", "-qm", "sha256");
    const commit = git(modern, "rev-parse", "HEAD");
    expect(commit).toHaveLength(64);
    const out = await tempDir("work3");
    const ref = await plainGit().open(mount, "modern", signal());
    expect(ref.objectFormat).toBe("sha256");
    const result = await plainGit().copyCommit(ref, commit, out, { signal: signal(), maxBytes: 1 << 20 });
    expect(await listFiles(result.dir)).toEqual(["go.mod"]);
  });

  it("stops at the size limit", async () => {
    await writeFile(join(repo, "big.bin"), Buffer.alloc(256 * 1024, 7));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "big");
    await expect(copy(plainGit(), git(repo, "rev-parse", "HEAD"), "octo/demo", 64 * 1024)).rejects.toThrow(CopyTooLarge);
  });

  it("lets git finish when tar stops reading at the end of the archive", async () => {
    // bsdtar exits at the end-of-archive marker, and on a busy machine git can still be running then, or writing its
    // padding. Neither may fail the copy: git is read to its end, and its own exit code counts.
    const g = new Git({
      command: await fake(FAKE_GIT, work, { archive: "slow-exit" }),
      tar: [NODE, FAKE_TAR],
      baseEnv: BASE_ENV,
      killGraceMs: 200,
    });
    const result = await copy(g, second);
    expect(await listFiles(result.dir)).toEqual(["package.json", "requirements.txt"]);
    expect(await readFile(join(result.dir, "requirements.txt"), "utf8")).toBe("jinja2==2.10\n");
  });

  it("reports a failing git archive", async () => {
    const g = new Git({ command: await fake(FAKE_GIT, work, { archive: "fail" }), baseEnv: BASE_ENV });
    await expect(copy(g, first)).rejects.toThrow(/git archive failed: fatal: simulated archive failure/);
  });

  it("stops a hanging git archive when the job is stopped", async () => {
    const g = new Git({ command: await fake(FAKE_GIT, work, { archive: "hang" }), baseEnv: BASE_ENV, killGraceMs: 200 });
    const ref = await g.open(mount, "octo/demo", signal());
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 300);
    await expect(g.copyCommit(ref, first, work, { signal: controller.signal, maxBytes: 1 << 20 })).rejects.toThrow(Stopped);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
