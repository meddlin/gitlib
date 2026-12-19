import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScanRunnerError, type HealthResponse, type JobEvent, type ScanRunner } from "@gitlib/appsec";
import { createApplication, type GitLibApp } from "@gitlib/core";
import { ScanRunnerStatusDetails } from "../src/components/scan-runner-status";
import { buildScanRunnerStatus, type ScanRunnerStatusView } from "../src/server/scan-runner.server";
import { applyAppsecEnabled } from "../src/server/appsec.server";

const DB = {
  ecosystem: "npm",
  sha256: "a".repeat(64),
  sizeBytes: 1,
  downloadedAt: "2026-12-14T11:00:00.000Z",
  sourceUrl: "https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip",
  feedNewest: null,
};

const HEALTH: HealthResponse = {
  running: "sbom-7",
  queued: 2,
  tools: { git: "2.39.5", syft: "1.57.2", osvScanner: "2.7.1", gitleaks: "8.30.1", opengrep: "2.1.0", trivy: "0.77.0" },
  rules: { code: { name: "gitlab-sast-rules", version: "v2.10.3", commit: null, count: 400 }, compose: { name: "gitlib-compose-rules", version: "1", commit: null, count: 6 } },
  secretKey: { id: null, error: "The secret-hashing key is not at /appsec-key/secret-hash.key." },
  osv: {
    refreshHours: 24,
    refreshing: true,
    ecosystems: [
      { ecosystem: "npm", database: DB, checkedAt: "2026-12-14T11:00:00.000Z", lastError: null },
      { ecosystem: "PyPI", database: null, checkedAt: null, lastError: null },
    ],
  },
};

/** A runner that answers health checks and counts every request it gets. */
class FakeRunner implements ScanRunner {
  requests = 0;
  constructor(private readonly answer: HealthResponse | Error = HEALTH) {}
  private refuse(): never {
    this.requests++;
    throw new Error("not used by the Settings page");
  }
  async health(): Promise<HealthResponse> {
    this.requests++;
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
  submit = async () => this.refuse();
  status = async () => this.refuse();
  async *events(): AsyncGenerator<JobEvent> {
    this.refuse();
  }
  result = async () => this.refuse();
  cancel = async () => this.refuse();
  refreshOsv = async () => this.refuse();
}

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-scan-runner-status-")));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

/** An app with appsec off, as a fresh install has it. */
function makeApp(): GitLibApp {
  const home = path.join(base, "home");
  fs.mkdirSync(path.join(base, "git"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `roots = ["${path.join(base, "git")}"]\n\n[search]\nenabled = false\n`);
  return createApplication({ GITLIB_HOME: home }, undefined, null, null, null);
}

describe("scan runner status (server)", () => {
  it("answers 404 with appsec off and sends the runner nothing", async () => {
    const app = makeApp();
    const runner = new FakeRunner();
    await expect(buildScanRunnerStatus(app, runner, {})).rejects.toThrow("Not found.");
    expect(runner.requests).toBe(0);
  });

  it("with appsec on, reports the runner's tools, snapshots, queue and problems", async () => {
    const app = makeApp();
    applyAppsecEnabled(true, app);
    const runner = new FakeRunner();
    expect(await buildScanRunnerStatus(app, runner, {})).toEqual({
      url: "http://scan-runner:4200",
      urlFromEnv: false,
      reachable: true,
      error: null,
      tools: HEALTH.tools,
      secretKey: { gitlib: null, runner: null },
      osv: { ready: 1, total: 2, refreshing: true },
      running: "sbom-7",
      queued: 2,
      problems: ["No OSV database yet for PyPI (downloading now); packages from it are reported as unchecked until one arrives."],
      codeRules: "gitlab-sast-rules v2.10.3 (400 rules)",
      composeRules: "gitlib-compose-rules 1 (6 rules)",
      unmatchable: [{ ecosystem: "GitHub Actions", why: expect.stringContaining("no OSV-Scanner version can match GitHub Actions yet") }],
    });
    expect(runner.requests).toBe(1);

    applyAppsecEnabled(false, app);
    await expect(buildScanRunnerStatus(app, runner, {})).rejects.toThrow("Not found.");
    expect(runner.requests).toBe(1);
  });

  it("reports an unreachable runner with the reason and the address from GITLIB_SCAN_RUNNER_URL", async () => {
    const app = makeApp();
    applyAppsecEnabled(true, app);
    const runner = new FakeRunner(new ScanRunnerError("Could not reach the scan runner at http://10.0.0.5:4200 (ECONNREFUSED)."));
    expect(await buildScanRunnerStatus(app, runner, { GITLIB_SCAN_RUNNER_URL: "http://10.0.0.5:4200" })).toMatchObject({
      url: "http://10.0.0.5:4200",
      urlFromEnv: true,
      reachable: false,
      error: "Could not reach the scan runner at http://10.0.0.5:4200 (ECONNREFUSED).",
      tools: null,
      osv: null,
    });
  });

  it("says so when GITLIB_SCAN_RUNNER_URL is not an address, without trying to reach anything", async () => {
    const app = makeApp();
    applyAppsecEnabled(true, app);
    const runner = new FakeRunner();
    expect(await buildScanRunnerStatus(app, runner, { GITLIB_SCAN_RUNNER_URL: "scan-runner" })).toMatchObject({
      reachable: false,
      urlFromEnv: true,
      error: expect.stringContaining("GITLIB_SCAN_RUNNER_URL must be an http:// or https:// address"),
    });
    expect(runner.requests).toBe(0);
  });
});

describe("scan runner status (Settings)", () => {
  const view = (overrides: Partial<ScanRunnerStatusView> = {}): ScanRunnerStatusView => ({
    url: "http://scan-runner:4200",
    urlFromEnv: false,
    reachable: true,
    error: null,
    tools: HEALTH.tools,
    secretKey: null,
    osv: { ready: 10, total: 10, refreshing: false },
    running: null,
    queued: 0,
    problems: [],
    unmatchable: [{ ecosystem: "GitHub Actions", why: "no OSV-Scanner version can match GitHub Actions yet" }],
    ...overrides,
  });
  const render = (props: Parameters<typeof ScanRunnerStatusDetails>[0]) => renderToString(createElement(ScanRunnerStatusDetails, props));

  it("shows a reachable runner with its tool versions and snapshots", () => {
    const html = render({ status: view(), checking: false, error: null });
    expect(html).toContain("Reachable");
    expect(html).toContain("http://scan-runner:4200");
    expect(html).toContain("Syft 1.57.2, OSV-Scanner 2.7.1, Opengrep 2.1.0, Trivy 0.77.0, Gitleaks 8.30.1, git 2.39.5.");
    expect(html).toContain("OSV databases: 10 of 10 ecosystems downloaded.");
    expect(html).toContain("No job running.");
    // A known limit, said plainly: GitHub Actions are never matched.
    expect(html).toContain("GitHub Actions is never checked:");
    expect(html).toContain("no OSV-Scanner version can match GitHub Actions yet");
  });

  it("lists what keeps scans from working", () => {
    const html = render({ status: view({ problems: ["Syft could not be run in the scan runner."], running: "sbom-1", queued: 3 }), checking: false, error: null });
    expect(html).toContain("<li>Syft could not be run in the scan runner.</li>");
    expect(html).toContain("Running job sbom-1, 3 waiting.");
  });

  it("shows an unreachable runner with the reason and how to start it", () => {
    const html = render({
      status: view({ reachable: false, error: "Could not reach the scan runner at http://scan-runner:4200 (ENOTFOUND).", tools: null, osv: null }),
      checking: false,
      error: null,
    });
    expect(html).toContain("Not reachable.");
    expect(html).toContain("(ENOTFOUND)");
    expect(html).toContain("COMPOSE_PROFILES=appsec");
    expect(html).toContain("docker compose up -d --build scan-runner");
    expect(html).not.toContain("Reachable</span>");
  });

  it("says when it is checking, and when the check itself failed", () => {
    expect(render({ status: null, checking: true, error: null })).toContain("Checking whether the scan runner answers");
    expect(render({ status: null, checking: false, error: "Could not check the scan runner. See the server log." })).toContain('role="alert"');
  });
});
