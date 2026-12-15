import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApplication } from "@gitlib/core";
import { isRecord, openAppsecDatabase, ScanRunnerError, type JobRequest } from "@gitlib/appsec";
import { GHSA_LODASH, matchResult, osvReport, syftDocument } from "../../../packages/appsec/test/dependencies-fixtures.js";
import { FakeScanRunner, SBOM_RESULT } from "../../../packages/appsec/test/scan-runner-fixtures.js";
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
    [["scan"], "appsec scan"],
    [["scan", "alpha"], "appsec scan"],
    [["results", "alpha"], "appsec results"],
    [["rematch"], "appsec rematch"],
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

/** A fake scan runner whose Syft finds lodash 4.17.20 in every commit and whose OSV-Scanner knows one advisory for it. */
function lodashRunner(): FakeScanRunner {
  const runner = new FakeScanRunner();
  runner.scriptFor = (request: JobRequest) => {
    if (request.type === "sbom") {
      const sbom = syftDocument([{ name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/package-lock.json"] }]);
      return { result: { ...SBOM_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit, sbom } };
    }
    const listed = Array.isArray(request.sbom.components) && request.sbom.components.some((c) => isRecord(c) && c.name === "lodash");
    const report = osvReport(listed ? [{ name: "lodash", version: "4.17.20", ecosystem: "npm", vulnerabilities: [GHSA_LODASH] }] : []);
    return { result: matchResult(report, { jobId: request.jobId }) };
  };
  return runner;
}

describe("gitlib appsec scan, results and rematch", () => {
  // The runner reads repositories from the fixture's scan root, as it reads GITLIB_REPOS in Compose.
  const SCAN = () => ({ ...ON, GITLIB_SCAN_REPOS_DIR: fx.gitRoot });

  it("scans watched repositories through the runner, then lists what it found", async () => {
    const alpha = committedRepo("alpha");
    git(alpha, "tag", "v1.0");
    const tip = git(alpha, "rev-parse", "HEAD");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const runner = lodashRunner();

    const scan = await fx.runCli(["appsec", "scan"], { env: SCAN(), scanRunner: runner });
    expect(scan.code, scan.stderr).toBe(0);
    expect(scan.stdout).toMatch(new RegExp(`^alpha: scanning 1 commit$\n^  main, v1.0 @ ${tip.slice(0, 12)}: SBOM sha256:[0-9a-f]{12}$\n^  matched sha256:[0-9a-f]{12}: 1 finding$`, "m"));
    expect(runner.submitted.map((request) => request.type)).toEqual(["sbom", "match"]);

    const again = await fx.runCli(["appsec", "scan", "alpha"], { env: SCAN(), scanRunner: runner });
    expect(again.stdout.trim()).toBe("alpha: up to date (every ref's commit has an SBOM)");

    const results = await fx.runCli(["appsec", "results", "alpha"], { env: ON });
    expect(results.code, results.stderr).toBe(0);
    expect(results.stdout).toContain(`main, v1.0 @ ${tip.slice(0, 12)}  1 vulnerable package`);
    expect(results.stdout).toContain("SBOM sha256:");
    expect(results.stdout).toMatch(/matched .* by osv-scanner 2\.7\.1 against OSV databases sha256:[0-9a-f]{12}/);
    expect(results.stdout).toMatch(/^ {2}high {6}lodash 4\.17\.20 \(npm\) {2}CVE-2021-23337 \(GHSA-35jh-r3h4-6jhm\) {2}Command Injection in lodash$/m);

    const json = JSON.parse((await fx.runCli(["appsec", "results", "alpha", "--json"], { env: ON })).stdout) as { commits: Record<string, unknown>[] };
    expect(json.commits).toEqual([
      expect.objectContaining({
        commit: tip,
        refs: ["refs/heads/main", "refs/tags/v1.0"],
        state: "vulnerable",
        match: expect.objectContaining({ outcome: "vulnerabilities", complete: true }),
        vulnerable_packages: [expect.objectContaining({ name: "lodash", severity: "high", vulnerabilities: [expect.objectContaining({ display_id: "CVE-2021-23337" })] })],
      }),
    ]);

    const rematch = await fx.runCli(["appsec", "rematch"], { env: SCAN(), scanRunner: runner });
    expect(rematch.code, rematch.stderr).toBe(0);
    expect(rematch.stdout.trim()).toBe("Matched 1 SBOM of 1 again.");
  });

  it("leaves a repository the web app is scanning alone, using the same lease", async () => {
    committedRepo("alpha");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const app = createApplication(fx.env(ON), undefined, null, null, null);
    const db = openAppsecDatabase(app.config);
    const copy = String((JSON.parse((await fx.runCli(["appsec", "watch", "list", "--json", "--no-sync"], { env: ON })).stdout) as Record<string, unknown>[])[0]!["copy"]);
    db.acquireLease(copy, "user:web:1:abcd", 60_000);

    const runner = lodashRunner();
    const scan = await fx.runCli(["appsec", "scan"], { env: SCAN(), scanRunner: runner });
    expect(scan.code).toBe(0);
    expect(scan.stdout).toMatch(/^alpha: not scanned: user:web is scanning it \(since .*\)$/m);
    expect(runner.submitted).toEqual([]);
  });

  it("stops with exit code 1 when the scan runner cannot be reached", async () => {
    committedRepo("alpha");
    committedRepo("beta");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha", "beta"], { env: ON })).code).toBe(0);
    const runner = lodashRunner();
    runner.submit = async () => {
      throw new ScanRunnerError("Could not reach the scan runner at http://scan-runner:4200 (ENOTFOUND).");
    };
    const scan = await fx.runCli(["appsec", "scan"], { env: SCAN(), scanRunner: runner });
    expect(scan.code).toBe(1);
    expect(scan.stdout).toContain("Stopped: The scan runner could not scan alpha: Could not reach the scan runner");
    expect(scan.stdout).toContain("Not scanned: beta.");
  });

  it("says a repository outside the runner's folder can't be scanned", async () => {
    committedRepo("alpha");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const scan = await fx.runCli(["appsec", "scan"], { env: ON, scanRunner: lodashRunner() });
    expect(scan.code).toBe(0);
    expect(scan.stdout.trim()).toBe(
      "alpha: skipped: can't be scanned: it is not inside /home/node/git, the repository folder the scan runner reads (GITLIB_REPOS on the host).",
    );
  });
});
