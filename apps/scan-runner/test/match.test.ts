import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MatchJobRequest } from "../src/contract.js";
import { interpret, runMatchJob, unsupportedEcosystem, type MatchDeps } from "../src/match.js";
import { SnapshotStore } from "../src/osv-db.js";
import { entriesFor, indexSnapshot, SubsetIndexes, writeSubset } from "../src/osv-subset.js";
import { Git } from "../src/repo.js";
import { ToolVersions } from "../src/tools.js";
import {
  BASE_ENV,
  cleanTemps,
  Clock,
  context,
  fake,
  FAKE_OSV,
  FAKE_SYFT,
  FakeOsvBucket,
  feed,
  sha256,
  tempDir,
  zipBytes,
  makeZip,
} from "./helpers.js";

let bucket: FakeOsvBucket;
let store: SnapshotStore;
let clock: Clock;
let jobDir: string;
let scripts: string;
let dbDir: string;

const NPM_V1 = zipBytes("npm v1");
const PYPI_V1 = zipBytes("pypi v1");

beforeEach(async () => {
  bucket = new FakeOsvBucket();
  await bucket.start();
  bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "GHSA-npm"), zip: NPM_V1 });
  bucket.set("PyPI", { feed: feed("2026-12-14T09:00:00Z", "PYSEC-1"), zip: PYPI_V1 });
  clock = new Clock();
  dbDir = await tempDir("osv-db");
  store = await SnapshotStore.open({
    dir: dbDir,
    ecosystems: [],
    refreshHours: 24,
    maxDownloadBytes: 1024 * 1024,
    baseUrl: bucket.url,
    now: clock.now,
    log: () => {},
  });
  jobDir = join(await tempDir("job"), "job-1");
  await mkdir(jobDir);
  scripts = await tempDir("scripts");
});
afterEach(async () => {
  await bucket.stop();
  await cleanTemps();
});

const SBOM = {
  bomFormat: "CycloneDX" as const,
  specVersion: "1.6",
  components: [
    { type: "library", name: "lodash", version: "4.17.15", purl: "pkg:npm/lodash@4.17.15" },
    { type: "library", name: "jinja2", version: "2.10", purl: "pkg:pypi/jinja2@2.10" },
    { type: "file", name: "/package-lock.json" },
  ],
};

const request = (sbom: MatchJobRequest["sbom"] = SBOM): MatchJobRequest => ({ jobId: "job-1", type: "match", sbom });

async function deps(script: Record<string, unknown>): Promise<MatchDeps> {
  const osv = await fake(FAKE_OSV, scripts, script);
  const syft = await fake(FAKE_SYFT, scripts, {});
  return {
    osvScanner: osv,
    versions: new ToolVersions({ syft, osvScanner: osv, gitleaks: ["false"], opengrep: [], trivy: [] }, new Git({ baseEnv: BASE_ENV }), BASE_ENV),
    store,
    maxOutputBytes: 1024 * 1024,
    baseEnv: BASE_ENV,
    killGraceMs: 200,
    now: clock.now,
  };
}

const FINDING = {
  source: { path: "/x/bom.cdx.json", type: "sbom" },
  packages: [
    {
      package: { name: "lodash", version: "4.17.15", ecosystem: "npm" },
      vulnerabilities: [{ id: "GHSA-p6mc-m468-83gw", modified: "2026-01-01T00:00:00Z" }],
    },
  ],
};

describe("runMatchJob", () => {
  it("downloads the databases the SBOM needs, runs offline against them, and names every snapshot", async () => {
    const seenFile = join(scripts, "seen.json");
    const ctx = context(jobDir);
    const result = await runMatchJob(request(), ctx, await deps({ seenFile, exitCode: 1, results: [FINDING], version: "2.7.1" }));
    expect(ctx.logs).toContain("Downloading OSV databases for PyPI, npm");

    expect(result).toMatchObject({
      jobId: "job-1",
      type: "match",
      tool: { name: "osv-scanner", version: "2.7.1" },
      unchecked: [],
      outcome: "vulnerabilities",
      startedAt: "2026-12-14T12:00:00.000Z",
    });
    expect(result.databases).toEqual([
      {
        ecosystem: "npm",
        sha256: sha256(NPM_V1),
        sizeBytes: NPM_V1.length,
        downloadedAt: "2026-12-14T12:00:00.000Z",
        sourceUrl: `${bucket.url}/npm/all.zip`,
        feedNewest: { modified: "2026-12-14T10:00:00Z", id: "GHSA-npm" },
      },
      {
        ecosystem: "PyPI",
        sha256: sha256(PYPI_V1),
        sizeBytes: PYPI_V1.length,
        downloadedAt: "2026-12-14T12:00:00.000Z",
        sourceUrl: `${bucket.url}/PyPI/all.zip`,
        feedNewest: { modified: "2026-12-14T09:00:00Z", id: "PYSEC-1" },
      },
    ]);
    expect((result.report.results as unknown[])[0]).toEqual(FINDING);

    const seen = JSON.parse(await readFile(seenFile, "utf8")) as {
      args: string[];
      env: Record<string, string>;
      sbomPath: string;
      sbom: unknown;
      seenDatabases: Record<string, string>;
    };
    // What the scanner read is exactly what the result names.
    expect(seen.seenDatabases).toEqual({ npm: sha256(NPM_V1), PyPI: sha256(PYPI_V1) });
    expect(seen.args).toEqual([
      "scan",
      "source",
      "-L",
      join(jobDir, "bom.cdx.json"),
      "--format",
      "json",
      "--offline-vulnerabilities",
      "--offline",
    ]);
    expect(seen.sbom).toEqual(SBOM);
    expect(seen.env.OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY).toBe(join(dbDir, "runs", "job-1"));
    expect(seen.env).not.toHaveProperty("SECRET_TOKEN");
    // The run's frozen view is gone afterwards.
    expect(await readdir(join(dbDir, "runs"))).toEqual([]);
  });

  it("gives OSV-Scanner only the advisories that name the SBOM's packages, and still names the whole snapshot", async () => {
    const npm = makeZip([
      { name: "GHSA-lodash.json", text: JSON.stringify({ id: "GHSA-lodash", affected: [{ package: { ecosystem: "npm", name: "lodash" } }] }) },
      { name: "MAL-evil.json", text: JSON.stringify({ id: "MAL-evil", affected: [{ package: { ecosystem: "npm", name: "evil" } }] }) },
    ]);
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "GHSA-npm"), zip: npm });
    const seenFile = join(scripts, "seen.json");
    const ctx = context(jobDir);
    const result = await runMatchJob(request(), ctx, { ...(await deps({ seenFile, exitCode: 0 })), subsets: new SubsetIndexes({ minBytes: 1 }) });

    // What OSV-Scanner read for npm: the lodash advisory alone, as writeSubset makes it from the snapshot.
    const dir = await tempDir("expected");
    await writeFile(join(dir, "all.zip"), npm);
    const index = await indexSnapshot(join(dir, "all.zip"));
    await writeSubset(join(dir, "all.zip"), index, entriesFor(index, ["lodash"]), join(dir, "subset.zip"));
    const seen = JSON.parse(await readFile(seenFile, "utf8")) as { seenDatabases: Record<string, string> };
    expect(seen.seenDatabases.npm).toBe(sha256(await readFile(join(dir, "subset.zip"))));
    // PyPI's snapshot is not a zip gitlib can read: it is used whole.
    expect(seen.seenDatabases.PyPI).toBe(sha256(PYPI_V1));
    expect(ctx.logs.some((line) => /^npm: 1 of 2 advisories name a package in the SBOM \(\d+ ms\)$/.test(line))).toBe(true);
    expect(ctx.logs.some((line) => line.startsWith("PyPI: using the whole database"))).toBe(true);
    // The result names the snapshot the subset was cut from.
    expect(result.databases.find((db) => db.ecosystem === "npm")?.sha256).toBe(sha256(npm));
  });

  it("reports a clean result as clean", async () => {
    const result = await runMatchJob(request(), context(jobDir), await deps({ exitCode: 0 }));
    expect(result.outcome).toBe("clean");
    expect(result.unchecked).toEqual([]);
  });

  it("keeps the snapshots it started with when a refresh lands mid-run", async () => {
    await store.ensure(["npm", "PyPI"]);
    const go = join(scripts, "go");
    const seenFile = join(scripts, "seen.json");
    const running = runMatchJob(request(), context(jobDir), await deps({ waitFor: go, seenFile, exitCode: 0 }));

    // While the scanner waits: a day passes, OSV changes, the runner refreshes.
    const NPM_V2 = zipBytes("npm v2");
    bucket.set("npm", { feed: feed("2026-12-15T10:00:00Z", "GHSA-new"), zip: NPM_V2 });
    clock.advanceHours(24);
    while (!existsSync(join(dbDir, "runs", "job-1", "osv-scalibr", "npm"))) await new Promise((r) => setTimeout(r, 10));
    await store.refreshDue();
    expect(store.status().ecosystems.find((e) => e.ecosystem === "npm")?.database?.sha256).toBe(sha256(NPM_V2));
    await writeFile(go, "");

    const result = await running;
    const seen = JSON.parse(await readFile(seenFile, "utf8")) as { seenDatabases: Record<string, string> };
    expect(seen.seenDatabases.npm).toBe(sha256(NPM_V1));
    expect(result.databases.find((db) => db.ecosystem === "npm")?.sha256).toBe(sha256(NPM_V1));

    // The next run uses the new snapshot.
    const nextDir = join(jobDir, "..", "job-2");
    await mkdir(nextDir);
    const next = await runMatchJob({ ...request(), jobId: "job-2" }, context(nextDir), await deps({ exitCode: 0 }));
    expect(next.databases.find((db) => db.ecosystem === "npm")?.sha256).toBe(sha256(NPM_V2));
  });

  it("lists an ecosystem with no database as unchecked instead of failing or calling it clean", async () => {
    const sbom = { ...SBOM, components: [...SBOM.components, { type: "library", purl: "pkg:hex/phoenix@1.0.0" }] };
    // OSV-Scanner exits 127 when the only problem is a database it could not load.
    const result = await runMatchJob(request(sbom), context(jobDir), await deps({ exitCode: 127, missing: ["Hex"] }));
    expect(result.outcome).toBe("clean");
    expect(result.unchecked).toEqual([{ ecosystem: "Hex", reason: 'OSV publishes no database for "Hex"' }]);
    expect(result.databases.map((db) => db.ecosystem)).toEqual(["npm", "PyPI"]);
  });

  it("adds databases OSV-Scanner itself could not load", async () => {
    const result = await runMatchJob(request(), context(jobDir), await deps({ exitCode: 1, results: [FINDING], missing: ["GIT"] }));
    expect(result.outcome).toBe("vulnerabilities");
    expect(result.unchecked).toEqual([
      { ecosystem: "GIT", reason: "unable to fetch OSV database: no offline version of the OSV database is available" },
    ]);
  });

  it("runs again without a database OSV-Scanner crashes on, and lists that ecosystem as unchecked", async () => {
    // OSV-Scanner 2.7.1 and 2.8.0 panic ("unsupported ecosystem GitHub Actions") as soon as an action in the SBOM has
    // an advisory, which failed every match of a repository whose workflows use such an action.
    bucket.set("GitHub Actions", { feed: feed("2026-12-14T08:00:00Z", "GHSA-gha"), zip: zipBytes("gha v1") });
    const action = { type: "library", name: "actions/download-artifact", version: "v8.0.2", purl: "pkg:github/actions/download-artifact@v8.0.2" };
    const runsFile = join(scripts, "runs.jsonl");
    const ctx = context(jobDir);
    const result = await runMatchJob(
      request({ ...SBOM, components: [...SBOM.components, action] }),
      ctx,
      await deps({ exitCode: 1, results: [FINDING], panicsOn: ["GitHub Actions"], runsFile, version: "2.7.1" }),
    );

    const runs = (await readFile(runsFile, "utf8")).trim().split("\n").map((line) => Object.keys(JSON.parse(line) as object).sort());
    expect(runs).toEqual([["GitHub Actions", "PyPI", "npm"], ["PyPI", "npm"]]);
    expect(ctx.logs).toContain('osv-scanner 2.7.1 crashed on GitHub Actions ("unsupported ecosystem"); running it again without that database');
    expect(result.outcome).toBe("vulnerabilities");
    expect((result.report.results as unknown[])[0]).toEqual(FINDING);
    expect(result.unchecked).toEqual([
      { ecosystem: "GitHub Actions", reason: 'osv-scanner 2.7.1 cannot match GitHub Actions packages: it crashes with "unsupported ecosystem GitHub Actions"' },
    ]);
    // The result names only the snapshots the run that counted could read.
    expect(result.databases.map((db) => db.ecosystem)).toEqual(["npm", "PyPI"]);
    expect(await readdir(join(dbDir, "runs"))).toEqual([]);
  });

  it("leaves a database out only once, then fails naming the panic rather than the end of its stack", async () => {
    const runsFile = join(scripts, "runs.jsonl");
    const stderr = "panic: unsupported ecosystem npm\n\tpanic: runtime error: invalid memory address\n\ngoroutine 1 [running]:\nmain.main()\n\tmain.go:15 +0x8c\n";
    await expect(runMatchJob(request(), context(jobDir), await deps({ exitCode: 2, stdout: "", stderr, runsFile }))).rejects.toThrow(
      /^osv-scanner failed \(exit code 2\): panic: unsupported ecosystem npm$/,
    );
    expect((await readFile(runsFile, "utf8")).trim().split("\n")).toHaveLength(2);
    expect(await readdir(join(dbDir, "runs"))).toEqual([]);
  });

  it("reports an SBOM without packages as no-packages", async () => {
    const result = await runMatchJob(request({ bomFormat: "CycloneDX", components: [] }), context(jobDir), await deps({ exitCode: 128, stdout: "" }));
    expect(result).toMatchObject({ outcome: "no-packages", report: { results: [] }, unchecked: [] });
  });

  it("fails on any other error and still lets go of its snapshots", async () => {
    await expect(
      runMatchJob(request(), context(jobDir), await deps({ exitCode: 127, stdout: "", stderr: "could not determine extractor\n" })),
    ).rejects.toThrow(/osv-scanner failed \(exit code 127\): could not determine extractor/);
    expect(await readdir(join(dbDir, "runs"))).toEqual([]);
  });

  it("stops the scanner when the job is stopped", async () => {
    const controller = new AbortController();
    const running = runMatchJob(request(), context(jobDir, controller.signal), await deps({ hangMs: 60_000 }));
    setTimeout(() => controller.abort(), 500);
    await expect(running).rejects.toThrow("Stopped");
    expect(await readdir(join(dbDir, "runs"))).toEqual([]);
  });
});

describe("interpret", () => {
  const run = (code: number | null, stdout: string, stderr = "") => ({ code, stdout: Buffer.from(stdout), stderr });

  it("reads OSV-Scanner's exit codes", () => {
    expect(interpret(run(0, '{"results":[]}')).outcome).toBe("clean");
    expect(interpret(run(1, JSON.stringify({ results: [FINDING] }))).outcome).toBe("vulnerabilities");
    expect(interpret(run(128, "")).outcome).toBe("no-packages");
  });

  it("refuses output it cannot trust", () => {
    expect(() => interpret(run(1, "not json"))).toThrow(/osv-scanner failed/);
    expect(() => interpret(run(0, '{"no":"results"}'))).toThrow(/osv-scanner failed/);
    expect(() => interpret(run(2, '{"results":[]}'))).toThrow(/exit code 2/);
    expect(() => interpret(run(null, '{"results":[]}'))).toThrow(/osv-scanner failed/);
    expect(() => interpret(run(127, '{"results":[]}', "some other error"))).toThrow(/some other error/);
  });

  it("names a crash by its panic line", () => {
    const stderr = "Loaded npm local db\npanic: index out of range\n\ngoroutine 1 [running]:\nmain.main()\n\tmain.go:15 +0x8c\n";
    expect(() => interpret(run(2, "", stderr))).toThrow(/: panic: index out of range$/);
  });
});

describe("unsupportedEcosystem", () => {
  const run = (code: number | null, stderr: string) => ({ code, stderr });

  it("reads the ecosystem OSV-Scanner crashed on for want of version rules", () => {
    expect(unsupportedEcosystem(run(2, "Loaded x\npanic: unsupported ecosystem GitHub Actions\n\tpanic: runtime error\n"))).toBe("GitHub Actions");
    expect(unsupportedEcosystem(run(2, "panic: index out of range\n"))).toBeNull();
    // A run that finished is a result, whatever it printed.
    expect(unsupportedEcosystem(run(1, "panic: unsupported ecosystem npm\n"))).toBeNull();
  });
});
