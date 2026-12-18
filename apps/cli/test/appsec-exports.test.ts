import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRecord, type JobRequest } from "@gitlib/appsec";
import { GHSA_LODASH, matchResult, osvReport, syftDocument } from "../../../packages/appsec/test/dependencies-fixtures.js";
import { FakeScanRunner, SBOM_RESULT } from "../../../packages/appsec/test/scan-runner-fixtures.js";
import { schemaErrors } from "../../../packages/appsec/test/schemas/validate.js";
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

/** alpha: v1.0 has lodash 4.17.20 (one advisory); the tip has 4.17.21 and left-pad. */
function alpha(): Map<string, Record<string, string>> {
  const repo = path.join(fx.gitRoot, "alpha");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo], { stdio: "pipe" });
  const packagesAt = new Map<string, Record<string, string>>();
  const commit = (packages: Record<string, string>, message: string) => {
    fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
    git(repo, "add", "package-lock.json");
    git(repo, "commit", "--quiet", "-m", message);
    const sha = git(repo, "rev-parse", "HEAD");
    packagesAt.set(sha, packages);
    return sha;
  };
  commit({ lodash: "4.17.20" }, "add lodash");
  git(repo, "tag", "v1.0");
  commit({ lodash: "4.17.21", "left-pad": "1.3.0" }, "upgrade lodash");
  return packagesAt;
}

function runnerFor(packagesAt: Map<string, Record<string, string>>): FakeScanRunner {
  const runner = new FakeScanRunner();
  runner.scriptFor = (request: JobRequest) => {
    if (request.type === "sbom") {
      const packages = packagesAt.get(request.commit) ?? {};
      const sbom = syftDocument(
        Object.entries(packages).map(([name, version]) => ({ name, version, purl: `pkg:npm/${name}@${version}`, locations: ["/package-lock.json"], licenses: ["MIT"] })),
      );
      return { result: { ...SBOM_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit, sbom } };
    }
    if (request.type !== "match") return undefined;
    const affected = Array.isArray(request.sbom.components) && request.sbom.components.some((c) => isRecord(c) && c.name === "lodash" && c.version === "4.17.20");
    return { result: matchResult(osvReport(affected ? [{ name: "lodash", version: "4.17.20", ecosystem: "npm", vulnerabilities: [GHSA_LODASH] }] : []), { jobId: request.jobId }) };
  };
  return runner;
}

describe("gitlib appsec sbom, sbom-diff and export", () => {
  it.each([
    [["sbom", "alpha"], "appsec sbom"],
    [["sbom-diff", "alpha", "v1.0", "tip"], "appsec sbom-diff"],
    [["export", "findings"], "appsec export"],
  ])("gitlib appsec %j says appsec is off and touches nothing", async (args, words) => {
    const result = await fx.runCli(["appsec", ...args], { env: OFF });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`Application security is off, so \`gitlib ${words}\` does nothing.`);
    expect(fs.existsSync(path.join(fx.appHome, "appsec.db"))).toBe(false);
  });

  it("shows a commit's SBOM, the difference between two releases, and exports that validate", async () => {
    const packagesAt = alpha();
    expect((await fx.runCli(["appsec", "watch", "add", "alpha"], { env: ON })).code).toBe(0);
    const scan = await fx.runCli(["appsec", "scan"], { env: { ...ON, GITLIB_SCAN_REPOS_DIR: fx.gitRoot }, scanRunner: runnerFor(packagesAt) });
    expect(scan.code, scan.stderr).toBe(0);

    const sbom = await fx.runCli(["appsec", "sbom", "alpha", "v1.0"], { env: ON });
    expect(sbom.code, sbom.stderr).toBe(0);
    expect(sbom.stdout).toMatch(/^alpha v1\.0 @ [0-9a-f]{12}$/m);
    expect(sbom.stdout).toContain("lodash 4.17.20  pkg:npm/lodash@4.17.20  MIT  /package-lock.json");
    const sbomJson = JSON.parse((await fx.runCli(["appsec", "sbom", "alpha", "--json"], { env: ON })).stdout);
    expect(sbomJson.packages.map((pkg: { name: string }) => pkg.name).sort()).toEqual(["left-pad", "lodash"]);

    const diff = await fx.runCli(["appsec", "sbom-diff", "alpha", "v1.0", "tip"], { env: ON });
    expect(diff.code, diff.stderr).toBe(0);
    expect(diff.stdout).toContain("Packages: 1 added, 0 removed, 1 changed, 0 unchanged");
    expect(diff.stdout).toContain("  + left-pad 1.3.0  package-lock.json");
    expect(diff.stdout).toContain("  ~ lodash 4.17.20 → 4.17.21  package-lock.json");
    expect(diff.stdout).toMatch(/fixed {6}[0-9a-f]{12} {2}dependency {2}high {2}lodash 4\.17\.20 CVE-2021-23337/);

    const cdx = await fx.runCli(["appsec", "export", "sbom", "alpha", "v1.0"], { env: ON });
    expect(cdx.code, cdx.stderr).toBe(0);
    expect(schemaErrors("cyclonedx", JSON.parse(cdx.stdout))).toEqual([]);
    const spdx = await fx.runCli(["appsec", "export", "sbom", "alpha", "--format", "spdx"], { env: ON });
    expect(schemaErrors("spdx", JSON.parse(spdx.stdout))).toEqual([]);
    const sarif = await fx.runCli(["appsec", "export", "findings", "alpha"], { env: ON });
    expect(sarif.code, sarif.stderr).toBe(0);
    expect(schemaErrors("sarif", JSON.parse(sarif.stdout))).toEqual([]);

    // To a folder, under the export's own name.
    const out = path.join(fx.appHome, "out");
    fs.mkdirSync(out);
    const csv = await fx.runCli(["appsec", "export", "findings", "--format", "csv", "-o", out], { env: ON });
    expect(csv.code, csv.stderr).toBe(0);
    expect(csv.stdout).toContain(`Wrote ${path.join(out, "all-repositories.findings.csv")}`);
    expect(fs.readFileSync(path.join(out, "all-repositories.findings.csv"), "utf8")).toMatch(/^repository,kind,issue,/);

    // No statement yet: OpenVEX needs one.
    const vex = await fx.runCli(["appsec", "export", "vex", "alpha"], { env: ON });
    expect(vex.code).toBe(1);
    expect(vex.stderr).toContain("an OpenVEX document needs at least one");
    const issue = /fixed {6}([0-9a-f]{12})/.exec(diff.stdout)![1]!;
    expect((await fx.runCli(["appsec", "issues", "suppress", issue, "--justification", "vulnerable_code_not_present"], { env: ON })).code).toBe(0);
    const vexNow = await fx.runCli(["appsec", "export", "vex"], { env: ON });
    expect(vexNow.code, vexNow.stderr).toBe(0);
    expect(schemaErrors("openvex", JSON.parse(vexNow.stdout))).toEqual([]);

    const unknown = await fx.runCli(["appsec", "sbom", "alpha", "v9"], { env: ON });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('"v9" names no tag');
  });
});
