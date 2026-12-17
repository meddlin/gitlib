import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSinceWhenCache, runScanPass, type HealthResponse, type JobEvent, type JobRequest, type JobResult, type JobStatus, type OsvStatus, type ScanRunner } from "@gitlib/appsec";
import { createApplication, type GitLibApp } from "@gitlib/core";
import { applyAppsecEnabled } from "../src/server/appsec.server";
import { buildCveExposure, buildReleaseChoices, buildReleaseReport } from "../src/server/appsec-reports.server";
import { scanContext, setScanRunnerFactory, stopAppsecBackground } from "../src/server/appsec-scan.server";
import { setForgeClientFactory, watchFromWeb } from "../src/server/appsec-watch.server";

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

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

/** A scan runner in memory: Syft lists the lodash each commit's lockfile has; OSV-Scanner knows the 4.17.20 advisory. */
class FakeRunner implements ScanRunner {
  readonly submitted: JobRequest[] = [];
  private readonly results = new Map<string, JobResult>();
  constructor(private readonly lodashAt: (commit: string) => string) {}

  async submit(request: JobRequest): Promise<{ jobId: string }> {
    this.submitted.push(request);
    const times = { startedAt: "2026-12-15T12:00:00.000Z", finishedAt: "2026-12-15T12:00:02.000Z" };
    if (request.type === "sbom") {
      const version = this.lodashAt(request.commit);
      this.results.set(request.jobId, {
        jobId: request.jobId,
        type: "sbom",
        repo: request.repo,
        commit: request.commit,
        tool: { name: "syft", version: "1.57.2" },
        format: "cyclonedx-json",
        sbom: {
          bomFormat: "CycloneDX",
          specVersion: "1.6",
          components: [{ type: "library", name: "lodash", version, purl: `pkg:npm/lodash@${version}`, properties: [{ name: "syft:location:0:path", value: "/package-lock.json" }] }],
        },
        skippedSymlinks: 0,
        ...times,
      });
    } else if (request.type === "infrastructure") {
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
        ...times,
      });
    } else if (request.type === "code") {
      this.results.set(request.jobId, {
        jobId: request.jobId,
        type: "code",
        repo: request.repo,
        commit: request.commit,
        tool: { name: "opengrep", version: "2.1.0" },
        rules: { name: "gitlab-sast-rules", version: "v2.10.3", commit: null, count: 400 },
        findings: [],
        errors: {},
        base: null,
        renames: null,
        skippedSymlinks: 0,
        ...times,
      });
    } else {
      const components = (request.sbom.components ?? []) as { version?: string }[];
      const affected = components.some((component) => component.version === "4.17.20");
      this.results.set(request.jobId, {
        jobId: request.jobId,
        type: "match",
        tool: { name: "osv-scanner", version: "2.7.1" },
        databases: [{ ecosystem: "npm", sha256: "d".repeat(64), sizeBytes: 1, downloadedAt: "2026-12-14T11:00:00.000Z", sourceUrl: "https://example.test/npm/all.zip", feedNewest: null }],
        unchecked: [],
        outcome: affected ? "vulnerabilities" : "clean",
        report: { results: affected ? [{ packages: [{ package: { name: "lodash", version: "4.17.20", ecosystem: "npm" }, vulnerabilities: [GHSA_LODASH] }] }] : [] },
        ...times,
      });
    }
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
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-reports-")));
  gitRoot = path.join(base, "git");
  fs.mkdirSync(gitRoot);
  setForgeClientFactory(() => ({ providerFor: () => null, repository: async () => null, releases: async () => ({ releases: [], complete: true }) }));
  vi.stubEnv("GITLIB_SCAN_REPOS_DIR", gitRoot);
  clearSinceWhenCache();
});
afterEach(() => {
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

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...IDENTITY, ...args], { encoding: "utf-8" }).trim();

/** widget: lodash 4.17.19 first, 4.17.20 from "upgrade lodash" on, tagged v1.0 at the tip. */
function widget(): { lodashAt: Map<string, string>; upgrade: string } {
  const dir = path.join(gitRoot, "widget");
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", dir]);
  const lodashAt = new Map<string, string>();
  const commit = (version: string, message: string) => {
    fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version } } }));
    git(dir, "add", "package-lock.json");
    git(dir, "commit", "--quiet", "-m", message);
    const sha = git(dir, "rev-parse", "HEAD");
    lodashAt.set(sha, version);
    return sha;
  };
  commit("4.17.19", "add lodash");
  const upgrade = commit("4.17.20", "upgrade lodash");
  git(dir, "commit", "--quiet", "--allow-empty", "-m", "docs");
  lodashAt.set(git(dir, "rev-parse", "HEAD"), "4.17.20");
  git(dir, "tag", "v1.0");
  return { lodashAt, upgrade };
}

describe("the CVE search and release report pages (server)", () => {
  it("answer 404 while appsec is off", () => {
    const app = makeApp(false);
    expect(() => buildCveExposure("CVE-2021-23337", app)).toThrow("Not found.");
    expect(() => buildReleaseChoices(app)).toThrow("Not found.");
    expect(() => buildReleaseReport("widget", "v1.0", app)).toThrow("Not found.");
  });

  it("find the watched repos a CVE affects, with since when, and report on a release", async () => {
    const { lodashAt, upgrade } = widget();
    const runner = new FakeRunner((commit) => lodashAt.get(commit) ?? "0.0.0");
    setScanRunnerFactory(() => runner);
    const app = makeApp(true);
    app.refresh();
    await watchFromWeb(["widget"], app);
    await runScanPass(scanContext(app), { trigger: "web" });

    expect(buildCveExposure("not an id!", app)).toEqual({ ok: false, error: expect.stringContaining("Enter an advisory id") });
    const search = buildCveExposure("ghsa-35jh-r3h4-6jhm", app);
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    expect(search.exposure.vulnerability?.displayId).toBe("CVE-2021-23337");
    expect(search.exposure.exposed).toEqual([
      expect.objectContaining({
        path: "widget",
        tip: expect.objectContaining({ state: "affected" }),
        commits: [expect.objectContaining({ refs: [expect.objectContaining({ name: "main" }), expect.objectContaining({ name: "v1.0" })] })],
        sinceWhen: [expect.objectContaining({ result: expect.objectContaining({ ok: true, sinceWhen: expect.objectContaining({ commit: upgrade, subject: "upgrade lodash" }) }) })],
      }),
    ]);
    // The view crosses to the browser as JSON.
    expect(JSON.parse(JSON.stringify(search))).toEqual(search);

    expect(buildReleaseChoices(app)).toEqual([
      expect.objectContaining({ path: "widget", releases: [expect.objectContaining({ tag: "v1.0", source: "tag_seen", approximate: true })] }),
    ]);
    const report = buildReleaseReport("widget", "v1.0", app);
    expect(report).toMatchObject({ ok: true, report: { tag: "v1.0", approximate: true, knewAtShipTime: { state: "not-scanned" }, knownNow: { state: "vulnerable" } } });
    expect(buildReleaseReport("widget", "v9", app)).toEqual({ ok: false, error: expect.stringContaining("no release v9") });
    expect(buildReleaseReport("elsewhere", "v1.0", app)).toEqual({ ok: false, error: "elsewhere is not on the watched list." });

    applyAppsecEnabled(false, app);
    expect(() => buildCveExposure("CVE-2021-23337", app)).toThrow("Not found.");
  });
});
