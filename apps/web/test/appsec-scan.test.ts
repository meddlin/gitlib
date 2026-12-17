import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_PROPERTY, type HealthResponse, type JobEvent, type JobRequest, type JobResult, type JobStatus, type OsvStatus, type ScanRunner } from "@gitlib/appsec";
import { createApplication, type GitLibApp } from "@gitlib/core";
import { applyAppsecEnabled } from "../src/server/appsec.server";
import {
  appsecScheduleRunning,
  buildRepoSecurity,
  buildSbomPackages,
  buildSecurityOverview,
  setScanRunnerFactory,
  settleScanNow,
  startScanNow,
  stopAppsecBackground,
  syncAppsecBackground,
} from "../src/server/appsec-scan.server";
import { setForgeClientFactory, syncBeforeScan, syncFromWeb, watchFromWeb } from "../src/server/appsec-watch.server";
import { mergeFromWeb, settleIssueSort, suppressFromWeb, unmergeFromWeb, withdrawFromWeb } from "../src/server/appsec-issues.server";

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

/** lodash command injection, shaped like the OSV record OSV-Scanner's report carries. */
const GHSA_LODASH = {
  id: "GHSA-35jh-r3h4-6jhm",
  modified: "2024-03-01T12:00:00Z",
  published: "2021-02-15T21:05:44Z",
  aliases: ["CVE-2021-23337"],
  summary: "Command Injection in lodash",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" }],
  affected: [{ package: { ecosystem: "npm", name: "lodash" } }],
  database_specific: { severity: "HIGH" },
};

const DB = {
  ecosystem: "npm",
  sha256: "d".repeat(64),
  sizeBytes: 1,
  downloadedAt: "2026-12-14T11:00:00.000Z",
  sourceUrl: "https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip",
  feedNewest: null,
};

/**
 * A scan runner in memory: Syft lists the project itself (marked by the runner, as package-lock.json's root is), lodash
 * 4.17.20 and a vendored file; OSV-Scanner knows one lodash advisory.
 */
class FakeRunner implements ScanRunner {
  readonly submitted: JobRequest[] = [];
  private readonly results = new Map<string, JobResult>();

  async submit(request: JobRequest): Promise<{ jobId: string }> {
    this.submitted.push(request);
    const times = { startedAt: "2026-12-15T12:00:00.000Z", finishedAt: "2026-12-15T12:00:02.000Z" };
    if (request.type === "infrastructure") {
      this.results.set(request.jobId, {
        jobId: request.jobId,
        type: "infrastructure",
        repo: request.repo,
        commit: request.commit,
        tools: [{ name: "trivy", version: "0.77.0" }],
        rules: null,
        findings: [],
        baseImages: [],
        unresolvedImages: [],
        errors: {},
        base: null,
        renames: null,
        skippedSymlinks: 0,
        startedAt: "2026-12-15T12:00:00.000Z",
        finishedAt: "2026-12-15T12:00:02.000Z",
      });
      return { jobId: request.jobId };
    }
    if (request.type === "code") {
      this.results.set(request.jobId, {
        jobId: request.jobId,
        type: "code",
        repo: request.repo,
        commit: request.commit,
        tool: { name: "opengrep", version: "2.1.0" },
        rules: { name: "gitlab-sast-rules", version: "v2.10.3", commit: null, count: 400 },
        findings: [
          {
            rule: "javascript_eval_rule-eval-with-expression",
            ruleAliases: [],
            title: "Eval injection",
            severity: "high",
            file: "src/app.js",
            startLine: 3,
            endLine: 3,
            startColumn: 1,
            endColumn: 12,
            fingerprint: "e".repeat(64),
            cwe: ["CWE-95"],
            owasp: [],
            references: [],
          },
        ],
        errors: {},
        base: null,
        renames: null,
        skippedSymlinks: 0,
        startedAt: "2026-12-15T12:00:00.000Z",
        finishedAt: "2026-12-15T12:00:02.000Z",
      });
      return { jobId: request.jobId };
    }
    this.results.set(
      request.jobId,
      request.type === "sbom"
        ? {
            jobId: request.jobId,
            type: "sbom",
            repo: request.repo,
            commit: request.commit,
            tool: { name: "syft", version: "1.57.2" },
            format: "cyclonedx-json",
            sbom: {
              bomFormat: "CycloneDX",
              specVersion: "1.6",
              components: [
                {
                  type: "library",
                  name: "widget",
                  version: "1.0.0",
                  purl: "pkg:npm/widget@1.0.0",
                  properties: [
                    { name: "syft:location:0:path", value: "/package-lock.json" },
                    { name: PROJECT_PROPERTY, value: "package-lock.json: the root project, a workspace or a local directory" },
                  ],
                },
                { type: "library", name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", properties: [{ name: "syft:location:0:path", value: "/package-lock.json" }] },
                { type: "library", name: "vendored", version: "1.0", properties: [{ name: "syft:location:0:path", value: "/vendor/lib.so" }] },
              ],
            },
            skippedSymlinks: 0,
            ...times,
          }
        : request.type === "secrets"
          ? {
              jobId: request.jobId,
              type: "secrets",
              repo: request.repo,
              include: request.include,
              exclude: request.exclude,
              missingExclude: [],
              tool: { name: "gitleaks", version: "8.30.1" },
              keyId: request.keyId,
              commits: 2,
              findings: [],
              ...times,
            }
          : {
            jobId: request.jobId,
            type: "match",
            tool: { name: "osv-scanner", version: "2.7.1" },
            databases: [DB],
            unchecked: [],
            outcome: "vulnerabilities",
            report: { results: [{ packages: [{ package: { name: "lodash", version: "4.17.20", ecosystem: "npm" }, vulnerabilities: [GHSA_LODASH] }] }] },
            ...times,
          },
    );
    return { jobId: request.jobId };
  }
  async status(jobId: string): Promise<JobStatus | null> {
    const request = this.submitted.find((item) => item.jobId === jobId);
    return request ? { jobId, type: request.type, state: "succeeded", queuedAt: "2026-12-15T12:00:00.000Z" } : null;
  }
  async *events(): AsyncGenerator<JobEvent> {
    yield { type: "done", state: "succeeded" };
  }
  async result(jobId: string): Promise<JobResult | null> {
    return this.results.get(jobId) ?? null;
  }
  async cancel(): Promise<JobStatus | null> {
    return null;
  }
  async health(): Promise<HealthResponse> {
    throw new Error("not used");
  }
  async refreshOsv(): Promise<OsvStatus> {
    throw new Error("not used");
  }
}

let base: string;
let gitRoot: string;
let runner: FakeRunner;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-scan-")));
  gitRoot = path.join(base, "git");
  fs.mkdirSync(gitRoot);
  runner = new FakeRunner();
  setScanRunnerFactory(() => runner);
  setForgeClientFactory(() => ({ providerFor: () => null, repository: async () => null, releases: async () => ({ releases: [], complete: true }) }));
  // The runner reads repositories from the test's scan root, as it reads GITLIB_REPOS in Compose.
  vi.stubEnv("GITLIB_SCAN_REPOS_DIR", gitRoot);
});
afterEach(async () => {
  await settleScanNow();
  stopAppsecBackground();
  setScanRunnerFactory(undefined);
  setForgeClientFactory(undefined);
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

function makeApp(appsec: boolean): GitLibApp {
  const home = path.join(base, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `roots = ["${gitRoot}"]\n\n[search]\nenabled = false\n\n[appsec]\nenabled = ${appsec}\n`);
  return createApplication({ GITLIB_HOME: home }, undefined, null, null, null);
}

function repo(name: string): string {
  const dir = path.join(gitRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", dir]);
  execFileSync("git", ["-C", dir, ...IDENTITY, "commit", "--quiet", "--allow-empty", "-m", "first"]);
  execFileSync("git", ["-C", dir, "tag", "v1.0"]);
  execFileSync("git", ["-C", dir, ...IDENTITY, "commit", "--quiet", "--allow-empty", "-m", "second"]);
  return dir;
}

describe("scanning from the web app", () => {
  it("Scan now scans the watched repos in the background, and the pages show their SBOMs and vulnerable packages", async () => {
    repo("widget");
    const app = makeApp(true);
    app.refresh();
    await watchFromWeb(["widget"], app);

    const before = buildSecurityOverview(app);
    expect(before.coverage).toEqual([expect.objectContaining({ path: "widget", status: "not-scanned", tip: expect.objectContaining({ state: "not-scanned" }) })]);
    expect(before.packages).toEqual([]);

    expect(startScanNow(null, app)).toBeNull();
    expect(startScanNow(null, app)).toBe("A scan started from this page is still running.");
    expect(buildSecurityOverview(app).schedule.scanNow).toMatchObject({ copy: null });
    await settleScanNow();

    // The tip and the tag, through the runner's repos folder; two commits with the same dependencies: one SBOM, matched once.
    expect(
      runner.submitted.flatMap((request) =>
        request.type === "match" ? ["match"] : request.type === "sbom" || request.type === "secrets" ? [`${request.type} ${request.repo.path}`] : [],
      ),
    ).toEqual(["sbom widget", "sbom widget", "match", "secrets widget"]);
    expect(runner.submitted.filter((request) => request.type === "code")).toHaveLength(2);
    expect(runner.submitted.filter((request) => request.type === "infrastructure")).toHaveLength(2);

    const overview = buildSecurityOverview(app);
    expect(overview.schedule.scanNow).toBeNull();
    expect(overview.schedule.lastPass).toMatchObject({ outcome: "ok", trigger: "web" });
    expect(overview.coverage[0]).toMatchObject({ status: "scanned", tip: { name: "main", state: "vulnerable", vulnerable: 1, worst: "high" }, tags: { total: 1, scanned: 1 } });
    expect(overview.packages).toEqual([
      expect.objectContaining({ name: "lodash", version: "4.17.20", vulnerability: expect.objectContaining({ displayId: "CVE-2021-23337" }), repos: [expect.objectContaining({ path: "widget" })] }),
    ]);
    expect(overview.bySeverity.high).toBe(1);

    const tab = buildRepoSecurity("widget", app);
    expect(tab).toMatchObject({ watched: true, path: "widget", canScan: true, scanning: null });
    expect(tab.commits.map((commit) => [commit.refs.map((ref) => ref.name), commit.state])).toEqual([
      [["main"], "vulnerable"],
      [["v1.0"], "vulnerable"],
    ]);
    const tip = tab.commits[0]!;
    expect(tip.sbom).toMatchObject({ generator: "syft 1.57.2", components: 3, unmatchable: 1, projects: 1 });
    expect(tip.match).toMatchObject({ matcher: "osv-scanner 2.7.1", complete: true, databases: [{ ecosystem: "npm", sha256: DB.sha256, downloadedAt: DB.downloadedAt }] });
    expect(tip.packages[0]!.vulnerabilities[0]!.advisories.map((advisory) => advisory.id)).toEqual(["GHSA-35jh-r3h4-6jhm"]);

    const sbom = buildSbomPackages(tip.sbom!.sha256, app);
    expect(sbom.packages.map((pkg) => pkg.purl)).toEqual(["pkg:npm/lodash@4.17.20"]);
    expect(sbom.unmatchable).toEqual([expect.objectContaining({ name: "vendored", locations: ["/vendor/lib.so"] })]);
    expect(sbom.projects).toEqual([{ name: "widget", version: "1.0.0", purl: "pkg:npm/widget@1.0.0", locations: ["/package-lock.json"] }]);
    // The project itself was not sent to the matcher.
    const match = runner.submitted.find((request) => request.type === "match");
    expect(JSON.stringify(match)).not.toContain("pkg:npm/widget@1.0.0");
  });

  it("shows dependency issues on both pages, and records triage from the web as the person who did it", async () => {
    repo("widget");
    const app = makeApp(true);
    app.refresh();
    await watchFromWeb(["widget"], app);
    expect(startScanNow(null, app)).toBeNull();
    await settleScanNow();

    const overview = buildSecurityOverview(app);
    expect(overview.issues).toMatchObject({ unsorted: 0, suppressed: 0 });
    expect(overview.issues.kinds.find((kind) => kind.kind === "dependency")).toMatchObject({ total: 1, open: { high: 1 } });
    expect(overview.issues.open).toEqual([
      expect.objectContaining({ name: "lodash", displayId: "CVE-2021-23337", manifest: "package-lock.json", state: "open", repos: [expect.objectContaining({ path: "widget" })] }),
    ]);
    const tab = buildRepoSecurity("widget", app);
    const issue = tab.issues!.issues[0]!;
    expect(issue).toMatchObject({ state: "open", tip: true, tags: ["v1.0"], history: [expect.objectContaining({ type: "first-seen" })] });

    const written = suppressFromWeb(
      { issue: issue.issue, status: "not_affected", justification: "vulnerable_code_not_present", reason: "Vendored copy is patched.", validFrom: null, validTo: null, copy: null },
      app,
    );
    expect(written).toMatchObject({ issue: issue.issue, scope: "lineage", backdated: false });
    const suppressed = buildRepoSecurity("widget", app).issues!.issues[0]!;
    expect(suppressed).toMatchObject({ state: "suppressed", statement: { status: "not_affected", actor: "user:web", reason: "Vendored copy is patched." } });
    expect(buildSecurityOverview(app).issues).toMatchObject({ open: [], suppressed: 1 });
    expect(buildSecurityOverview(app).issues.findings).toHaveLength(1);
    expect(buildRepoSecurity("widget", app).issues!.log.map((event) => [event.type, event.actor])).toEqual([["statement", "user:web"]]);

    // OpenVEX's rules are checked where the statement is recorded.
    expect(() => suppressFromWeb({ issue: issue.issue, status: "affected", justification: null, reason: null, validFrom: null, validTo: null, copy: null }, app)).toThrow(
      /needs a reason/,
    );
    withdrawFromWeb({ issue: issue.issue, copy: null, reason: null }, app);
    expect(buildRepoSecurity("widget", app).issues!.issues[0]!.state).toBe("open");
    expect(() => mergeFromWeb({ issue: issue.issue, into: issue.issue, reason: null }, app)).toThrow(/already triaged/);
    expect(() => unmergeFromWeb({ issue: issue.issue, reason: null }, app)).toThrow(/not merged/);
    await settleIssueSort();
  });

  it("shows code issues on the repo tab and beside dependency issues on the Security page, and triages them the same way", async () => {
    repo("widget");
    const app = makeApp(true);
    app.refresh();
    await watchFromWeb(["widget"], app);
    expect(startScanNow(null, app)).toBeNull();
    await settleScanNow();

    const tab = buildRepoSecurity("widget", app);
    expect(tab.commits[0]!.code).toMatchObject({ findings: 1, tools: "opengrep 2.1.0", rules: "gitlab-sast-rules v2.10.3", errors: 0, renames: null });
    expect(tab.codeIssues).toMatchObject({ kind: "code", unsorted: 0 });
    const issue = tab.codeIssues!.issues[0]!;
    expect(issue).toMatchObject({ title: "Eval injection", severity: { level: "high" }, file: "src/app.js", state: "open", tip: true, tags: ["v1.0"] });
    expect(tab.attempts.map((attempt) => attempt.scanner).sort()).toEqual(["code", "code", "infrastructure", "infrastructure", "sbom", "sbom"]);

    const overview = buildSecurityOverview(app);
    expect(overview.issues.kinds.map((kind) => [kind.kind, kind.total])).toEqual([
      ["dependency", 1],
      ["code", 1],
    ]);
    expect(overview.issues.findings).toEqual([expect.objectContaining({ issue: issue.issue, repos: [expect.objectContaining({ path: "widget" })] })]);

    suppressFromWeb({ issue: issue.issue, status: "not_affected", justification: "vulnerable_code_not_in_execute_path", reason: null, validFrom: null, validTo: null, copy: null }, app);
    expect(buildRepoSecurity("widget", app).codeIssues!.issues[0]).toMatchObject({ state: "suppressed", statement: { actor: "user:web" } });
    expect(buildSecurityOverview(app).issues.kinds.find((kind) => kind.kind === "code")).toMatchObject({ total: 0, suppressed: 1 });
    await settleIssueSort();
  });

  it("says a repository that is not watched is not scanned", () => {
    repo("loose");
    const app = makeApp(true);
    app.refresh();
    expect(buildRepoSecurity("loose", app)).toMatchObject({ watched: false, commits: [] });
  });

  it("starts the scan schedule only while appsec is on, and stops it when appsec is turned off", () => {
    const app = makeApp(false);
    syncAppsecBackground(app);
    expect(appsecScheduleRunning()).toBe(false);
    applyAppsecEnabled(true, app);
    expect(appsecScheduleRunning()).toBe(true);
    applyAppsecEnabled(false, app);
    expect(appsecScheduleRunning()).toBe(false);
    // Its first look at the clock found no appsec.db, so it created none and sent nothing.
    expect(fs.existsSync(app.config.appsecDbPath)).toBe(false);
    expect(runner.submitted).toEqual([]);
  });

  it("runs the identity sync a scan starts with after a Sync now that is running, never beside it", async () => {
    repo("widget");
    const app = makeApp(true);
    app.refresh();
    await watchFromWeb(["widget"], app);
    await Promise.all([syncFromWeb(app), syncBeforeScan(app, "schedule"), syncFromWeb(app)]);
    const { openAppsecDatabase } = await import("@gitlib/appsec");
    const syncs = openAppsecDatabase(app.config)
      .listRuns({ kind: "job" })
      .filter((run) => run.actor === "job:identity-sync" && run.source.startsWith("gitlib identities"))
      .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
    for (let index = 1; index < syncs.length; index++) expect(syncs[index]!.startedAt > syncs[index - 1]!.endedAt!).toBe(true);
    // The first is the sync watching it started; then the three, one after another, in the order asked.
    expect(syncs.map((run) => run.detail?.["trigger"])).toEqual(["web", "web", "schedule", "web"]);
  });
});
