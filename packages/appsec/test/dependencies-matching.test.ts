import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  advisoryHistory,
  APPSEC_MIGRATIONS,
  AppsecDisabledError,
  AppsecMatchError,
  databasesDigest,
  documentForMatching,
  getAdvisory,
  getSbomDocument,
  latestMatch,
  matchesAsOf,
  matchSbom,
  readMatchReport,
  rematchStoredSboms,
  ScanJobFailedError,
  ScanRunnerError,
  storeSbom,
  type AppsecDatabase,
  type JobRequest,
  type MatchJobRequest,
  type MatchResult,
} from "../src/index.js";
import { AppsecFixture } from "./db-fixture.js";
import {
  GHSA_BABEL,
  GHSA_LODASH,
  GHSA_LODASH_REDOS,
  matchResult,
  NPM_DB,
  osvReport,
  PROJECT,
  PROJECT_WITH_ROOTS,
  PYPI_DB,
  revised,
  sbomResult,
  syftDocument,
  type FixtureComponent,
} from "./dependencies-fixtures.js";
import { FakeScanRunner } from "./scan-runner-fixtures.js";

let fx: AppsecFixture;
let db: AppsecDatabase;
let runner: FakeScanRunner;
beforeEach(() => {
  fx = new AppsecFixture();
  db = fx.open(APPSEC_MIGRATIONS);
  runner = new FakeScanRunner();
});
afterEach(() => fx.cleanup());

/** Stores an SBOM of `components` and returns its hash. */
const stored = (components: FixtureComponent[] = PROJECT) => storeSbom(db, sbomResult(syftDocument(components))).sha256;

const LODASH_FINDINGS = osvReport([{ name: "lodash", version: "4.17.20", ecosystem: "npm", vulnerabilities: [GHSA_LODASH, GHSA_LODASH_REDOS] }]);

/** Every match job the runner gets answers with `result` (its job id filled in). */
function answer(result: MatchResult | ((request: MatchJobRequest) => MatchResult)): void {
  runner.scriptFor = (request: JobRequest) =>
    request.type === "match" ? { result: { ...(typeof result === "function" ? result(request) : result), jobId: request.jobId } } : undefined;
}

describe("matchSbom", () => {
  it("records the run with its database version, its results tied to the SBOM and advisory, and the advisories", async () => {
    const sbom = stored();
    answer(matchResult(LODASH_FINDINGS));
    fx.clock.set("2026-12-15T12:00:00.000Z");
    const summary = await matchSbom(db, runner, sbom, { jobId: "match-a" });

    expect(summary).toMatchObject({ sbom, outcome: "ok", matchOutcome: "vulnerabilities", results: 2, unchecked: [] });
    expect(summary.advisories.stored).toEqual(["GHSA-29mw-wpgm-hmr9", "GHSA-35jh-r3h4-6jhm"]);
    // The runner matched the stored document.
    expect((runner.submitted[0] as MatchJobRequest).sbom).toEqual(getSbomDocument(db, sbom));

    const [run] = db.listRuns({ kind: "match" });
    expect(run).toMatchObject({
      actor: "job:match",
      outcome: "ok",
      source: `osv-scanner 2.7.1; OSV databases sha256:${databasesDigest([NPM_DB])}`,
      detail: { sbom, jobId: "match-a" },
    });
    expect(run?.outcomeDetail).toMatchObject({ databases: [{ ecosystem: "npm", sha256: NPM_DB.sha256, downloadedAt: NPM_DB.downloadedAt }], unchecked: [] });

    const match = latestMatch(db, sbom);
    expect(match).toMatchObject({
      sbom,
      matcher: { name: "osv-scanner", version: "2.7.1" },
      databasesSha256: databasesDigest([NPM_DB]),
      databases: [NPM_DB],
      outcome: "vulnerabilities",
      unchecked: [],
      complete: true,
      jobId: "match-a",
      recordedAt: run?.endedAt,
    });
    expect(match?.findings).toEqual([
      { advisoryId: "GHSA-29mw-wpgm-hmr9", advisoryModified: "2024-02-20T08:00:00.000Z", ecosystem: "npm", packageName: "lodash", packageVersion: "4.17.20", purl: "pkg:npm/lodash@4.17.20" },
      { advisoryId: "GHSA-35jh-r3h4-6jhm", advisoryModified: "2024-03-01T12:00:00.000Z", ecosystem: "npm", packageName: "lodash", packageVersion: "4.17.20", purl: "pkg:npm/lodash@4.17.20" },
    ]);
    expect(getAdvisory(db, "GHSA-35jh-r3h4-6jhm")?.recordedAt).toBe(run?.endedAt);
  });

  it("records unchecked ecosystems, so an empty result is partial rather than clean", async () => {
    const sbom = stored([...PROJECT, { name: "requests", version: "2.0.0", purl: "pkg:pypi/requests@2.0.0", locations: ["/requirements.txt"] }]);
    answer(matchResult(osvReport([]), { outcome: "clean", unchecked: [{ ecosystem: "PyPI", reason: "download failed: 503" }] }));
    const summary = await matchSbom(db, runner, sbom);
    expect(summary).toMatchObject({ outcome: "partial", matchOutcome: "clean", results: 0 });
    expect(db.listRuns({ kind: "match" })[0]?.outcome).toBe("partial");
    expect(latestMatch(db, sbom)).toMatchObject({
      outcome: "clean",
      complete: false,
      unchecked: [{ ecosystem: "PyPI", reason: "download failed: 503" }],
      findings: [],
    });
  });

  it("tells reported packages apart from the SBOM's purls, and leaves the purl empty when it cannot", async () => {
    const sbom = stored([
      { name: "@babel/core", version: "7.0.0", purl: "pkg:npm/%40babel/core@7.0.0" },
      { name: "Zope_Interface", version: "5.0", purl: "pkg:pypi/Zope_Interface@5.0" },
      { name: "libc6", version: "2.36-9", purl: "pkg:deb/debian/libc6@2.36-9?arch=amd64&distro=debian-12" },
      { name: "libc6", version: "2.36-9", purl: "pkg:deb/debian/libc6@2.36-9?arch=arm64&distro=debian-12" },
    ]);
    const record = (id: string) => ({ id, modified: "2024-01-01T00:00:00Z", aliases: [] });
    answer(
      matchResult(
        osvReport([
          { name: "@babel/core", version: "7.0.0", ecosystem: "npm", vulnerabilities: [GHSA_BABEL] },
          { name: "zope.interface", version: "5.0", ecosystem: "PyPI", vulnerabilities: [record("PYSEC-2024-1")] },
          { name: "libc6", version: "2.36-9", ecosystem: "Debian:12", vulnerabilities: [record("DSA-0000-1")] },
          { name: "not-in-sbom", version: "1.0.0", ecosystem: "npm", vulnerabilities: [record("GHSA-none")] },
        ]),
        { databases: [NPM_DB, PYPI_DB] },
      ),
    );
    await matchSbom(db, runner, sbom);
    const purls = Object.fromEntries(latestMatch(db, sbom)!.findings.map((finding) => [finding.advisoryId, finding.purl]));
    expect(purls).toEqual({
      "GHSA-67hx-6x53-jw92": "pkg:npm/%40babel/core@7.0.0",
      "PYSEC-2024-1": "pkg:pypi/zope-interface@5.0",
      // Two components (amd64 and arm64) are libc6 2.36-9, so which one is not known.
      "DSA-0000-1": null,
      "GHSA-none": null,
    });
  });

  it("records a failed job as failed and keeps the earlier match current", async () => {
    const sbom = stored();
    answer(matchResult(LODASH_FINDINGS));
    fx.clock.set("2026-12-15T12:00:00.000Z");
    await matchSbom(db, runner, sbom, { jobId: "match-ok" });

    runner.script("match-broken", {
      streams: [[{ type: "done", state: "failed", error: "osv-scanner failed (exit code 127): boom" }]],
      status: { jobId: "match-broken", type: "match", state: "failed", queuedAt: "2026-12-15T13:00:00.000Z" },
    });
    fx.clock.set("2026-12-15T13:00:00.000Z");
    await expect(matchSbom(db, runner, sbom, { jobId: "match-broken" })).rejects.toThrow(ScanJobFailedError);

    const runs = db.listRuns({ kind: "match" });
    expect(runs.map((run) => run.outcome)).toEqual(["failed", "ok"]);
    expect(runs[0]?.outcomeDetail).toMatchObject({ sbom, jobId: "match-broken", error: expect.stringContaining("boom") });
    expect(latestMatch(db, sbom)?.jobId).toBe("match-ok");
  });

  it("fails the run when the report cannot be read", async () => {
    const sbom = stored();
    answer(matchResult({ unexpected: true }));
    await expect(matchSbom(db, runner, sbom)).rejects.toThrow(AppsecMatchError);
    expect(db.listRuns({ kind: "match" })[0]?.outcome).toBe("failed");
    expect(latestMatch(db, sbom)).toBeNull();
  });

  it("refuses an SBOM that is not stored, before asking the runner or recording anything", async () => {
    await expect(matchSbom(db, runner, "0".repeat(64))).rejects.toThrow(AppsecMatchError);
    expect(runner.calls).toEqual([]);
    expect(db.listRuns()).toEqual([]);
  });

  it("does nothing while appsec is off", async () => {
    const sbom = stored();
    fx.setEnabled(false);
    await expect(matchSbom(db, runner, sbom)).rejects.toThrow(AppsecDisabledError);
    await expect(rematchStoredSboms(db, runner)).rejects.toThrow(AppsecDisabledError);
    expect(runner.calls).toEqual([]);
  });
});

describe("matchSbom and the repository's own packages", () => {
  it("sends the matcher the document without them, and records how many it left out", async () => {
    const sbom = stored(PROJECT_WITH_ROOTS);
    answer(matchResult(LODASH_FINDINGS));
    await matchSbom(db, runner, sbom, { jobId: "match-p" });

    const sent = (runner.submitted[0] as MatchJobRequest).sbom;
    expect(sent).toEqual(documentForMatching(getSbomDocument(db, sbom)!).document);
    expect((sent.components as { name: string }[]).map((component) => component.name).sort()).toEqual(["lodash", "smallvec"]);
    expect(JSON.stringify(sent)).not.toContain("pkg:npm/api@1.0.0");
    // The stored document still has them, for export.
    expect(JSON.stringify(getSbomDocument(db, sbom))).toContain("pkg:npm/api@1.0.0");

    const [run] = db.listRuns({ kind: "match" });
    expect(run?.detail).toMatchObject({ sbom, jobId: "match-p", projectsLeftOut: 2 });
    expect(run?.outcomeDetail).toMatchObject({ projectsLeftOut: 2, findings: 2 });
    expect(latestMatch(db, sbom)?.findings.map((finding) => finding.purl)).toEqual(["pkg:npm/lodash@4.17.20", "pkg:npm/lodash@4.17.20"]);
  });

  it("says nothing about them for an SBOM that has none", async () => {
    const sbom = stored();
    answer(matchResult(LODASH_FINDINGS));
    await matchSbom(db, runner, sbom, { jobId: "match-q" });
    expect((runner.submitted[0] as MatchJobRequest).sbom).toEqual(getSbomDocument(db, sbom));
    expect(db.listRuns({ kind: "match" })[0]?.detail).not.toHaveProperty("projectsLeftOut");
  });
});

describe("reading matches as of a time", () => {
  it("gives each SBOM's newest run recorded by then, so a result ends when a later run no longer reports it", async () => {
    const sbom = stored();
    answer(matchResult(LODASH_FINDINGS));
    fx.clock.set("2026-12-15T12:00:00.000Z");
    await matchSbom(db, runner, sbom);
    answer(matchResult(osvReport([])));
    fx.clock.set("2026-12-16T12:00:00.000Z");
    await matchSbom(db, runner, sbom);

    const findings = (asOf: string) => matchesAsOf(db, { asOf }).map((match) => [match.outcome, match.findings.length]);
    expect(findings("2026-12-15T11:00:00.000Z")).toEqual([]);
    expect(findings("2026-12-15T12:30:00.000Z")).toEqual([["vulnerabilities", 2]]);
    expect(findings("2026-12-16T12:30:00.000Z")).toEqual([["clean", 0]]);
    expect(latestMatch(db, sbom, { asOf: "2026-12-15T12:30:00.000Z" })?.findings).toHaveLength(2);
    // The current view agrees with the as-of read.
    expect(fx.raw((raw) => raw.prepare("SELECT COUNT(*) AS n FROM match_results_current").get())).toEqual({ n: 0 });
  });

  it("stores repeated advisory records once across runs", async () => {
    const sbom = stored();
    answer(matchResult(LODASH_FINDINGS));
    await matchSbom(db, runner, sbom);
    const again = await matchSbom(db, runner, sbom);
    expect(again.advisories).toMatchObject({ stored: [], unchanged: ["GHSA-29mw-wpgm-hmr9", "GHSA-35jh-r3h4-6jhm"] });
    expect(advisoryHistory(db, "GHSA-35jh-r3h4-6jhm")).toHaveLength(1);

    answer(matchResult(osvReport([{ name: "lodash", version: "4.17.20", ecosystem: "npm", vulnerabilities: [revised(GHSA_LODASH, { modified: "2024-09-01T00:00:00Z" })] }])));
    await matchSbom(db, runner, sbom);
    expect(advisoryHistory(db, "GHSA-35jh-r3h4-6jhm").map((version) => version.modified)).toEqual([
      "2024-03-01T12:00:00.000Z",
      "2024-09-01T00:00:00.000Z",
    ]);
  });
});

describe("rematchStoredSboms", () => {
  const LEFT_PAD_ONLY: FixtureComponent[] = [{ name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0" }];
  const BABEL_ONLY: FixtureComponent[] = [{ name: "@babel/core", version: "7.0.0", purl: "pkg:npm/%40babel/core@7.0.0" }];

  it("matches every stored SBOM, each as its own run, and goes on past a job that fails", async () => {
    fx.clock.set("2026-12-10T09:00:00.000Z");
    const first = stored();
    fx.clock.set("2026-12-11T09:00:00.000Z");
    const second = stored(LEFT_PAD_ONLY);
    fx.clock.set("2026-12-12T09:00:00.000Z");
    const third = stored(BABEL_ONLY);
    runner.scriptFor = (request) => {
      if (request.type !== "match") return undefined;
      const components = JSON.stringify(request.sbom);
      if (components.includes("left-pad") && !components.includes("lodash")) {
        return { streams: [[{ type: "done", state: "failed", error: "timed out" }]], status: { jobId: request.jobId, type: "match", state: "failed", queuedAt: "x" } };
      }
      return { result: { ...matchResult(components.includes("lodash") ? LODASH_FINDINGS : osvReport([])), jobId: request.jobId } };
    };
    fx.clock.set("2026-12-15T09:00:00.000Z");
    const summary = await rematchStoredSboms(db, runner);

    expect(summary.runs.map((run) => run.sbom)).toEqual([first, third]);
    expect(summary.failed).toEqual([{ sbom: second, error: expect.stringContaining("timed out") }]);
    expect(summary.notAttempted).toEqual([]);
    expect(db.listRuns({ kind: "match" }).map((run) => run.outcome)).toEqual(["ok", "failed", "ok"]);
    expect(matchesAsOf(db).map((match) => match.sbom)).toEqual([first, third].sort());
  });

  it("stops when the runner cannot be reached and leaves the rest for next time", async () => {
    stored();
    stored(LEFT_PAD_ONLY);
    stored(BABEL_ONLY);
    runner.submit = async () => {
      throw new ScanRunnerError("Could not reach the scan runner at http://scan-runner:4200: connect ECONNREFUSED");
    };
    const summary = await rematchStoredSboms(db, runner);
    expect(summary.runs).toEqual([]);
    expect(summary.failed).toHaveLength(1);
    expect(summary.notAttempted).toHaveLength(2);
    expect(db.listRuns({ kind: "match" }).map((run) => run.outcome)).toEqual(["failed"]);
  });

  it("matches only the SBOMs it is given", async () => {
    stored();
    const only = stored(LEFT_PAD_ONLY);
    answer(matchResult(osvReport([])));
    const summary = await rematchStoredSboms(db, runner, { sboms: [only], actor: "user:owner" });
    expect(summary.runs.map((run) => run.sbom)).toEqual([only]);
    expect(db.listRuns({ kind: "match" })[0]?.actor).toBe("user:owner");
  });
});

describe("readMatchReport", () => {
  it("reads package-advisory pairs and the records, and counts what it cannot read", () => {
    const report = osvReport([
      { name: "lodash", version: "4.17.20", ecosystem: "npm", vulnerabilities: [GHSA_LODASH, { summary: "no id" }] },
      { name: "", version: "1", ecosystem: "npm", vulnerabilities: [GHSA_BABEL] },
      { name: "clean", version: "1", ecosystem: "npm", vulnerabilities: [] },
    ]);
    const read = readMatchReport(report);
    expect(read?.findings).toEqual([
      { advisoryId: "GHSA-35jh-r3h4-6jhm", advisoryModified: "2024-03-01T12:00:00.000Z", ecosystem: "npm", packageName: "lodash", packageVersion: "4.17.20" },
    ]);
    expect(read?.records).toEqual([GHSA_LODASH]);
    expect(read?.unreadable).toBe(2);
    expect(readMatchReport({ results: [] })).toEqual({ findings: [], records: [], unreadable: 0 });
    expect(readMatchReport({})).toBeNull();
  });
});
