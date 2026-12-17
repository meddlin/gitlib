// The no-values test (E8, "a test proves no value or snippet is stored or returned"), end to end: fake secrets
// committed in fixture repositories go through the real scan runner (its HTTP server, job queue and secrets job, with
// real git and a stand-in for Gitleaks that reads `git log -p` and reports the secret, the matched text, the whole line,
// the author and the commit message, as Gitleaks does), Scan now in the web app, appsec.db, the Security page and repo
// tab views the server functions return, their rendered HTML, and the CLI. None of them may hold a secret's value or the
// code around it, anywhere: database bytes, runner results and events, the runner's scratch volume, API responses,
// pages, CLI output or logs.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScanRunnerClient, type JobEvent, type JobRequest, type JobResult, type ScanRunner } from "@gitlib/appsec";
import { createApplication, type GitLibApp } from "@gitlib/core";
import { JobQueue } from "../../scan-runner/src/jobs";
import { Git } from "../../scan-runner/src/repo";
import { runSbomJob } from "../../scan-runner/src/sbom";
import { runSecretsJob, secretKeyStatus } from "../../scan-runner/src/secrets";
import { createRunnerServer } from "../../scan-runner/src/server";
import { ToolVersions } from "../../scan-runner/src/tools";
import { runAppsecCommand } from "../../cli/src/appsec";
import { RepoSecrets, SecretsOverview } from "../src/components/appsec-secrets";
import { applyAppsecEnabled } from "../src/server/appsec.server";
import { rotationFromWeb } from "../src/server/appsec-issues.server";
import { buildRepoSecurity, buildSecurityOverview, setScanRunnerFactory, settleScanNow, startScanNow, stopAppsecBackground } from "../src/server/appsec-scan.server";
import { setForgeClientFactory, watchFromWeb } from "../src/server/appsec-watch.server";

const IDENTITY = ["-c", "user.name=Tess Tester", "-c", "user.email=tess@example.com", "-c", "commit.gpgsign=false"];
const FIXTURES = path.resolve(import.meta.dirname, "../../scan-runner/test/fixtures");

/** Fake GitHub tokens, seeded in the fixture repositories. They match Gitleaks' rule; they are no one's. */
const TOKEN = `ghp_${"Bq7Lm2Xz".repeat(4)}Rt5Y`;
const IN_PATH = `ghp_${"Pa9Th3Ex".repeat(4)}Mp1E`;
/** The code around them: the lines they are on and next to, a commit message, the author. */
const AROUND = ["BILLING_TOKEN", "connect to the billing service", "billing.example.com", "rotate me", "export const billing", "add billing token", "Tess Tester", "tess@example.com"];
const FORBIDDEN = [TOKEN, IN_PATH, ...AROUND];

let base: string;
let gitRoot: string;
let scratch: string;
let server: Server | undefined;
const seen: string[] = [];

/** The web side's client, keeping every event and result the runner sends back. */
class RecordingRunner implements ScanRunner {
  constructor(private readonly client: ScanRunnerClient) {}
  submit(request: JobRequest, signal?: AbortSignal) {
    return this.client.submit(request, signal);
  }
  status(jobId: string, signal?: AbortSignal) {
    return this.client.status(jobId, signal);
  }
  async *events(jobId: string, signal?: AbortSignal): AsyncGenerator<JobEvent> {
    for await (const event of this.client.events(jobId, signal)) {
      seen.push(JSON.stringify(event));
      yield event;
    }
  }
  async result(jobId: string, signal?: AbortSignal): Promise<JobResult | null> {
    const result = await this.client.result(jobId, signal);
    seen.push(JSON.stringify(result));
    return result;
  }
  cancel(jobId: string, signal?: AbortSignal) {
    return this.client.cancel(jobId, signal);
  }
  health(signal?: AbortSignal) {
    return this.client.health(signal);
  }
  refreshOsv(signal?: AbortSignal) {
    return this.client.refreshOsv(signal);
  }
}

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...IDENTITY, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
}

function commitFile(repo: string, file: string, text: string, message: string): string {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function newRepo(name: string): string {
  const repo = path.join(gitRoot, name);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo]);
  commitFile(repo, "README.md", `hello from ${name}\n`, `first in ${name}`);
  return repo;
}

function makeApp(): GitLibApp {
  const home = path.join(base, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `roots = ["${gitRoot}"]\n\n[search]\nenabled = false\n\n[appsec]\nenabled = true\n`);
  return createApplication({ GITLIB_HOME: home }, undefined, null, null, null);
}

/** The real runner, reading the fixture's repositories and the app home's key, with stand-ins for its tools. */
async function startRunner(app: GitLibApp): Promise<ScanRunner> {
  const scripts = path.join(base, "scripts");
  fs.mkdirSync(scripts);
  const tool = (name: string) => {
    fs.writeFileSync(path.join(scripts, `${name}.json`), "{}");
    return [process.execPath, path.join(FIXTURES, `fake-${name}.mjs`), "--fake-script", path.join(scripts, `${name}.json`)];
  };
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TZ: "UTC" };
  const g = new Git({ baseEnv: env, killGraceMs: 200 });
  const commands = { syft: tool("syft"), osvScanner: tool("osv-scanner"), gitleaks: tool("gitleaks") };
  const versions = new ToolVersions(commands, g, env);
  const keyPath = path.join(app.config.appHome, "appsec-key", "secret-hash.key");
  const jobs = new JobQueue({
    scratchDir: scratch,
    defaultTimeoutSeconds: 60,
    stopGraceMs: 50,
    handlers: {
      sbom: (request, ctx) =>
        runSbomJob(request, ctx, { git: g, syft: commands.syft, versions, reposDir: gitRoot, maxOutputBytes: 1 << 20, maxCopyBytes: 1 << 24, baseEnv: env, killGraceMs: 200 }),
      match: async (request) => ({
        jobId: request.jobId,
        type: "match",
        tool: { name: "osv-scanner", version: "2.7.1" },
        databases: [],
        unchecked: [],
        outcome: "no-packages",
        report: { results: [] },
        startedAt: "2026-12-17T12:00:00.000Z",
        finishedAt: "2026-12-17T12:00:01.000Z",
      }),
      secrets: (request, ctx) =>
        runSecretsJob(request, ctx, { git: g, gitleaks: commands.gitleaks, versions, reposDir: gitRoot, keyPath, maxOutputBytes: 1 << 20, baseEnv: env, killGraceMs: 200 }),
    },
  });
  await jobs.init();
  server = createRunnerServer({
    jobs,
    osv: { status: () => ({ refreshHours: 24, refreshing: false, ecosystems: [] }), refresh: () => {} },
    tools: () => versions.all(),
    secretKey: () => secretKeyStatus(keyPath),
    maxRequestBytes: 1 << 20,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return new RecordingRunner(new ScanRunnerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
}

/** Every file's bytes under `dir`, as text. */
function filesUnder(dir: string): string {
  if (!fs.existsSync(dir)) return "";
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)).toString("latin1"))
    .join("\n");
}

/** A component's HTML, rendered inside a router (its links need one). */
async function renderPage(element: ReactElement): Promise<string> {
  const root = createRootRoute({ component: () => element });
  const repo = createRoute({ getParentRoute: () => root, path: "/repos/$", component: () => null });
  const router = createRouter({ routeTree: root.addChildren([repo]), history: createMemoryHistory({ initialEntries: ["/"] }) });
  await router.load();
  return renderToString(createElement(RouterProvider, { router }));
}

function expectNoValues(where: string, text: string): void {
  for (const forbidden of FORBIDDEN) expect(text.includes(forbidden), `${where} holds ${JSON.stringify(forbidden.slice(0, 16))}`).toBe(false);
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-secrets-")));
  gitRoot = path.join(base, "git");
  scratch = path.join(base, "scratch");
  fs.mkdirSync(gitRoot);
  seen.length = 0;
  setForgeClientFactory(() => ({ providerFor: () => null, repository: async () => null, releases: async () => ({ releases: [], complete: true }) }));
  vi.stubEnv("GITLIB_SCAN_REPOS_DIR", gitRoot);
});
afterEach(async () => {
  await settleScanNow();
  stopAppsecBackground();
  setScanRunnerFactory(undefined);
  setForgeClientFactory(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  fs.rmSync(base, { recursive: true, force: true });
});

describe("committed secrets, end to end", () => {
  it("are one issue per secret across repositories, with rotation status, and no value or code around one is stored, returned, shown or logged", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    }
    const api = newRepo("acme/api");
    commitFile(
      api,
      "config/settings.py",
      `# connect to the billing service\nBILLING_URL = "https://billing.example.com"\nBILLING_TOKEN = "${TOKEN}"  # rotate me\n`,
      "add billing token",
    );
    commitFile(api, "deploy/env.sh", `export BILLING_TOKEN=${TOKEN}\n`, "deploy it");
    // A file named after the secret it holds, deleted again: only the history has it (the default-branch tip's SBOM, which
    // lists every file with this stand-in for Syft, does not).
    commitFile(api, `keys/${IN_PATH}.txt`, `token: ${IN_PATH}\n`, "a key named after itself");
    git(api, "rm", "--quiet", `keys/${IN_PATH}.txt`);
    git(api, "commit", "--quiet", "-m", "remove the key file");
    const web = newRepo("acme/web");
    commitFile(web, "src/keys.ts", `export const billing = "${TOKEN}";\n`, "add billing token");

    const app = makeApp();
    applyAppsecEnabled(true, app);
    const runner = await startRunner(app);
    setScanRunnerFactory(() => runner);
    app.refresh();
    await watchFromWeb(["acme/api", "acme/web"], app);
    expect(startScanNow(null, app)).toBeNull();
    await settleScanNow();

    // One issue per secret, wherever it was committed.
    const overview = buildSecurityOverview(app);
    expect(overview.secrets.open).toHaveLength(2);
    const shared = overview.secrets.open.find((secret) => secret.occurrences === 3)!;
    expect(shared.repos.map((repo) => repo.path).sort()).toEqual(["acme/api", "acme/web"]);
    // Oldest found first: which repository the pass scanned first is up to the order of their copy keys.
    expect(shared.places.map((place) => [place.path, place.file, place.line]).sort()).toEqual([
      ["acme/api", "config/settings.py", 3],
      ["acme/api", "deploy/env.sh", 1],
      ["acme/web", "src/keys.ts", 1],
    ]);
    const named = overview.secrets.open.find((secret) => secret !== shared)!;
    expect(named.places).toEqual([expect.objectContaining({ file: "(path withheld: it contains the secret)" })]);
    expect(overview.issues.kinds).toEqual([expect.objectContaining({ kind: "secret", total: 2 })]);

    // Rotation status, set from the web, is part of the issue's history.
    expect(rotationFromWeb({ issue: shared.issue, status: "rotated", reason: "revoked on GitHub", at: null }, app)).toMatchObject({ status: "rotated" });
    const tab = buildRepoSecurity("acme/web", app);
    expect(tab.secrets!.issues).toEqual([expect.objectContaining({ issue: shared.issue, state: "closed", status: "rotated" })]);
    expect(tab.secrets!.issues[0]!.history.map((event) => event.type)).toEqual(["first-seen", "rotation"]);
    const apiTab = buildRepoSecurity("acme/api", app);

    // The CLI, with the same data.
    const printed: string[] = [];
    const print = (text: string) => void printed.push(text);
    for (const invocation of [
      { name: "appsec-issues-list", repo: "acme/api", all: true },
      { name: "appsec-issues-list", repo: "acme/web", all: true, json: true },
      { name: "appsec-issues-show", issue: shared.handle },
      { name: "appsec-issues-show", issue: named.handle, json: true },
      { name: "appsec-secret-key" },
    ] as const) {
      expect(await runAppsecCommand(invocation, app, print)).toBe(0);
    }
    expect(printed.join("\n")).toContain(shared.handle);

    // Nowhere: appsec.db's bytes (and its journal), its text, the runner's answers and its scratch volume, the views the
    // server functions return, the pages they render, the CLI, the logs.
    const dbFiles = ["", "-wal", "-shm"].map((suffix) => `${app.config.appsecDbPath}${suffix}`).filter((file) => fs.existsSync(file));
    expect(dbFiles.length).toBeGreaterThan(0);
    for (const file of dbFiles) expectNoValues(path.basename(file), fs.readFileSync(file).toString("latin1"));
    expect(seen.length).toBeGreaterThan(0);
    expectNoValues("the runner's events and results", seen.join("\n"));
    expectNoValues("the runner's scratch volume", filesUnder(scratch));
    expectNoValues("the Security page's data", JSON.stringify(buildSecurityOverview(app)));
    expectNoValues("the repo tabs' data", JSON.stringify([tab, apiTab]));
    const html = await renderPage(createElement(SecretsOverview, { overview: buildSecurityOverview(app).secrets, onChanged: () => {} }));
    expect(html).toContain(named.handle);
    expectNoValues("the Security page", html);
    const tabHtml = await renderPage(createElement(RepoSecrets, { view: apiTab.secrets!, copy: apiTab.copy, onChanged: () => {} }));
    expect(tabHtml).toContain("config/settings.py");
    expectNoValues("the repo tab", tabHtml);
    expectNoValues("the CLI's output", printed.join("\n"));
    expectNoValues("the logs", logged.join("\n"));
  });

  it("does nothing with appsec off: no scan, no runner, no secrets", async () => {
    const api = newRepo("acme/api");
    commitFile(api, "settings.py", `TOKEN = "${TOKEN}"\n`, "add billing token");
    const app = makeApp();
    applyAppsecEnabled(true, app);
    let calls = 0;
    const runner = await startRunner(app);
    setScanRunnerFactory(() => {
      calls++;
      return runner;
    });
    app.refresh();
    await watchFromWeb(["acme/api"], app);
    applyAppsecEnabled(false, app);
    expect(() => buildSecurityOverview(app)).toThrow();
    expect(() => rotationFromWeb({ issue: "a".repeat(64), status: "rotated", reason: null, at: null }, app)).toThrow();
    expect(calls).toBe(0);
    expect(fs.existsSync(path.join(app.config.appHome, "appsec-key"))).toBe(false);
  });
});
