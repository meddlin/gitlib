import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DependabotReport, DependabotPr } from "@gitlib/core";
import {
  AppsecDisabledError,
  AppsecTriageError,
  copyIssues,
  correctAliases,
  currentDependencyOccurrences,
  dependencyIssueKey,
  dependencyOccurrences,
  groupsWithCorrections,
  issueDetail,
  issueOverview,
  ISSUE_RULES_VERSION,
  manifestOf,
  mergeIssue,
  openAppsecDatabase,
  recordStatement,
  resolveIssue,
  runRematchPass,
  runScanPass,
  ScanScheduler,
  splitIssue,
  syncIdentities,
  syncIssues,
  unmergeIssue,
  withdrawAliasCorrection,
  withdrawStatement,
  type DependencyIssue,
  type LocalCopyKey,
  type SbomComponent,
} from "../src/index.js";
import { GHSA_BABEL, GHSA_LODASH, GHSA_LODASH_REDOS } from "./dependencies-fixtures.js";
import { FakeForge } from "./identities-fixture.js";
import { FIXED, ScanFixture, VULNERABLE } from "./scanning-fixture.js";

let fx: ScanFixture;
beforeEach(() => {
  fx = new ScanFixture();
});
afterEach(() => fx.cleanup());

const web = "user:web" as const;
const cli = "user:cli" as const;

/** A repo on main with a tagged first commit and a second commit at the tip. */
function taggedRepo(name: string): { repo: string; tag: string; tip: string } {
  const repo = fx.repo(name);
  fx.git(repo, "tag", "v1.0");
  const tag = fx.git(repo, "rev-parse", "HEAD");
  const tip = fx.commit(repo, "second");
  return { repo, tag, tip };
}

/** Moves the clock `ms` past the newest recording. */
function later(ms: number): void {
  const newest = fx.db.listRuns({ limit: 1 })[0];
  const base = Math.max(fx.db.now().getTime(), Date.parse(newest?.endedAt ?? newest?.startedAt ?? fx.db.now().toISOString()));
  fx.clock.set(new Date(base + ms + 1_000).toISOString());
}

async function scanned(name = "acme/widget"): Promise<{ copy: LocalCopyKey; tag: string; tip: string; repo: string }> {
  const made = taggedRepo(name);
  const [copy] = await fx.watch(name);
  await runScanPass(fx.scanCtx(), { trigger: "schedule" });
  return { copy: copy!, ...made };
}

const summary = (issue: DependencyIssue) => [issue.name, issue.manifest, issue.displayId, issue.state, issue.tip, issue.tags];
const byName = (issues: readonly DependencyIssue[], name: string, displayId?: string) =>
  issues.find((issue) => issue.name === name && (displayId === undefined || issue.displayId === displayId))!;

describe("dependency issues", () => {
  it("are sorted from a scan pass: one per manifest, package and advisory, linked from each occurrence", async () => {
    const { copy, tip } = await scanned();
    const result = copyIssues(fx.ctx(), copy);
    expect(result.unsorted).toBe(0);
    // The tip and the tag have the same vulnerable packages: three issues, each at both.
    expect(result.issues.map(summary)).toEqual([
      ["@babel/core", "package-lock.json", "CVE-2023-45133", "open", true, ["v1.0"]],
      ["lodash", "package-lock.json", "CVE-2021-23337", "open", true, ["v1.0"]],
      ["lodash", "package-lock.json", "CVE-2020-28500", "open", true, ["v1.0"]],
    ]);
    const lodash = byName(result.issues, "lodash", "CVE-2021-23337");
    const lineage = result.lineage!;
    expect(lodash).toMatchObject({
      package: "pkg:npm/lodash",
      ecosystem: "npm",
      firstAdvisory: "GHSA-35jh-r3h4-6jhm",
      versions: ["4.17.20"],
      licenses: ["MIT"],
      severity: { level: "high" },
      statement: null,
      suppressed: false,
      handle: lodash.issue.slice(0, 12),
    });
    // The key is the identities doc's: lineage + manifest path + package + first advisory.
    expect(lodash.issue).toBe(dependencyIssueKey(lineage, { manifest: "package-lock.json", package: "pkg:npm/lodash", advisory: "GHSA-35jh-r3h4-6jhm" }));
    expect(lodash.firstSeen).toEqual(expect.stringMatching(/^2026-12-01T/));
    expect(lodash.history.map((event) => event.type)).toEqual(["first-seen"]);

    // One sync recording by job:issues wrote the issues and the links, as facts.
    const syncs = fx.db.listRuns({ kind: "job" }).filter((run) => run.actor === "job:issues");
    expect(syncs).toHaveLength(1);
    expect(syncs[0]).toMatchObject({ source: `gitlib issues (sorting rules v${ISSUE_RULES_VERSION})`, outcome: "ok", detail: { trigger: "scan", pending: 3 } });
    expect(fx.rows("issues")).toHaveLength(3);
    expect(fx.rows("issue_links")).toHaveLength(3);
    expect(fx.rows("issue_links")[0]).toMatchObject({ kind: "dependency", lineage_root: lineage, method: "rules", rules: 1, commit_sha: null });

    // Sorting again writes nothing; a re-match that reports the same findings adds no links.
    expect(syncIssues(fx.db, { trigger: "cli" })).toMatchObject({ recordingId: null, occurrences: 3, linked: 0 });
    later(1_000);
    await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });
    expect(fx.rows("issue_links")).toHaveLength(3);
    expect(tip).toHaveLength(40);
  });

  it("are one per manifest: the same vulnerable package in two lockfiles is two issues, two versions in one lockfile one", async () => {
    const { tag, tip } = taggedRepo("acme/widget");
    fx.dependencies.set(tip, [
      { name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/package-lock.json"], licenses: ["MIT"] },
      { name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/tools/package-lock.json"], licenses: ["MIT"] },
      { name: "lodash", version: "4.17.19", purl: "pkg:npm/lodash@4.17.19", locations: ["/tools/package-lock.json"], licenses: ["MIT"] },
    ]);
    fx.dependencies.set(tag, FIXED);
    fx.advisories.set("lodash@4.17.19", [GHSA_LODASH]);
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH]);
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    const issues = copyIssues(fx.ctx(), copy!).issues;
    expect(issues.map((issue) => [issue.manifest, issue.versions, issue.occurrences]).sort()).toEqual([
      ["package-lock.json", ["4.17.20"], 1],
      ["tools/package-lock.json", ["4.17.19", "4.17.20"], 2],
    ]);
  });

  it("keep their key when the package is upgraded to a version that is still vulnerable, and move to tags only when fixed at the tip", async () => {
    const { copy, repo } = await scanned();
    const before = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337").issue;

    const upgraded = fx.commit(repo, "lodash 4.17.20 → 4.17.20-patch");
    fx.dependencies.set(upgraded, [{ name: "lodash", version: "4.17.20-1", purl: "pkg:npm/lodash@4.17.20-1", locations: ["/package-lock.json"], licenses: ["MIT"] }]);
    fx.advisories.set("lodash@4.17.20-1", [GHSA_LODASH]);
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "web" });
    const after = copyIssues(fx.ctx(), copy).issues;
    // Open means at the tip, so it lists the tip's version, not the tag's older one.
    expect(byName(after, "lodash", "CVE-2021-23337")).toMatchObject({ issue: before, state: "open", versions: ["4.17.20-1"], tags: ["v1.0"] });
    // The ReDoS advisory and @babel/core are still at the tag only, with the tag's versions.
    expect(byName(after, "lodash", "CVE-2020-28500")).toMatchObject({ state: "tags-only", tip: false, tags: ["v1.0"], versions: ["4.17.20"] });
    expect(byName(after, "@babel/core")).toMatchObject({ state: "tags-only" });

    const fixed = fx.commit(repo, "upgrade everything");
    fx.dependencies.set(fixed, FIXED);
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "web" });
    const now = copyIssues(fx.ctx(), copy);
    expect(now.issues.every((issue) => issue.state === "tags-only")).toBe(true);

    // With the tag gone too, the issues are gone, kept for their history.
    fx.git(repo, "tag", "-d", "v1.0");
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "web" });
    const gone = copyIssues(fx.ctx(), copy);
    expect(gone.issues).toEqual([]);
    expect(gone.gone.map((issue) => [issue.name, issue.state])).toEqual(
      expect.arrayContaining([
        ["lodash", "gone"],
        ["@babel/core", "gone"],
      ]),
    );
  });

  it("sort an advisory reported later under another id into the issue of the vulnerability it is an alias of", async () => {
    const { copy, tip } = await scanned();
    const issue = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    // The feed later carries a second record of the same vulnerability (same CVE alias).
    const mirror = { ...GHSA_LODASH, id: "OSV-2021-1001", modified: "2024-05-01T00:00:00Z", aliases: ["CVE-2021-23337"] };
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH, GHSA_LODASH_REDOS, mirror]);
    later(1_000);
    const rematch = await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });
    // Tip and tag share one SBOM, so the new advisory is one occurrence.
    expect(rematch.issues).toMatchObject({ linked: 1, issues: 0 });
    const after = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    expect(after.issue).toBe(issue.issue);
    expect(after.vulnerabilities[0]!.advisories.map((advisory) => advisory.id)).toEqual(["GHSA-35jh-r3h4-6jhm", "OSV-2021-1001"]);
    expect(copyIssues(fx.ctx(), copy).issues).toHaveLength(3);
    expect(tip).toBeDefined();
  });

  it("keep a finding no SBOM component matches, with no manifest and the matcher's name for the package", () => {
    const components: SbomComponent[] = [];
    const [occurrence] = dependencyOccurrences("a".repeat(40), "b".repeat(64), components, [
      { advisoryId: "GHSA-1", advisoryModified: null, ecosystem: "PyPI", packageName: "Requests", packageVersion: "2.19.0", purl: null },
    ]);
    expect(occurrence).toMatchObject({ position: null, issue: { parts: { manifest: "", package: "osv:PyPI/Requests", advisory: "GHSA-1" } } });
    expect(manifestOf(["/services/api/package-lock.json"])).toBe("services/api/package-lock.json");
    expect(manifestOf(["/b/RECORD", "/a/METADATA"])).toBe("a/METADATA");
    expect(manifestOf([])).toBe("");
  });

  it("are never one of the repository's own packages, even one that shares a purl with a dependency", () => {
    const component = (position: number, locations: string[], project: boolean): SbomComponent => ({
      position,
      type: "library",
      purl: "pkg:npm/api@1.0.0",
      package: "pkg:npm/api",
      packageVersion: "pkg:npm/api@1.0.0",
      ecosystem: "npm",
      rawPurl: null,
      name: "api",
      version: "1.0.0",
      hashes: [],
      locations,
      licenses: [],
      project,
    });
    // services/api is the project named "api"; services/web depends on the public package of the same name.
    const components = [component(0, ["/services/api/package-lock.json"], true), component(1, ["/services/web/package-lock.json"], false)];
    const occurrences = dependencyOccurrences("a".repeat(40), "b".repeat(64), components, [
      { advisoryId: "MAL-2025-1", advisoryModified: null, ecosystem: "npm", packageName: "api", packageVersion: "1.0.0", purl: "pkg:npm/api@1.0.0" },
    ]);
    expect(occurrences.map((occurrence) => [occurrence.position, occurrence.issue.parts.manifest])).toEqual([[1, "services/web/package-lock.json"]]);
  });

  it("are sorted when the scan schedule starts, for findings recorded before issues existed", async () => {
    const { copy } = await scanned();
    // Simulate findings never sorted: a fresh home where the scan happened but no sort ran is not reachable from here,
    // so check the schedule's first tick runs the sort (and writes nothing when there is nothing to do).
    const scheduler = new ScanScheduler({ enabled: () => true, hasDatabase: () => true, context: () => fx.scanCtx() });
    const before = fx.db.listRuns().length;
    later(1_000);
    await scheduler.tick();
    expect(fx.db.listRuns().filter((run) => run.actor === "job:issues")).toHaveLength(1);
    expect(fx.db.listRuns().length).toBeGreaterThanOrEqual(before);
    expect(copyIssues(fx.ctx(), copy).unsorted).toBe(0);
  });
});

describe("suppressions (OpenVEX statements)", () => {
  it("close an issue for the whole lineage, show who, when and why, and can be withdrawn", async () => {
    const { copy } = await scanned();
    const lodash = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    later(60_000);
    const written = recordStatement(
      fx.db,
      lodash.issue,
      { status: "not_affected", justification: "vulnerable_code_not_in_execute_path", reason: "We never call template()." },
      { actor: web },
    );
    expect(written).toMatchObject({ issue: lodash.issue, scope: "lineage", backdated: false });

    const suppressed = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    expect(suppressed).toMatchObject({
      state: "suppressed",
      suppressed: true,
      statement: { status: "not_affected", justification: "vulnerable_code_not_in_execute_path", reason: "We never call template().", actor: "user:web", scope: "lineage", withdrawn: false },
    });
    // Suppressed issues sort after open ones.
    expect(copyIssues(fx.ctx(), copy).issues.at(-1)!.issue).toBe(lodash.issue);
    expect(issueOverview(fx.ctx())).toMatchObject({ suppressed: 1, kinds: [{ kind: "dependency", total: 2, suppressed: 1 }] });

    later(60_000);
    withdrawStatement(fx.db, lodash.issue, { actor: cli, reason: "We do call it after all." });
    const reopened = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    expect(reopened).toMatchObject({ state: "open", statement: null });
    expect(reopened.history.map((event) => [event.type, event.actor, event.type === "statement" ? [event.statement.status, event.statement.withdrawn, event.statement.reason] : null])).toEqual([
      ["first-seen", "job:issues", null],
      ["statement", "user:web", ["not_affected", false, "We never call template()."]],
      ["statement", "user:cli", ["not_affected", true, "We do call it after all."]],
    ]);
    const log = copyIssues(fx.ctx(), copy).log;
    expect(log.map((event) => event.type)).toEqual(["statement", "statement"]);
    expect(() => withdrawStatement(fx.db, lodash.issue, { actor: cli })).toThrow(AppsecTriageError);
  });

  it("flag a backdated statement, end at their expiry, and refuse what OpenVEX does not allow", async () => {
    const { copy } = await scanned();
    const lodash = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    later(10 * 86_400_000);
    const now = fx.db.now().getTime();
    const backdated = recordStatement(
      fx.db,
      lodash.issue,
      { status: "fixed", reason: "Patched in our fork.", validFrom: new Date(now - 5 * 86_400_000), validTo: new Date(now + 86_400_000) },
      { actor: web },
    );
    expect(backdated.backdated).toBe(true);
    expect(byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337")).toMatchObject({ state: "suppressed", statement: { status: "fixed", backdated: true } });
    // After it expires the issue is open again.
    later(2 * 86_400_000);
    expect(byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337")).toMatchObject({ state: "open", statement: null });

    expect(() => recordStatement(fx.db, lodash.issue, { status: "not_affected" }, { actor: web })).toThrow(/justification or write a reason/);
    expect(() => recordStatement(fx.db, lodash.issue, { status: "affected" }, { actor: web })).toThrow(/needs a reason/);
    expect(() => recordStatement(fx.db, lodash.issue, { status: "fixed", justification: "component_not_present" }, { actor: web })).toThrow(/Only a not_affected/);
    expect(() => recordStatement(fx.db, lodash.issue, { status: "fixed", reason: "x", validFrom: "2026-12-20", validTo: "2026-12-19" }, { actor: web })).toThrow(/expire after/);
    // under_investigation and affected leave the issue open, with the statement shown.
    recordStatement(fx.db, lodash.issue, { status: "under_investigation" }, { actor: web });
    expect(byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337")).toMatchObject({ state: "open", statement: { status: "under_investigation" } });
  });

  it("can be scoped to one copy, which takes precedence over the lineage's for that copy only", async () => {
    const origin = fx.repo("acme/widget");
    fx.clone(origin, "fork/widget");
    const [a, b] = await fx.watch("acme/widget", "fork/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const lodash = byName(copyIssues(fx.ctx(), a!).issues, "lodash", "CVE-2021-23337");
    // One lineage: the fork has the same issue.
    expect(byName(copyIssues(fx.ctx(), b!).issues, "lodash", "CVE-2021-23337").issue).toBe(lodash.issue);

    recordStatement(fx.db, lodash.issue, { status: "not_affected", justification: "vulnerable_code_not_present" }, { actor: web });
    recordStatement(fx.db, lodash.issue, { status: "affected", reason: "The fork re-enabled templates.", copy: b! }, { actor: web });
    expect(byName(copyIssues(fx.ctx(), a!).issues, "lodash", "CVE-2021-23337")).toMatchObject({ state: "suppressed", statement: { scope: "lineage" } });
    expect(byName(copyIssues(fx.ctx(), b!).issues, "lodash", "CVE-2021-23337")).toMatchObject({ state: "open", statement: { scope: b, status: "affected" } });
    // Open anywhere counts as open on the Security page, once.
    const overview = issueOverview(fx.ctx());
    expect(overview.open.filter((issue) => issue.issue === lodash.issue).map((issue) => issue.repos.map((repo) => repo.path))).toEqual([["fork/widget"]]);

    const other = fx.repo("other/thing");
    await fx.watch("other/thing");
    const [otherCopy] = [...(await syncIdentities(fx.ctx(), { trigger: "cli" })).copies.filter((entry) => entry.path === "other/thing").map((entry) => entry.copy)];
    expect(other).toBeDefined();
    expect(() => recordStatement(fx.db, lodash.issue, { status: "under_investigation", copy: otherCopy! }, { actor: web })).toThrow(/not a copy of this issue's repository/);
  });

  it("are refused, like every appsec write, while appsec is off", async () => {
    const { copy } = await scanned();
    const lodash = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    fx.app.setAppsecEnabled(false);
    const db = fx.db;
    expect(() => recordStatement(db, lodash.issue, { status: "under_investigation" }, { actor: web })).toThrow(AppsecDisabledError);
    expect(() => syncIssues(db, { trigger: "cli" })).toThrow(AppsecDisabledError);
    expect(() => openAppsecDatabase(fx.app.config)).toThrow(AppsecDisabledError);
  });
});

describe("merging and splitting", () => {
  it("merges an issue into another of the same repository, whose statements then cover both, and unmerges it", async () => {
    const { copy } = await scanned();
    const issues = copyIssues(fx.ctx(), copy).issues;
    const injection = byName(issues, "lodash", "CVE-2021-23337");
    const redos = byName(issues, "lodash", "CVE-2020-28500");

    later(1_000);
    mergeIssue(fx.db, redos.issue, injection.issue, { actor: web, reason: "One upgrade fixes both." });
    const merged = copyIssues(fx.ctx(), copy).issues;
    expect(merged).toHaveLength(2);
    const both = byName(merged, "lodash", "CVE-2021-23337");
    expect(both).toMatchObject({ issue: injection.issue, mergedFrom: [redos.issue], occurrences: 2 });
    expect(both.vulnerabilities.map((vulnerability) => vulnerability.displayId)).toEqual(["CVE-2021-23337", "CVE-2020-28500"]);
    expect(both.history.map((event) => event.type)).toEqual(["first-seen", "first-seen", "merge"]);

    // A statement on the merged-away issue lands on the issue it is merged into.
    const written = recordStatement(fx.db, redos.issue, { status: "not_affected", justification: "vulnerable_code_not_in_execute_path" }, { actor: web });
    expect(written.issue).toBe(injection.issue);
    expect(byName(copyIssues(fx.ctx(), copy).issues, "lodash")).toMatchObject({ state: "suppressed" });
    expect(resolveIssue(fx.db, redos.handle).issue).toBe(redos.issue);
    expect(issueDetail(fx.ctx(), resolveIssue(fx.db, redos.handle))).toMatchObject({ canonical: injection.issue, copies: [{ path: "acme/widget" }] });

    expect(() => mergeIssue(fx.db, redos.issue, injection.issue, { actor: web })).toThrow(/already triaged as/);
    later(1_000);
    unmergeIssue(fx.db, redos.issue, { actor: cli });
    const apart = copyIssues(fx.ctx(), copy).issues;
    expect(apart).toHaveLength(3);
    expect(byName(apart, "lodash", "CVE-2020-28500")).toMatchObject({ state: "open", mergedFrom: [] });
    expect(byName(apart, "lodash", "CVE-2020-28500").history.map((event) => event.type)).toEqual(["first-seen", "merge", "unmerge"]);
    // The issue it was merged into keeps both events in its history too.
    expect(byName(apart, "lodash", "CVE-2021-23337").history.map((event) => event.type)).toEqual(["first-seen", "merge", "statement", "unmerge"]);
    expect(() => unmergeIssue(fx.db, redos.issue, { actor: cli })).toThrow(/is not merged/);
  });

  it("refuses to merge issues of different repositories", async () => {
    const { copy } = await scanned();
    const mine = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    fx.repo("other/thing");
    const [other] = await fx.watch("other/thing");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const theirs = byName(copyIssues(fx.ctx(), other!).issues, "lodash", "CVE-2021-23337");
    expect(theirs.issue).not.toBe(mine.issue);
    expect(() => mergeIssue(fx.db, theirs.issue, mine.issue, { actor: web })).toThrow(/same repository/);
  });

  it("splits an advisory the rules put into an issue out into its own, where its later occurrences go too", async () => {
    const { copy, repo } = await scanned();
    const mirror = { ...GHSA_LODASH, id: "OSV-2021-1001", modified: "2024-05-01T00:00:00Z", aliases: ["CVE-2021-23337"] };
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH, GHSA_LODASH_REDOS, mirror]);
    later(1_000);
    await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });
    const issue = byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337");
    expect(issue.occurrences).toBe(2);
    // OSV-2021-1001 is an alias of the advisory the issue is keyed by: split off, it would be a second issue for the
    // same vulnerability, so it is not offered. Once corrected as a different vulnerability, it is.
    expect(issue.splittable).toEqual([]);
    correctAliases(fx.db, "OSV-2021-1001", "GHSA-35jh-r3h4-6jhm", "different", { actor: web });
    expect(byName(copyIssues(fx.ctx(), copy).issues, "lodash", "CVE-2021-23337").splittable).toEqual(["OSV-2021-1001"]);
    withdrawAliasCorrection(fx.db, "OSV-2021-1001", "GHSA-35jh-r3h4-6jhm", { actor: web });

    expect(() => splitIssue(fx.db, issue.issue, "GHSA-35jh-r3h4-6jhm", { actor: web })).toThrow(/is keyed by/);
    expect(() => splitIssue(fx.db, issue.issue, "GHSA-nope", { actor: web })).toThrow(/no occurrence/);
    const split = splitIssue(fx.db, issue.issue, "OSV-2021-1001", { actor: web, reason: "A different flaw." });
    expect(split.moved).toBe(1);
    const after = copyIssues(fx.ctx(), copy).issues;
    expect(after).toHaveLength(4);
    const own = after.find((entry) => entry.issue === split.into)!;
    expect(own).toMatchObject({ firstAdvisory: "OSV-2021-1001", manifest: "package-lock.json", package: "pkg:npm/lodash", occurrences: 1 });
    expect(own.history.map((event) => event.type)).toEqual(["first-seen", "split"]);
    expect(byName(after, "lodash", "CVE-2021-23337").history.at(-1)).toMatchObject({ type: "split", advisory: "OSV-2021-1001", reason: "A different flaw." });

    // A new commit with the same vulnerable lodash: its OSV-2021-1001 occurrence goes to the split-off issue.
    const next = fx.commit(repo, "touch");
    fx.dependencies.set(next, [{ name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/package-lock.json"], licenses: ["MIT"] }]);
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "web" });
    const again = copyIssues(fx.ctx(), copy).issues;
    expect(again.find((entry) => entry.issue === split.into)).toMatchObject({ tip: true, state: "open" });
  });
});

describe("alias corrections", () => {
  it("keep apart advisories the feed calls aliases, so a later one starts its own issue, and join ones it does not", async () => {
    const { copy } = await scanned();
    correctAliases(fx.db, "OSV-2021-1001", "GHSA-35jh-r3h4-6jhm", "different", { actor: web, reason: "Separate flaw, same CVE by mistake." });
    const mirror = { ...GHSA_LODASH, id: "OSV-2021-1001", modified: "2024-05-01T00:00:00Z", aliases: ["CVE-2021-23337"] };
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH, GHSA_LODASH_REDOS, mirror]);
    later(1_000);
    await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });
    const issues = copyIssues(fx.ctx(), copy).issues;
    expect(issues.filter((issue) => issue.name === "lodash")).toHaveLength(3);
    expect(copyIssues(fx.ctx(), copy).log[0]).toMatchObject({ type: "alias", kind: "different", advisories: ["GHSA-35jh-r3h4-6jhm", "OSV-2021-1001"] });

    // "same" joins two groups the feed keeps apart, in every view.
    correctAliases(fx.db, "GHSA-29mw-wpgm-hmr9", "GHSA-67hx-6x53-jw92", "same", { actor: web });
    const joined = groupsWithCorrections(fx.db).find((group) => group.ids.includes("GHSA-29mw-wpgm-hmr9"))!;
    expect(joined.ids).toEqual(expect.arrayContaining(["GHSA-67hx-6x53-jw92", "CVE-2023-45133"]));
    withdrawAliasCorrection(fx.db, "GHSA-67hx-6x53-jw92", "GHSA-29mw-wpgm-hmr9", { actor: web });
    expect(groupsWithCorrections(fx.db).find((group) => group.ids.includes("GHSA-29mw-wpgm-hmr9"))!.ids).not.toContain("GHSA-67hx-6x53-jw92");
    expect(() => withdrawAliasCorrection(fx.db, "GHSA-67hx-6x53-jw92", "GHSA-29mw-wpgm-hmr9", { actor: web })).toThrow(/no correction/);
    expect(() => correctAliases(fx.db, "GHSA-1", "GHSA-1", "same", { actor: web })).toThrow(/two different/);
  });
});

describe("the Dependabot link", () => {
  function pr(values: Partial<DependabotPr>): DependabotPr {
    return {
      repo: "acme/widget",
      number: 7,
      title: "Bump lodash from 4.17.20 to 4.17.21",
      url: "https://github.com/acme/widget/pull/7",
      author: "app/dependabot",
      headRefName: "dependabot/npm_and_yarn/lodash-4.17.21",
      ecosystem: "npm_and_yarn",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      labels: [],
      commitCount: 1,
      updateType: "patch",
      dependencies: ["lodash"],
      ci: { state: "success" },
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      ...values,
    };
  }

  it("shows an open Dependabot pull request for an issue's package as a fix in progress", async () => {
    const upstream = fx.repo("upstream/widget");
    fx.clone(upstream, "widget", "https://github.com/Acme/Widget.git");
    const forge = new FakeForge();
    forge.put({ provider: "github", host: "github.com", repoId: 1296269, slug: "Acme/Widget" });
    const [copy] = await fx.watch("widget");
    await syncIdentities(fx.ctx(forge), { trigger: "web" });
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    const report: DependabotReport = {
      checkedAt: "2026-12-10T01:00:00.000Z",
      watched: [],
      skipped: [],
      items: [
        { pr: pr({}), bucket: "ready", reasons: [], actions: [] },
        { pr: pr({ number: 8, dependencies: ["lodash"], ecosystem: "pip", headRefName: "dependabot/pip/lodash-1" }), bucket: "waiting", reasons: [], actions: [] },
        { pr: pr({ number: 9, repo: "someone/else" }), bucket: "ready", reasons: [], actions: [] },
      ],
      errors: [],
      truncatedOwners: [],
      warnings: [],
      rateLimit: null,
    };
    fx.app.dependabotStore.saveRun(report, { trigger: "cli", startedAt: report.checkedAt, finishedAt: report.checkedAt });

    const issues = copyIssues(fx.ctx(), copy!).issues;
    expect(byName(issues, "lodash", "CVE-2021-23337").dependabot).toEqual([
      { repo: "acme/widget", number: 7, title: "Bump lodash from 4.17.20 to 4.17.21", url: "https://github.com/acme/widget/pull/7", bucket: "ready", observedAt: report.checkedAt },
    ]);
    expect(byName(issues, "@babel/core").dependabot).toEqual([]);
  });
});

describe("the occurrence pipeline", () => {
  it("reads the occurrences at watched tips and tags, each with where it is", async () => {
    const { copy, tag, tip } = await scanned();
    const current = [...currentDependencyOccurrences(fx.db).values()];
    expect(current).toHaveLength(3);
    // Tip and tag have the same SBOM, so each occurrence is at both commits.
    expect(current[0]!.places.map((place) => [place.copy, place.commit, place.tip])).toEqual([
      [copy, tip, true],
      [copy, tag, false],
    ]);
    expect(VULNERABLE).toHaveLength(3);
    expect(GHSA_BABEL.id).toBe("GHSA-67hx-6x53-jw92");
  });
});
