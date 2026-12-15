import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Fixture } from "./fixture.js";

let fx: Fixture;
beforeEach(() => {
  fx = new Fixture();
  fx.writeConfig();
});
afterEach(() => fx.cleanup());

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...IDENTITY, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();

function committedRepo(name: string): string {
  const repo = path.join(fx.gitRoot, name);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo], { stdio: "pipe" });
  git(repo, "commit", "--quiet", "--allow-empty", "-m", `first in ${name}`);
  return repo;
}

const OFF = { GITLIB_APPSEC_ENABLED: "false" };
const ON = { GITLIB_APPSEC_ENABLED: "true" };

describe("appsec commands while appsec is off", () => {
  it.each([
    [["watch", "add", "alpha"], "appsec watch add"],
    [["watch", "remove", "alpha"], "appsec watch remove"],
    [["watch", "list"], "appsec watch list"],
    [["watch", "relink", "alpha", "beta"], "appsec watch relink"],
    [["releases", "alpha"], "appsec releases"],
    [["ship-time", "alpha", "v1", "--clear"], "appsec ship-time"],
  ])("gitlib appsec %j says appsec is off and how to turn it on, and touches nothing", async (args, words) => {
    committedRepo("alpha");
    const result = await fx.runCli(["appsec", ...args], { env: OFF });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      `Application security is off, so \`gitlib ${words}\` does nothing. Turn it on in Settings > Application security, with [appsec] enabled = true in config.toml, or with GITLIB_APPSEC_ENABLED=true.`,
    );
    expect(fs.existsSync(path.join(fx.appHome, "appsec.db"))).toBe(false);
    expect(fs.existsSync(path.join(fx.appHome, "gitlib.db"))).toBe(false);
  });

  it("still answers gitlib appsec status", async () => {
    const result = await fx.runCli(["appsec", "status"], { env: OFF });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Application security is off (GITLIB_APPSEC_ENABLED).");
  });
});

describe("gitlib appsec watch", () => {
  it("adds, lists and removes watched repositories, and lists their releases", async () => {
    const alpha = committedRepo("alpha");
    git(alpha, "tag", "v1.0");
    const trunk = committedRepo("trunk-only");
    git(trunk, "branch", "-m", "main", "trunk");

    const added = await fx.runCli(["appsec", "watch", "add", "alpha", "trunk-only"], { env: ON });
    expect(added.code, added.stderr).toBe(0);
    expect(added.stdout).toContain("Watching alpha.\nWatching trunk-only.\n");
    expect(added.stdout).toContain("trunk-only can't be scanned: it has no default branch");

    const listed = await fx.runCli(["appsec", "watch", "list"], { env: ON });
    expect(listed.code, listed.stderr).toBe(0);
    const root = git(alpha, "rev-parse", "HEAD").slice(0, 12);
    expect(listed.stdout).toMatch(new RegExp(`^alpha {7}lineage ${root}  main @ ${root}  1 tag  1 release$`, "m"));
    expect(listed.stdout).toMatch(/^trunk-only {2}can't be scanned: it has no default branch/m);

    const json = JSON.parse((await fx.runCli(["appsec", "watch", "list", "--json", "--no-sync"], { env: ON })).stdout) as Record<string, unknown>[];
    expect(json.map((repo) => [repo["path"], repo["can_scan"], repo["copy"]])).toEqual([
      ["alpha", true, expect.stringMatching(/^local:[0-9a-f-]{36}$/)],
      ["trunk-only", false, expect.stringMatching(/^local:/)],
    ]);

    const releases = await fx.runCli(["appsec", "releases", "alpha", "--json"], { env: ON });
    expect(JSON.parse(releases.stdout)).toEqual([
      { tag: "v1.0", commit: expect.any(String), shipped_at: expect.any(String), source: "tag_seen", approximate: true, forge_release_id: null },
    ]);
    const neither = await fx.runCli(["appsec", "ship-time", "alpha", "v1.0"], { env: ON });
    expect(neither.code).toBe(1);
    expect(neither.stderr).toContain("Give a time");
    const set = await fx.runCli(["appsec", "ship-time", "alpha", "v1.0", "2026-11-30T12:00:00Z"], { env: ON });
    expect(set.stdout.trim()).toBe("v1.0 shipped at 2026-11-30T12:00:00.000Z (set by hand).");
    expect((await fx.runCli(["appsec", "releases", "alpha"], { env: ON })).stdout).toContain("2026-11-30T12:00:00.000Z");

    const removed = await fx.runCli(["appsec", "watch", "remove", "trunk-only"], { env: ON });
    expect(removed.stdout.trim()).toBe("Stopped watching trunk-only. What gitlib recorded about it is kept.");
    const unknown = await fx.runCli(["appsec", "watch", "remove", "trunk-only"], { env: ON });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("trunk-only is not on the watched list");
  });

  it("follows a moved repository, and relinks one it could not follow", async () => {
    const alpha = committedRepo("alpha");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);

    fs.mkdirSync(path.join(fx.gitRoot, "archive"));
    fs.renameSync(alpha, path.join(fx.gitRoot, "archive", "alpha"));
    const followed = await fx.runCli(["appsec", "watch", "list"], { env: ON });
    expect(followed.stdout).toMatch(/^archive\/alpha {2}lineage /m);
    expect(followed.stdout).toContain("alpha moved to archive/alpha; followed it.");

    // Two clones could be the one that moved: gitlib asks.
    fs.cpSync(path.join(fx.gitRoot, "archive", "alpha"), path.join(fx.gitRoot, "one"), { recursive: true });
    fs.renameSync(path.join(fx.gitRoot, "archive", "alpha"), path.join(fx.gitRoot, "two"));
    const lost = await fx.runCli(["appsec", "watch", "list"], { env: ON });
    expect(lost.stdout).toContain("can't be scanned: not found at archive/alpha");

    const relinked = await fx.runCli(["appsec", "watch", "relink", "archive/alpha", "two"], { env: ON });
    expect(relinked.code, relinked.stderr).toBe(0);
    expect(relinked.stdout.trim()).toBe("Relinked archive/alpha to two; what gitlib recorded about it moved with it.");
    expect((await fx.runCli(["appsec", "watch", "list", "--no-sync"], { env: ON })).stdout).toMatch(/^two {2}lineage /m);
  });
});
