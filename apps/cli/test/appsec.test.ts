import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApplication } from "@gitlib/core";
import { isRecord, openAppsecDatabase, ScanRunnerError, type CodeFinding, type JobRequest } from "@gitlib/appsec";
import { GHSA_LODASH, matchResult, osvReport, syftDocument } from "../../../packages/appsec/test/dependencies-fixtures.js";
import { CODE_RESULT, FakeScanRunner, INFRA_RESULT, SBOM_RESULT } from "../../../packages/appsec/test/scan-runner-fixtures.js";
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
    [["issues", "list", "alpha"], "appsec issues list"],
    [["issues", "show", "abcdef"], "appsec issues show"],
    [["issues", "suppress", "abcdef", "--justification", "component_not_present"], "appsec issues suppress"],
    [["issues", "unsuppress", "abcdef"], "appsec issues unsuppress"],
    [["issues", "merge", "abcdef", "fedcba"], "appsec issues merge"],
    [["issues", "unmerge", "abcdef"], "appsec issues unmerge"],
    [["issues", "split", "abcdef", "GHSA-1"], "appsec issues split"],
    [["issues", "sync"], "appsec issues sync"],
    [["aliases", "same", "GHSA-1", "CVE-1"], "appsec aliases"],
    [["rules", "list"], "appsec rules list"],
    [["rules", "alias", "opengrep", "new", "old"], "appsec rules alias"],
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
    if (request.type !== "match") return undefined;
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
    expect(scan.stdout).toMatch(
      new RegExp(
        `^alpha: scanning 1 commit$\n^  main, v1.0 @ ${tip.slice(0, 12)}: SBOM sha256:[0-9a-f]{12}$\n^  main, v1.0 @ ${tip.slice(0, 12)}: code scan: 0 findings$\n^  main, v1.0 @ ${tip.slice(0, 12)}: infrastructure scan: 0 findings$\n^  matched sha256:[0-9a-f]{12}: 1 finding$`,
        "m",
      ),
    );
    expect(runner.submitted.map((request) => request.type)).toEqual(["sbom", "code", "infrastructure", "match"]);

    const again = await fx.runCli(["appsec", "scan", "alpha"], { env: SCAN(), scanRunner: runner });
    expect(again.stdout.trim()).toBe("alpha: up to date (every ref's commit has been scanned)");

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

describe("gitlib appsec issues and aliases", () => {
  const SCAN = () => ({ ...ON, GITLIB_SCAN_REPOS_DIR: fx.gitRoot });

  it("lists a repository's issues with their age, suppresses and unsuppresses one, and shows who did what, when and why", async () => {
    committedRepo("alpha");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    expect((await fx.runCli(["appsec", "scan"], { env: SCAN(), scanRunner: lodashRunner() })).code).toBe(0);

    const listed = await fx.runCli(["appsec", "issues", "list", "alpha"], { env: ON });
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toMatch(/^Open \(1\)$/m);
    const line = listed.stdout.split("\n").find((text) => text.includes("CVE-2021-23337"))!;
    expect(line).toMatch(/^ {2}[0-9a-f]{12} {2}high {6}lodash 4\.17\.20 {2}CVE-2021-23337 {2}package-lock\.json {2}open less than a day$/);
    const handle = line.trim().slice(0, 12);

    const suppressed = await fx.runCli(
      ["appsec", "issues", "suppress", handle.slice(0, 8), "--justification", "vulnerable_code_not_in_execute_path", "--reason", "template() is never called"],
      { env: ON },
    );
    expect(suppressed.code, suppressed.stderr).toBe(0);
    expect(suppressed.stdout).toMatch(new RegExp(`^Recorded: ${handle} is not affected for every copy of its repository, from 20`, "m"));

    const after = await fx.runCli(["appsec", "issues", "list", "alpha"], { env: ON });
    expect(after.stdout).toMatch(/^Open \(0\)$/m);
    expect(after.stdout).toMatch(/^Suppressed \(1\)$/m);
    expect(after.stdout).toMatch(/^ {4}not affected \(vulnerable code not in execute path\), for every copy, by user:cli at .*: template\(\) is never called$/m);

    const refused = await fx.runCli(["appsec", "issues", "suppress", handle, "--status", "affected"], { env: ON });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("an affected statement needs a reason");

    expect((await fx.runCli(["appsec", "issues", "unsuppress", handle, "--reason", "it is called"], { env: ON })).code).toBe(0);
    const shown = await fx.runCli(["appsec", "issues", "show", handle], { env: ON });
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("pkg:npm/lodash in package-lock.json, keyed by GHSA-35jh-r3h4-6jhm");
    expect(shown.stdout).toMatch(/^ {2}alpha: open, at the default-branch tip; 4\.17\.20$/m);
    expect(shown.stdout).toMatch(/^ {2}\S+ {2}gitlib first found /m);
    expect(shown.stdout).toMatch(/^ {2}\S+ {2}user:cli marked it not affected \(vulnerable code not in execute path\)/m);
    expect(shown.stdout).toMatch(/^ {2}\S+ {2}user:cli withdrew the statement: it is called$/m);

    const json = JSON.parse((await fx.runCli(["appsec", "issues", "list", "alpha", "--json"], { env: ON })).stdout) as { issues: Record<string, unknown>[] };
    expect(json.issues).toEqual([expect.objectContaining({ name: "lodash", state: "open", first_advisory: "GHSA-35jh-r3h4-6jhm", manifest: "package-lock.json" })]);

    const sync = await fx.runCli(["appsec", "issues", "sync"], { env: ON });
    expect(sync.stdout.trim()).toBe("Every finding at watched tips and tags is sorted into an issue (1 occurrence).");

    const alias = await fx.runCli(["appsec", "aliases", "different", "GHSA-35jh-r3h4-6jhm", "OSV-1", "--reason", "not the same flaw"], { env: ON });
    expect(alias.code, alias.stderr).toBe(0);
    expect(alias.stdout.trim()).toBe("Recorded: GHSA-35jh-r3h4-6jhm and OSV-1 are different vulnerabilities, whatever the feed's aliases say.");
    expect((await fx.runCli(["appsec", "aliases", "withdraw", "OSV-1", "GHSA-35jh-r3h4-6jhm"], { env: ON })).code).toBe(0);

    const unknown = await fx.runCli(["appsec", "issues", "show", "0000000"], { env: ON });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("There is no issue 0000000.");
  });
});

describe("gitlib appsec code issues and rules", () => {
  const SCAN = () => ({ ...ON, GITLIB_SCAN_REPOS_DIR: fx.gitRoot });
  const finding = (overrides: Partial<CodeFinding> = {}): CodeFinding => ({
    rule: "javascript_eval_rule-eval-with-expression",
    ruleAliases: ["eslint.detect-eval-with-expression"],
    title: "Eval injection",
    severity: "high",
    file: "src/app.js",
    startLine: 4,
    endLine: 4,
    startColumn: 1,
    endColumn: 20,
    fingerprint: "a".repeat(64),
    cwe: ["CWE-95"],
    owasp: [],
    references: [],
    ...overrides,
  });

  it("lists code issues beside dependency issues, shows one, and records and lists rule aliases", async () => {
    const alpha = committedRepo("alpha");
    const tip = git(alpha, "rev-parse", "HEAD");
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const runner = lodashRunner();
    const lodash = runner.scriptFor!;
    runner.scriptFor = (request: JobRequest) => {
      if (request.type === "code") return { result: { ...CODE_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit, findings: [finding()] } };
      if (request.type === "infrastructure") {
        const findings = [
          {
            scanner: "trivy",
            rule: "AWS-0086",
            ruleAliases: [],
            title: "S3 Access block should block public ACL",
            description: null,
            severity: "high" as const,
            type: "terraform",
            file: "main.tf",
            resource: "aws_s3_bucket.logs",
            startLine: 1,
            endLine: 3,
            fingerprint: "b".repeat(64),
            references: [],
          },
        ];
        return { result: { ...INFRA_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit, findings } };
      }
      return lodash(request);
    };
    const scan = await fx.runCli(["appsec", "scan"], { env: SCAN(), scanRunner: runner });
    expect(scan.code, scan.stderr).toBe(0);
    expect(scan.stdout).toContain(`main @ ${tip.slice(0, 12)}: code scan: 1 finding`);

    const listed = await fx.runCli(["appsec", "issues", "list", "alpha"], { env: ON });
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toMatch(/^Code issues$\n^Open \(1\)$/m);
    const line = listed.stdout.split("\n").find((text) => text.includes("Eval injection"))!;
    expect(line).toMatch(/^ {2}[0-9a-f]{12} {2}high {6}Eval injection {2}src\/app\.js:4 {2}javascript_eval_rule-eval-with-expression {2}open less than a day$/);
    const handle = line.trim().slice(0, 12);

    expect(listed.stdout).toMatch(/^Infrastructure issues$\n^Open \(1\)$\n^ {2}[0-9a-f]{12} {2}high {6}S3 Access block should block public ACL {2}main\.tf:1 {2}aws_s3_bucket\.logs {2}AWS-0086 {2}open less than a day$/m);

    const onlyCode = await fx.runCli(["appsec", "issues", "list", "alpha", "--kind", "code", "--json"], { env: ON });
    const json = JSON.parse(onlyCode.stdout) as { issues: Record<string, unknown>[] };
    expect(json.issues).toEqual([expect.objectContaining({ kind: "code", rule: "javascript_eval_rule-eval-with-expression", file: "src/app.js", state: "open" })]);
    expect((await fx.runCli(["appsec", "issues", "list", "alpha", "--kind", "secrets"], { env: ON })).code).toBe(1);

    const shown = await fx.runCli(["appsec", "issues", "show", handle], { env: ON });
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("rule javascript_eval_rule-eval-with-expression (opengrep), first found in src/app.js");
    expect(shown.stdout).toMatch(/^ {2}alpha: open \(high\), at the default-branch tip; src\/app\.js:4$/m);

    expect((await fx.runCli(["appsec", "issues", "suppress", handle, "--status", "fixed", "--reason", "escaped now"], { env: ON })).code).toBe(0);
    expect((await fx.runCli(["appsec", "issues", "list", "alpha", "--kind", "code"], { env: ON })).stdout).toMatch(/^Suppressed \(1\)$/m);

    const alias = await fx.runCli(["appsec", "rules", "alias", "opengrep", "javascript_eval_rule-new", "javascript_eval_rule-eval-with-expression", "--reason", "renamed"], { env: ON });
    expect(alias.code, alias.stderr).toBe(0);
    const rules = await fx.runCli(["appsec", "rules", "list"], { env: ON });
    expect(rules.stdout).toMatch(/^ {2}opengrep: javascript_eval_rule-new is javascript_eval_rule-eval-with-expression {2}\(user:cli, .*\) {2}renamed$/m);
    expect(rules.stdout).toMatch(/^ {2}opengrep {2}javascript_eval_rule-eval-with-expression {2}gitlab-sast-rules v2\.10\.3 {2}stable ids: eslint\.detect-eval-with-expression$/m);
    expect((await fx.runCli(["appsec", "rules", "alias", "opengrep", "javascript_eval_rule-new", "javascript_eval_rule-eval-with-expression", "--withdraw"], { env: ON })).code).toBe(0);
    expect((await fx.runCli(["appsec", "rules", "list"], { env: ON })).stdout).toMatch(/^Rule aliases \(0\)/m);
  });
});
