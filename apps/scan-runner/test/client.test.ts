// The web side's client (@gitlib/appsec) against this runner's real HTTP server and job queue: both are built from
// the one contract, and this checks they agree on the wire. The sbom and secrets jobs run the real handlers, with real
// git and stand-ins for syft and gitleaks; the match job's handler returns a canned result, since OSV snapshots have
// tests of their own.

import { mkdir, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatSecretKey,
  ScanJobFailedError,
  ScanRunnerBusyError,
  ScanRunnerClient,
  checkScanRunner,
  runScanJob,
  secretHash,
  secretKeyId,
  type MatchResult,
} from "@gitlib/appsec";
import { JobQueue } from "../src/jobs.js";
import { Git } from "../src/repo.js";
import { runSbomJob } from "../src/sbom.js";
import { runSecretsJob, secretKeyStatus } from "../src/secrets.js";
import { createRunnerServer } from "../src/server.js";
import { ToolVersions } from "../src/tools.js";
import { BASE_ENV, cleanTemps, fake, FAKE_GITLEAKS, FAKE_OPENGREP, FAKE_OSV, FAKE_SYFT, FAKE_TRIVY, git, tempDir } from "./helpers.js";

const DB = {
  ecosystem: "npm",
  sha256: "e".repeat(64),
  sizeBytes: 1234,
  downloadedAt: "2026-12-14T11:00:00.000Z",
  sourceUrl: "https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip",
  feedNewest: null,
};

const KEY = Buffer.alloc(32, 7);
const TOKEN = `ghp_${"a1B2c3D4".repeat(4)}e5F6`;

let server: Server | undefined;
let client: ScanRunnerClient;
let commit: string;

beforeEach(async () => {
  const mount = await tempDir("repos");
  const repo = join(mount, "octo", "demo");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  await writeFile(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  await writeFile(join(repo, "settings.py"), `TOKEN = "${TOKEN}"\n`);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  commit = git(repo, "rev-parse", "HEAD");
  const keyDir = await tempDir("key");
  await writeFile(join(keyDir, "secret-hash.key"), formatSecretKey(KEY));

  const scripts = await tempDir("scripts");
  const syft = await fake(FAKE_SYFT, scripts, { version: "1.57.2" });
  const osvScanner = await fake(FAKE_OSV, scripts, {});
  const opengrep = await fake(FAKE_OPENGREP, scripts, { version: "2.1.0" });
  const trivy = await fake(FAKE_TRIVY, scripts, { version: "0.77.0" });
  const g = new Git({ baseEnv: BASE_ENV, killGraceMs: 200 });
  const gitleaks = await fake(FAKE_GITLEAKS, scripts, {});
  const versions = new ToolVersions({ syft, osvScanner, gitleaks, opengrep, trivy }, g, BASE_ENV);
  const jobs = new JobQueue({
    scratchDir: await tempDir("scratch"),
    defaultTimeoutSeconds: 60,
    stopGraceMs: 50,
    handlers: {
      sbom: (request, ctx) =>
        runSbomJob(request, ctx, { git: g, syft, versions, reposDir: mount, maxOutputBytes: 1024 * 1024, maxCopyBytes: 10 * 1024 * 1024, baseEnv: BASE_ENV, killGraceMs: 200 }),
      secrets: (request, ctx) =>
        runSecretsJob(request, ctx, {
          git: g,
          gitleaks,
          versions,
          reposDir: mount,
          keyPath: join(keyDir, "secret-hash.key"),
          maxOutputBytes: 1024 * 1024,
          baseEnv: BASE_ENV,
          killGraceMs: 200,
        }),
      match: async (request, ctx): Promise<MatchResult> => {
        ctx.log("matching");
        if (request.jobId === "match-broken") throw new Error("osv-scanner exited with status 127");
        return {
          jobId: request.jobId,
          type: "match",
          tool: { name: "osv-scanner", version: "2.7.1" },
          databases: [DB],
          unchecked: [],
          outcome: "clean",
          report: { results: [] },
          startedAt: "2026-12-14T12:00:00.000Z",
          finishedAt: "2026-12-14T12:00:01.000Z",
        };
      },
      code: async (request) => {
        throw new Error(`no rules for ${request.jobId}`);
      },
      infrastructure: async (request) => {
        throw new Error(`no trivy for ${request.jobId}`);
      },
      image: async (request) => {
        throw new Error(`no registry for ${request.jobId}`);
      },
    },
  });
  await jobs.init();
  server = createRunnerServer({
    jobs,
    osv: { status: () => ({ refreshHours: 24, refreshing: false, ecosystems: [{ ecosystem: "npm", database: DB, checkedAt: null, lastError: null }] }), refresh: () => {} },
    tools: () => versions.all(),
    rules: () => ({ code: { name: "gitlab-sast-rules", version: "v2.10.3", commit: null, count: 1 }, compose: { name: "gitlib-compose-rules", version: "1", commit: null, count: 6 } }),
    secretKey: () => secretKeyStatus(join(keyDir, "secret-hash.key")),
    maxRequestBytes: 1024 * 1024,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  client = new ScanRunnerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await cleanTemps();
});

describe("the web side's client against the runner", () => {
  it("runs syft on a commit and gets the SBOM back, then matches that SBOM", async () => {
    const logs: string[] = [];
    const sbom = await runScanJob(client, { jobId: "sbom-1", type: "sbom", repo: { path: "octo/demo" }, commit }, { onLog: (text) => logs.push(text) });
    expect(sbom).toMatchObject({ jobId: "sbom-1", type: "sbom", repo: { path: "octo/demo" }, commit, tool: { name: "syft", version: "1.57.2" }, format: "cyclonedx-json" });
    expect(sbom.sbom.components).toEqual([
      { type: "file", name: "/package-lock.json" },
      { type: "file", name: "/settings.py" },
    ]);
    expect(logs.length).toBeGreaterThan(0);

    const match = await runScanJob(client, { jobId: "match-1", type: "match", sbom: sbom.sbom });
    expect(match).toMatchObject({ jobId: "match-1", outcome: "clean", databases: [DB], unchecked: [] });

    expect(await client.status("sbom-1")).toMatchObject({ jobId: "sbom-1", type: "sbom", state: "succeeded" });
  });

  it("reports a job that fails on the runner as ScanJobFailedError with the runner's reason", async () => {
    await expect(runScanJob(client, { jobId: "sbom-2", type: "sbom", repo: { path: "octo/missing" }, commit })).rejects.toBeInstanceOf(ScanJobFailedError);
    const failed = await runScanJob(client, { jobId: "match-broken", type: "match", sbom: { bomFormat: "CycloneDX" } }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ state: "failed", reason: expect.stringContaining("osv-scanner exited with status 127") });
    await expect(client.result("match-broken")).rejects.toMatchObject({ state: "failed", reason: expect.stringContaining("status 127") });
  });

  it("is refused a second job with the same id, and the runner validates what it is sent", async () => {
    await runScanJob(client, { jobId: "match-1", type: "match", sbom: { bomFormat: "CycloneDX" } });
    await expect(client.submit({ jobId: "match-1", type: "match", sbom: { bomFormat: "CycloneDX" } })).rejects.toBeInstanceOf(ScanRunnerBusyError);
    await expect(client.submit({ jobId: "bad", type: "sbom", repo: { path: "../etc" }, commit })).rejects.toThrow(/refused job bad \(400\): repo\.path must be/);
  });

  it("runs a secrets job: the result has the secret's keyed hash and where it is, never the secret", async () => {
    const result = await runScanJob(client, { jobId: "secrets-1", type: "secrets", repo: { path: "octo/demo" }, include: [commit], exclude: [], keyId: secretKeyId(KEY) });
    expect(result).toMatchObject({ type: "secrets", include: [commit], exclude: [], missingExclude: [], commits: 1, tool: { name: "gitleaks", version: "8.30.1" } });
    expect(result.findings).toEqual([
      expect.objectContaining({ rule: "github-pat", secretHash: secretHash(KEY, TOKEN), commit, file: "settings.py", startLine: 1, fingerprint: `${commit}:settings.py:github-pat:1` }),
    ]);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain("TOKEN =");

    const wrongKey = await runScanJob(client, { jobId: "secrets-2", type: "secrets", repo: { path: "octo/demo" }, include: [commit], exclude: [], keyId: "0".repeat(16) }).catch(
      (error: unknown) => error,
    );
    expect(wrongKey).toBeInstanceOf(ScanJobFailedError);
    expect(wrongKey).toMatchObject({ reason: expect.stringContaining(`secret-hashing key (id ${secretKeyId(KEY)}) is not gitlib's`) });
  });

  it("reads the runner's health, and an unknown job is null", async () => {
    const check = await checkScanRunner(client, undefined, { secretKeyId: secretKeyId(KEY) });
    expect(check).toMatchObject({
      reachable: true,
      problems: [],
      health: { running: null, queued: 0, tools: { syft: "1.57.2", gitleaks: "8.30.1" }, secretKey: { id: secretKeyId(KEY), error: null } },
    });
    expect(await checkScanRunner(client, undefined, { secretKeyId: "f".repeat(16) })).toMatchObject({
      problems: [expect.stringContaining(`reads a secret-hashing key (id ${secretKeyId(KEY)}) that is not gitlib's`)],
    });
    expect(await client.status("nobody")).toBeNull();
    expect(await client.result("nobody")).toBeNull();
    expect(await client.cancel("nobody")).toBeNull();
  });
});
