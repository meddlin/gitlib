import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppsecDisabledError,
  commitState,
  copyScanResults,
  FAILED_COMMIT_RETRY_MS,
  isClean,
  lastCompletedScheduledPass,
  openAppsecDatabase,
  REMATCH_INTERVAL_MS,
  runRematchPass,
  runScanPass,
  SBOM_OBSERVATIONS,
  SCAN_INTERVAL_MS,
  scanAttemptsOf,
  ScanRunnerError,
  ScanScheduler,
  securityOverview,
  staleSboms,
  vulnerablePackages,
  sbomsOfCommits,
} from "../src/index.js";
import { DatabaseSync } from "./db-fixture.js";
import { FIXED, ScanFixture } from "./scanning-fixture.js";

let fx: ScanFixture;
beforeEach(() => {
  fx = new ScanFixture();
});
afterEach(() => fx.cleanup());

/** A repo on main with a tagged first commit and a second commit at the tip. */
function taggedRepo(name: string): { tag: string; tip: string } {
  const repo = fx.repo(name);
  fx.git(repo, "tag", "v1.0");
  const tag = fx.git(repo, "rev-parse", "HEAD");
  const tip = fx.commit(repo, "second");
  return { tag, tip };
}

/**
 * Moves the clock `ms` past the newest recording. (Recorded times run a little ahead of a clock that stands still: each
 * recording is 1 ms after the one before.)
 */
function later(ms: number): void {
  const newest = fx.db.listRuns({ limit: 1 })[0];
  const base = Math.max(fx.db.now().getTime(), Date.parse(newest?.endedAt ?? newest?.startedAt ?? fx.db.now().toISOString()));
  fx.clock.set(new Date(base + ms + 1_000).toISOString());
}

function runs(kind: string): { outcome: string | null; detail: Record<string, unknown> }[] {
  return fx.db.listRuns().filter((run) => run.kind === kind).map((run) => ({ outcome: run.outcome, detail: { ...run.detail, ...run.outcomeDetail } }));
}

describe("a scan pass", () => {
  it("scans the default-branch tip and every tag once per commit, stores each SBOM with its observation, and matches new SBOMs", async () => {
    const { tag, tip } = taggedRepo("acme/widget");
    fx.dependencies.set(tag, FIXED);
    const [copy] = await fx.watch("acme/widget");

    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.outcome).toBe("ok");
    expect(pass.stopped).toBeNull();
    expect(pass.copies).toEqual([
      expect.objectContaining({ copy, path: "acme/widget", status: "scanned", remaining: 0, failed: [], matchFailed: [] }),
    ]);
    // The tip first, then tags; through the runner's repos folder, by full commit id; each new SBOM matched.
    expect(fx.jobs()).toEqual([`sbom acme/widget ${tip.slice(0, 7)}`, `sbom acme/widget ${tag.slice(0, 7)}`, "match", "match"]);

    const observations = fx.rows(SBOM_OBSERVATIONS.table);
    expect(observations).toEqual([
      expect.objectContaining({ copy, commit_sha: tip, generator: "syft", generator_version: "1.57.2", skipped_symlinks: 0 }),
      expect.objectContaining({ copy, commit_sha: tag }),
    ]);
    expect(fx.rows("sboms")).toHaveLength(2);

    // One scan recording per commit, each with the SBOM it made, inside one pass recording (and one code scan each).
    const scans = scanAttemptsOf(fx.db, copy!).filter((scan) => scan.scanner === "sbom");
    expect(scans.map((scan) => [scan.commit, scan.outcome, scan.refs, scan.source, scan.trigger, scan.actor])).toEqual([
      [tag, "ok", ["refs/tags/v1.0"], "syft 1.57.2", "schedule", "job:scan"],
      [tip, "ok", ["refs/heads/main"], "syft 1.57.2", "schedule", "job:scan"],
    ]);
    expect(scans.every((scan) => scan.passId === pass.passId && scan.sbom !== null)).toBe(true);
    expect(runs("match").map((run) => run.outcome)).toEqual(["ok", "ok"]);
    const passRun = fx.db.listRuns({ kind: "job" }).find((run) => run.id === pass.passId)!;
    expect(passRun.outcomeDetail).toEqual({
      trigger: "schedule",
      copies: [
        { copy, path: "acme/widget", status: "scanned", scanned: 2, failed: 0, matched: 2, matchFailed: 0, code: 2, codeFailed: 0, infrastructure: 2, infrastructureFailed: 0, secrets: "scanned" },
      ],
    });

    // What the repo's Security tab reads.
    const results = copyScanResults(fx.ctx(), copy!)!;
    expect(results.commits.map((commit) => [commit.refs.map((ref) => ref.name), commit.state])).toEqual([
      [["main"], "vulnerable"],
      [["v1.0"], "clean"],
    ]);
    // Most severe first: @babel/core's advisory is critical, lodash's worst is high.
    const [babel, lodash] = results.commits[0]!.packages;
    expect(lodash).toMatchObject({ ecosystem: "npm", name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", severity: { level: "high" } });
    expect(lodash!.vulnerabilities.map((vuln) => [vuln.displayId, vuln.severity.level, vuln.advisories.map((advisory) => advisory.id)])).toEqual([
      ["CVE-2021-23337", "high", ["GHSA-35jh-r3h4-6jhm"]],
      ["CVE-2020-28500", "medium", ["GHSA-29mw-wpgm-hmr9"]],
    ]);
    expect(babel).toMatchObject({ name: "@babel/core", severity: { level: "critical" } });
    expect(results.commits[0]!.match).toMatchObject({ outcome: "vulnerabilities", complete: true, databasesSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(results.commits[0]!.sbom).toMatchObject({ componentCount: 3, unmatchableCount: 1 });
  });

  it("scans only commits with no SBOM yet: a second pass does nothing, a new tip is scanned alone", async () => {
    const { tip } = taggedRepo("acme/widget");
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const submitted = fx.runner.submitted.length;
    const jobs = fx.jobs().length;
    const recordings = fx.db.listRuns().length;

    const again = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(again.copies[0]).toMatchObject({ status: "up-to-date", scanned: [], secrets: null });
    expect(fx.runner.submitted).toHaveLength(submitted);
    // The pass and its identity sync are recorded; nothing per copy.
    expect(fx.db.listRuns()).toHaveLength(recordings + 2);

    // A new commit with the same dependencies: scanned, but the SBOM is the one already stored and matched.
    const next = fx.commit(fx.path("acme/widget"), "third");
    const third = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(third.copies[0]).toMatchObject({ status: "scanned", scanned: [{ commit: next, refs: ["refs/heads/main"] }], matched: [] });
    expect(fx.jobs().slice(jobs)).toEqual([`sbom acme/widget ${next.slice(0, 7)}`]);
    expect(fx.rows("sboms")).toHaveLength(1);
    expect(fx.rows(SBOM_OBSERVATIONS.table).map((row) => row.commit_sha)).toEqual([tip, expect.any(String), next]);
    expect(copyScanResults(fx.ctx(), copy!)!.commits[0]!.state).toBe("vulnerable");
  });

  it("scans a commit once when the tip and a tag point at it, and once across two clones of one history", async () => {
    const origin = fx.repo("acme/widget");
    fx.git(origin, "tag", "v2.0");
    fx.clone(origin, "mirror/widget");
    await fx.watch("acme/widget", "mirror/widget");

    const pass = await runScanPass(fx.scanCtx(), { trigger: "web" });
    expect(pass.copies.map((copy) => [copy.path, copy.status])).toEqual([
      ["acme/widget", "scanned"],
      ["mirror/widget", "up-to-date"],
    ]);
    expect(pass.copies[0]!.scanned[0]!.refs).toEqual(["refs/heads/main", "refs/tags/v2.0"]);
    expect(fx.jobs().filter((job) => job.startsWith("sbom"))).toHaveLength(1);
    // Scan now acts as the person who asked.
    expect(fx.db.listRuns({ kind: "scan" }).map((run) => run.actor)).toEqual(["user:web", "user:web", "user:web"]);
    expect(fx.codeJobs()).toHaveLength(1);
    expect(fx.db.listRuns({ kind: "match" }).map((run) => run.actor)).toEqual(["user:web"]);
  });

  it("records a copy that can't be scanned as skipped, with its reason, once while the reason holds", async () => {
    const trunk = fx.repo("trunk-only");
    fx.git(trunk, "branch", "-m", "main", "trunk");
    const [copy] = await fx.watch("trunk-only");

    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.outcome).toBe("ok");
    expect(pass.copies[0]).toMatchObject({ status: "skipped", reason: expect.stringContaining("can't be scanned") });
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const skips = scanAttemptsOf(fx.db, copy!);
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatchObject({ outcome: "skipped", commit: null, reason: pass.copies[0]!.reason, endedAt: expect.any(String) });
    expect(fx.runner.submitted).toEqual([]);

    const overview = securityOverview(fx.ctx());
    expect(overview.coverage[0]).toMatchObject({ status: "cant-scan", reason: expect.stringContaining("no default branch") });
  });

  it("skips a copy outside the folder the scan runner reads", async () => {
    fx.repo("acme/widget");
    const [copy] = await fx.watch("acme/widget");
    const pass = await runScanPass(fx.scanCtx("/home/node/git"), { trigger: "schedule" });
    expect(pass.copies[0]).toMatchObject({ status: "skipped", reason: expect.stringContaining("not inside /home/node/git") });
    expect(fx.runner.submitted).toEqual([]);
    expect(securityOverview(fx.ctx()).coverage[0]).toMatchObject({ status: "cant-scan", reason: expect.stringContaining("scan runner reads") });
    // Once it can be, it is: the skip is history, and coverage follows the newest attempt.
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(scanAttemptsOf(fx.db, copy!).map((attempt) => [attempt.scanner, attempt.outcome])).toEqual([
      ["infrastructure", "ok"],
      ["code", "ok"],
      ["sbom", "ok"],
      ["sbom", "skipped"],
    ]);
    expect(securityOverview(fx.ctx()).coverage[0]!.status).toBe("scanned");
  });

  it("leaves a copy another holder is scanning alone, and releases its own lease when done", async () => {
    fx.repo("acme/widget");
    const [copy] = await fx.watch("acme/widget");
    expect(fx.db.acquireLease(copy!, "user:cli:4242:abcd", 60_000).acquired).toBe(true);

    const busy = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(busy.copies[0]).toMatchObject({ status: "busy", reason: "user:cli is scanning it" });
    expect(fx.runner.submitted).toEqual([]);
    expect(securityOverview(fx.ctx()).coverage[0]).toMatchObject({ status: "scanning" });

    fx.db.releaseLease(copy!, "user:cli:4242:abcd");
    const done = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(done.copies[0]!.status).toBe("scanned");
    expect(fx.db.currentLeases().size).toBe(0);
  });

  it("records a commit the scanner fails on, and a scheduled pass waits a day before trying it again; Scan now retries", async () => {
    const repo = fx.repo("acme/widget");
    const tip = fx.git(repo, "rev-parse", "HEAD");
    fx.failing.set(tip, "syft failed: exit code 1");
    fx.failingCode.set(tip, "opengrep failed: exit code 2");
    fx.failingInfra.set(tip, "trivy failed: exit code 1");
    const [copy] = await fx.watch("acme/widget");

    const first = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(first.outcome).toBe("partial");
    // Its history was scanned for secrets all the same, so the copy counts as scanned.
    expect(first.copies[0]).toMatchObject({
      status: "scanned",
      failed: [{ commit: tip, failure: "job", error: expect.stringContaining("syft failed") }],
      codeFailed: [{ commit: tip, failure: "job", error: expect.stringContaining("opengrep failed") }],
      secrets: { status: "scanned" },
    });
    expect(scanAttemptsOf(fx.db, copy!).find((attempt) => attempt.scanner === "sbom")).toMatchObject({
      outcome: "failed",
      failure: "job",
      reason: expect.stringContaining("syft failed"),
    });
    expect(fx.rows(SBOM_OBSERVATIONS.table)).toEqual([]);
    expect(securityOverview(fx.ctx()).coverage[0]).toMatchObject({ status: "failed", lastFailure: expect.objectContaining({ commit: tip }) });

    const waiting = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(waiting.copies[0]).toMatchObject({ status: "up-to-date", remaining: 1 });
    expect(fx.jobs().filter((job) => job.startsWith("sbom"))).toHaveLength(1);

    later(FAILED_COMMIT_RETRY_MS);
    fx.failing.delete(tip);
    fx.failingCode.delete(tip);
    fx.failingInfra.delete(tip);
    const retried = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(retried.copies[0]!.status).toBe("scanned");

    // Scan now does not wait.
    const next = fx.commit(repo, "second");
    fx.failing.set(next, "syft failed again");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    fx.failing.delete(next);
    const now = await runScanPass(fx.scanCtx(), { trigger: "cli" });
    expect(now.copies[0]).toMatchObject({ status: "scanned", scanned: [{ commit: next }] });
  });

  it("stops when the runner cannot be reached, recording the commit it was on, and leaves the other copies for later", async () => {
    fx.repo("alpha");
    fx.repo("beta");
    const [alpha, beta] = await fx.watch("alpha", "beta");
    const submit = fx.runner.submit.bind(fx.runner);
    fx.runner.submit = async () => {
      throw new ScanRunnerError("Could not reach the scan runner at http://scan-runner:4200 (ENOTFOUND).");
    };

    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.outcome).toBe("failed");
    expect(pass.stopped).toContain("ENOTFOUND");
    expect(pass.copies.map((copy) => [copy.copy, copy.status])).toEqual([
      [alpha, "failed"],
      [beta, "not-attempted"],
    ]);
    expect(scanAttemptsOf(fx.db, alpha!)[0]).toMatchObject({ outcome: "failed", failure: "runner" });
    expect(scanAttemptsOf(fx.db, beta!)).toEqual([]);
    expect(fx.db.currentLeases().size).toBe(0);

    // A runner that was down is tried again at once, even by a scheduled pass.
    fx.runner.submit = submit;
    const again = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(again.copies.map((copy) => copy.status)).toEqual(["scanned", "scanned"]);
  });

  it("runs the sync it is given first, and none with sync: null", async () => {
    fx.repo("alpha");
    const [alpha] = await fx.watch("alpha");
    const asked: unknown[] = [];
    await runScanPass(fx.scanCtx(), {
      trigger: "web",
      copies: [alpha!],
      sync: async (copies) => {
        asked.push(copies);
      },
    });
    expect(asked).toEqual([[alpha]]);
    const syncs = fx.db.listRuns({ kind: "job" }).filter((run) => run.actor === "job:identity-sync").length;
    await runScanPass(fx.scanCtx(), { trigger: "web", sync: null });
    expect(fx.db.listRuns({ kind: "job" }).filter((run) => run.actor === "job:identity-sync")).toHaveLength(syncs);
  });

  it("does nothing with appsec off", async () => {
    fx.repo("alpha");
    await fx.watch("alpha");
    const config = { ...fx.app.config, appsec: { ...fx.app.config.appsec } };
    const db = openAppsecDatabase(config, { clock: fx.clock.now });
    config.appsec.enabled = false;
    await expect(runScanPass({ ...fx.scanCtx(), db }, { trigger: "schedule" })).rejects.toThrow(AppsecDisabledError);
    expect(fx.runner.calls).toEqual([]);
  });
});

describe("the re-match", () => {
  it("re-matches only SBOMs at current tips and tags, once they were last matched more than a day ago", async () => {
    const { tag, tip } = taggedRepo("acme/widget");
    fx.dependencies.set(tag, FIXED);
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const sbomOf = (commit: string) => sbomsOfCommits(fx.db, [commit]).get(commit)!.sbom;
    const oldTip = sbomOf(tip);

    // The tip moves to new dependencies: the old tip's SBOM is no longer at any ref.
    const moved = fx.commit(fx.path("acme/widget"), "upgrade");
    fx.dependencies.set(moved, [{ name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0", locations: ["/package-lock.json"] }]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(staleSboms(fx.db, REMATCH_INTERVAL_MS)).toEqual([]);

    later(REMATCH_INTERVAL_MS);
    const current = [sbomOf(moved), sbomOf(tag)].sort();
    expect(staleSboms(fx.db, REMATCH_INTERVAL_MS)).toEqual(current);
    const before = fx.runner.submitted.length;
    const pass = await runRematchPass(fx.scanCtx(), { trigger: "schedule", scope: "stale" });
    expect(pass).toMatchObject({ outcome: "ok", sboms: current, failed: [], notAttempted: [] });
    expect(pass.sboms).not.toContain(oldTip);
    expect(fx.runner.submitted.slice(before).map((request) => request.type)).toEqual(["match", "match"]);
    expect(fx.db.listRuns({ kind: "match", limit: 2 }).map((run) => run.actor)).toEqual(["job:match", "job:match"]);
    expect(fx.db.listRuns({ kind: "job", limit: 1 })[0]).toMatchObject({ actor: "job:rematch", outcome: "ok" });
    expect(staleSboms(fx.db, REMATCH_INTERVAL_MS)).toEqual([]);
    expect(fx.db.currentLeases().size).toBe(0);
  });
});

describe("the scan schedule", () => {
  function scheduler(enabled = () => true) {
    const synced: unknown[] = [];
    const schedule = new ScanScheduler({
      enabled,
      hasDatabase: () => true,
      context: () => fx.scanCtx(),
      sync: async (_ctx, copies) => {
        synced.push(copies ?? "all");
      },
    });
    return { schedule, synced };
  }

  it("does nothing while appsec is off, not even open appsec.db", async () => {
    const opened: string[] = [];
    const schedule = new ScanScheduler({
      enabled: () => false,
      hasDatabase: () => true,
      context: () => {
        opened.push("context");
        return fx.scanCtx();
      },
    });
    expect(await schedule.tick()).toBe("off");
    expect(opened).toEqual([]);
    expect(fx.runner.calls).toEqual([]);
  });

  it("is idle before appsec.db exists and while nothing is watched", async () => {
    const schedule = new ScanScheduler({ enabled: () => true, hasDatabase: () => false, context: () => fx.scanCtx() });
    expect(await schedule.tick()).toBe("idle");
    expect(await scheduler().schedule.tick()).toBe("idle");
  });

  it("scans every watched copy every few hours, a newly watched copy at once, and re-matches daily", async () => {
    fx.repo("alpha");
    const [alpha] = await fx.watch("alpha");
    const { schedule, synced } = scheduler();

    expect(await schedule.tick()).toBe("scanned");
    expect(synced).toEqual(["all"]);
    const full = lastCompletedScheduledPass(fx.db);
    expect(full).toMatchObject({ outcome: "ok" });
    expect(await schedule.tick()).toBe("idle");

    // Watched since the last pass and never scanned: a pass for it alone.
    fx.repo("beta");
    const [beta] = await fx.watch("beta");
    expect(await schedule.tick()).toBe("scanned");
    expect(synced).toEqual(["all", [beta]]);
    expect(scanAttemptsOf(fx.db, beta!).filter((attempt) => attempt.scanner === "sbom")).toHaveLength(1);
    // A pass over new copies alone does not move the next full pass.
    expect(lastCompletedScheduledPass(fx.db)?.id).toBe(full!.id);
    expect(await schedule.tick()).toBe("idle");

    later(SCAN_INTERVAL_MS);
    expect(await schedule.tick()).toBe("scanned");
    expect(synced).toHaveLength(3);
    expect(synced[2]).toBe("all");

    later(REMATCH_INTERVAL_MS - SCAN_INTERVAL_MS);
    // Due both ways: the scan pass goes first, the re-match on the next tick.
    expect(await schedule.tick()).toBe("scanned");
    const before = fx.runner.submitted.length;
    expect(await schedule.tick()).toBe("rematched");
    expect(fx.runner.submitted.slice(before).map((request) => request.type)).toEqual(["match"]);
    expect(await schedule.tick()).toBe("idle");
    expect(schedule.state).toMatchObject({ lastError: null, running: null });
    expect(scanAttemptsOf(fx.db, alpha!).filter((attempt) => attempt.outcome === "ok" && attempt.scanner === "sbom")).toHaveLength(1);
  });

  it("backs off after the runner could not be reached, then tries again", async () => {
    fx.repo("alpha");
    await fx.watch("alpha");
    const submit = fx.runner.submit.bind(fx.runner);
    fx.runner.submit = async () => {
      throw new ScanRunnerError("Could not reach the scan runner (ECONNREFUSED).");
    };
    const { schedule } = scheduler();
    expect(await schedule.tick()).toBe("failed");
    expect(schedule.state.lastError).toContain("ECONNREFUSED");
    // A stopped pass does not count as the last pass, so the schedule is still due; it waits out the back-off.
    expect(lastCompletedScheduledPass(fx.db)).toBeNull();
    expect(await schedule.tick()).toBe("backoff");

    fx.runner.submit = submit;
    expect(await schedule.tick(new Date(fx.db.now().getTime() + 31 * 60_000))).toBe("scanned");
    expect(schedule.state.lastError).toBeNull();
  });
});

describe("what scans found", () => {
  it("is clean only when the matcher said clean and checked every ecosystem", () => {
    const base = { hasSbom: true, scanning: false, lastAttempt: null, matchFailed: false };
    const clean = { outcome: "clean" as const, complete: true, findings: [] };
    expect(isClean(clean)).toBe(true);
    expect(commitState({ ...base, match: clean })).toBe("clean");
    expect(isClean({ ...clean, complete: false })).toBe(false);
    expect(commitState({ ...base, match: { ...clean, complete: false } })).toBe("clean-unchecked");
    expect(commitState({ ...base, match: { ...clean, outcome: "no-packages" } })).toBe("no-packages");
    expect(commitState({ ...base, match: null })).toBe("not-matched");
    expect(commitState({ ...base, match: null, matchFailed: true })).toBe("match-failed");
    expect(commitState({ ...base, hasSbom: false, match: null })).toBe("not-scanned");
    expect(commitState({ ...base, hasSbom: false, match: null, lastAttempt: { outcome: "failed" } })).toBe("scan-failed");
    expect(commitState({ ...base, hasSbom: false, scanning: true, match: null })).toBe("scanning");
  });

  it("shows ecosystems a match run could not check, on the commit and in the overview", async () => {
    fx.repo("acme/widget");
    fx.dependencies.set(fx.git(fx.path("acme/widget"), "rev-parse", "HEAD"), FIXED);
    fx.unchecked = [{ ecosystem: "PyPI", reason: "no database" }];
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    const commit = copyScanResults(fx.ctx(), copy!)!.commits[0]!;
    expect(commit.state).toBe("clean-unchecked");
    expect(commit.match).toMatchObject({ outcome: "clean", complete: false, unchecked: [{ ecosystem: "PyPI", reason: "no database" }] });
    expect(securityOverview(fx.ctx()).unchecked).toEqual([{ ecosystem: "PyPI", reasons: ["no database"], repos: [{ copy, path: "acme/widget" }] }]);
  });

  it("lists vulnerable packages at default-branch tips by severity, each once with the repos it is in", async () => {
    fx.repo("alpha");
    fx.repo("beta");
    fx.repo("gamma");
    fx.dependencies.set(fx.git(fx.path("gamma"), "rev-parse", "HEAD"), FIXED);
    await fx.watch("alpha", "beta", "gamma");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    const overview = securityOverview(fx.ctx());
    expect(overview.packages.map((item) => [item.name, item.vulnerability.displayId, item.vulnerability.severity.level, item.repos.map((repo) => repo.path)])).toEqual([
      ["@babel/core", "CVE-2023-45133", "critical", ["alpha", "beta"]],
      ["lodash", "CVE-2021-23337", "high", ["alpha", "beta"]],
      ["lodash", "CVE-2020-28500", "medium", ["alpha", "beta"]],
    ]);
    expect(overview.bySeverity).toMatchObject({ critical: 1, high: 1, medium: 1, low: 0 });
    expect(overview.coverage.map((entry) => [entry.repo.path, entry.status, entry.tip?.state])).toEqual([
      ["alpha", "scanned", "vulnerable"],
      ["beta", "scanned", "vulnerable"],
      ["gamma", "scanned", "clean"],
    ]);
    expect(overview.lastPass).toMatchObject({ outcome: "ok" });
  });

  it("shows an advisory gitlib holds no version of on its own, of unknown severity", () => {
    const packages = vulnerablePackages(
      [{ advisoryId: "OSV-2026-1", advisoryModified: null, ecosystem: "npm", packageName: "x", packageVersion: "1.0.0", purl: null }],
      [],
    );
    expect(packages).toEqual([
      expect.objectContaining({ name: "x", severity: expect.objectContaining({ level: "unknown" }), vulnerabilities: [expect.objectContaining({ displayId: "OSV-2026-1", ids: ["OSV-2026-1"] })] }),
    ]);
  });
});

describe("SBOM observations and leases", () => {
  it("keeps observations append-only, and leases apart from the facts", async () => {
    fx.repo("alpha");
    await fx.watch("alpha");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const db = new DatabaseSync(fx.app.config.appsecDbPath);
    try {
      expect(() => db.exec("UPDATE sbom_observations SET generator = 'x'")).toThrow(/append-only/);
      expect(() => db.exec("DELETE FROM sbom_observations")).toThrow(/append-only/);
    } finally {
      db.close();
    }
    // A lease is coordination, not a fact: it can be changed and removed.
    const leases = new DatabaseSync(fx.app.config.appsecDbPath);
    try {
      leases.exec("INSERT INTO lease_scans VALUES ('local:x', 'job:scan:1:a', '2026-12-01T09:00:00.000Z', '2026-12-01T09:15:00.000Z')");
      leases.exec("UPDATE lease_scans SET expires_at = '2026-12-01T09:30:00.000Z'");
      leases.exec("DELETE FROM lease_scans");
    } finally {
      leases.close();
    }
  });

  it("gives a lease to one holder until it lapses or is released", () => {
    const db = openAppsecDatabase(fx.app.config, { clock: fx.clock.now });
    const first = db.acquireLease("local:x", "job:scan:1:a", 60_000);
    expect(first.acquired).toBe(true);
    expect(db.acquireLease("local:x", "user:cli:2:b", 60_000)).toMatchObject({ acquired: false, heldBy: { holder: "job:scan:1:a" } });
    // Its holder can take it again (and renew it); another cannot renew it.
    expect(db.acquireLease("local:x", "job:scan:1:a", 60_000).acquired).toBe(true);
    expect(db.renewLease("local:x", "user:cli:2:b", 60_000)).toBe(false);
    expect(db.renewLease("local:x", "job:scan:1:a", 60_000)).toBe(true);

    fx.clock.set(new Date(fx.db.now().getTime() + 61_000).toISOString());
    expect(db.currentLeases().size).toBe(0);
    expect(db.acquireLease("local:x", "user:cli:2:b", 60_000).acquired).toBe(true);
    db.releaseLease("local:x", "job:scan:1:a");
    expect([...db.currentLeases().keys()]).toEqual(["local:x"]);
    db.releaseLease("local:x", "user:cli:2:b");
    expect(db.currentLeases().size).toBe(0);
  });
});
