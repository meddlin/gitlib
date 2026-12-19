import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRecord, type JobRequest } from "@gitlib/appsec";
import { GHSA_LODASH, matchResult, osvReport, syftDocument } from "../../../packages/appsec/test/dependencies-fixtures.js";
import { FakeScanRunner, SBOM_RESULT } from "../../../packages/appsec/test/scan-runner-fixtures.js";
import { Fixture } from "./fixture.js";

let fx: Fixture;
beforeEach(() => {
  fx = new Fixture();
  fx.writeConfig();
});
afterEach(() => fx.cleanup());

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...IDENTITY, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();

const OFF = { GITLIB_APPSEC_ENABLED: "false" };
const ON = { GITLIB_APPSEC_ENABLED: "true" };

/** alpha: lodash 4.17.19, then 4.17.20 from "upgrade lodash" on; v1.0 at the tip. Returns each commit's lodash. */
function alpha(): { lodashAt: Map<string, string>; upgrade: string; tip: string } {
  const repo = path.join(fx.gitRoot, "alpha");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo], { stdio: "pipe" });
  const lodashAt = new Map<string, string>();
  const commit = (version: string, message: string) => {
    fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version } } }));
    git(repo, "add", "package-lock.json");
    git(repo, "commit", "--quiet", "-m", message);
    const sha = git(repo, "rev-parse", "HEAD");
    lodashAt.set(sha, version);
    return sha;
  };
  commit("4.17.19", "add lodash");
  const upgrade = commit("4.17.20", "upgrade lodash");
  git(repo, "tag", "v1.0");
  return { lodashAt, upgrade, tip: upgrade };
}

/** Syft lists the lodash each commit's lockfile has; OSV-Scanner knows one advisory for 4.17.20. */
function runnerFor(lodashAt: Map<string, string>): FakeScanRunner {
  const runner = new FakeScanRunner();
  runner.scriptFor = (request: JobRequest) => {
    if (request.type === "sbom") {
      const version = lodashAt.get(request.commit) ?? "0.0.0";
      const sbom = syftDocument([{ name: "lodash", version, purl: `pkg:npm/lodash@${version}`, locations: ["/package-lock.json"] }]);
      return { result: { ...SBOM_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit, sbom } };
    }
    if (request.type !== "match") return undefined;
    const affected = Array.isArray(request.sbom.components) && request.sbom.components.some((c) => isRecord(c) && c.version === "4.17.20");
    return { result: matchResult(osvReport(affected ? [{ name: "lodash", version: "4.17.20", ecosystem: "npm", vulnerabilities: [GHSA_LODASH] }] : []), { jobId: request.jobId }) };
  };
  return runner;
}

describe("gitlib appsec cve and release-report", () => {
  it.each([
    [["cve", "CVE-2021-23337"], "appsec cve"],
    [["release-report", "alpha", "v1.0"], "appsec release-report"],
  ])("gitlib appsec %j says appsec is off and touches nothing", async (args, words) => {
    const result = await fx.runCli(["appsec", ...args], { env: OFF });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`Application security is off, so \`gitlib ${words}\` does nothing.`);
    expect(fs.existsSync(path.join(fx.appHome, "appsec.db"))).toBe(false);
  });

  it("finds the watched repos a CVE affects by any alias, with since when, and reports on a release", async () => {
    const { lodashAt, upgrade, tip } = alpha();
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const scan = await fx.runCli(["appsec", "scan"], { env: { ...ON, GITLIB_SCAN_REPOS_DIR: fx.gitRoot }, scanRunner: runnerFor(lodashAt) });
    expect(scan.code, scan.stderr).toBe(0);

    const cve = await fx.runCli(["appsec", "cve", "ghsa-35jh-r3h4-6jhm"], { env: ON });
    expect(cve.code, cve.stderr).toBe(0);
    expect(cve.stdout).toMatch(/^CVE-2021-23337 {2}high \(CVSS 7\.2\) {2}Command Injection in lodash$/m);
    expect(cve.stdout).toContain("  also GHSA-35jh-r3h4-6jhm; published 2021-02-15; npm");
    expect(cve.stdout).toContain("Affected: 1 of 1 watched repository");
    expect(cve.stdout).toMatch(new RegExp(`^alpha {2}at the default-branch tip\n {2}main, v1\\.0 @ ${tip.slice(0, 12)} {2}lodash 4\\.17\\.20$`, "m"));
    expect(cve.stdout).toMatch(new RegExp(`^ {2}lodash 4\\.17\\.20 in package-lock\\.json: since \\d{4}-\\d{2}-\\d{2} \\(${upgrade.slice(0, 12)} "upgrade lodash"\\)$`, "m"));

    const json = JSON.parse((await fx.runCli(["appsec", "cve", "CVE-2021-23337", "--json"], { env: ON })).stdout) as {
      vulnerability: Record<string, unknown>;
      affected: { path: string; since_when: Record<string, unknown>[] }[];
    };
    expect(json.vulnerability).toMatchObject({ display_id: "CVE-2021-23337", ids: ["CVE-2021-23337", "GHSA-35jh-r3h4-6jhm"] });
    expect(json.affected[0]!.since_when).toEqual([expect.objectContaining({ known: true, commit: upgrade, bound: "exact", subject: "upgrade lodash" })]);

    // As gitlib knew it before the scan: it held no such advisory.
    const before = await fx.runCli(["appsec", "cve", "CVE-2021-23337", "--as-of", "2000-01-01T00:00:00Z"], { env: ON });
    expect(before.stdout).toContain("As gitlib knew it at 2000-01-01T00:00:00.000Z.");
    expect(before.stdout).toContain("No match run has reported an advisory with the id or alias CVE-2021-23337");
    const bad = await fx.runCli(["appsec", "cve", "not an id"], { env: ON });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("is not an advisory id");

    const report = await fx.runCli(["appsec", "release-report", "alpha", "v1.0"], { env: ON });
    expect(report.code, report.stderr).toBe(0);
    expect(report.stdout).toContain(`alpha v1.0 @ ${tip.slice(0, 12)}`);
    expect(report.stdout).toContain(": the date on the tag, which was there before gitlib watched the repo (approximate).");
    expect(report.stdout).toContain("What gitlib knew at ship time: not scanned by ship time");
    expect(report.stdout).toMatch(/^Known now \(.*\): 1 vulnerability\n {2}high {6}lodash 4\.17\.20 \(npm\) {2}CVE-2021-23337 \(GHSA-35jh-r3h4-6jhm\)$/m);
    expect(report.stdout).toMatch(/^ {2}high {6}lodash 4\.17\.20 \(npm\) {2}CVE-2021-23337 {2}public at ship time$/m);
    const reportJson = JSON.parse((await fx.runCli(["appsec", "release-report", "alpha", "v1.0", "--json"], { env: ON })).stdout) as Record<string, unknown>;
    expect(reportJson).toMatchObject({ tag: "v1.0", approximate: true, knew_at_ship_time: { state: "not-scanned" }, public_at_ship_time: { reconstructed: true } });
    const missing = await fx.runCli(["appsec", "release-report", "alpha", "v9"], { env: ON });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("gitlib has no release v9 of alpha");
  });

  it("says what is not known, rather than nothing, when the tip's SBOM could not be matched", async () => {
    const { lodashAt } = alpha();
    const runner = runnerFor(lodashAt);
    const sboms = runner.scriptFor!;
    runner.scriptFor = (request) =>
      request.type === "match"
        ? { streams: [[{ type: "done", state: "failed", error: "osv-scanner failed (exit code 2): panic: unsupported ecosystem GitHub Actions" }]] }
        : sboms(request);
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const scan = await fx.runCli(["appsec", "scan"], { env: { ...ON, GITLIB_SCAN_REPOS_DIR: fx.gitRoot }, scanRunner: runner });
    expect(scan.code).toBe(1);

    const report = await fx.runCli(["appsec", "release-report", "alpha", "v1.0"], { env: ON });
    expect(report.code, report.stderr).toBe(0);
    expect(report.stdout).toContain("Known now (");
    // The match failed: the report says so, rather than "not matched yet".
    expect(report.stdout).toContain("Learned since shipping: not known: matching the commit's SBOM failed (");
    expect(report.stdout).not.toContain("Learned since shipping: nothing");

    const issues = await fx.runCli(["appsec", "issues", "list", "alpha"], { env: ON });
    expect(issues.code, issues.stderr).toBe(0);
    expect(issues.stdout).toContain("Open (0)\n  Not known: matching the default-branch tip against advisories failed (see `gitlib appsec results alpha`).");
    const json = JSON.parse((await fx.runCli(["appsec", "issues", "list", "alpha", "--json"], { env: ON })).stdout) as Record<string, unknown>;
    expect(json).toMatchObject({ tip_state: "match-failed", issues: [] });
  });
});
