import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearSinceWhenCache, cveExposure, runRematchPass, runScanPass, type ManifestHistory } from "../src/index.js";
import { GHSA_LODASH, revised } from "./dependencies-fixtures.js";
import { ReportFixture } from "./reports-fixture.js";

let fx: ReportFixture;
beforeEach(() => {
  fx = new ReportFixture();
  clearSinceWhenCache();
});
afterEach(() => fx.cleanup());

/**
 * acme/widget: lodash 4.17.19 at v0.9, then 4.17.20 from "lodash 4.17.20" on, through v1.0 to the tip.
 * acme/fixed: lodash 4.17.20 at v1.0, upgraded to 4.17.21 at the tip.
 * acme/gadget: lodash 4.17.21 only.
 */
function threeRepos() {
  const widget = fx.repo("acme/widget");
  const v09 = fx.commitLock(widget, { lodash: "4.17.19" }, "add lodash");
  fx.git(widget, "tag", "v0.9");
  const arrived = fx.commitLock(widget, { lodash: "4.17.20" }, "lodash 4.17.20");
  const v10 = fx.commitOther(widget, "docs", { lodash: "4.17.20" });
  fx.git(widget, "tag", "v1.0");
  const tip = fx.commitOther(widget, "more docs", { lodash: "4.17.20" });

  const fixed = fx.repo("acme/fixed");
  const fixedTag = fx.commitLock(fixed, { lodash: "4.17.20" }, "add lodash");
  fx.git(fixed, "tag", "v1.0");
  const fixedTip = fx.commitLock(fixed, { lodash: "4.17.21" }, "upgrade lodash");

  const gadget = fx.repo("acme/gadget");
  fx.commitLock(gadget, { lodash: "4.17.21" }, "add lodash");
  return { widget: { v09, arrived, v10, tip }, fixed: { tag: fixedTag, tip: fixedTip } };
}

describe("the CVE exposure search", () => {
  it("lists the watched repos, commits and refs that include a package affected by any id of the vulnerability, with since when", async () => {
    const commits = threeRepos();
    await fx.watch("acme/widget", "acme/fixed", "acme/gadget");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });

    const result = cveExposure(fx.ctx(), "CVE-2021-23337");
    expect(result.vulnerability).toMatchObject({
      displayId: "CVE-2021-23337",
      ids: ["CVE-2021-23337", "GHSA-35jh-r3h4-6jhm"],
      severity: { level: "high" },
      published: "2021-02-15T21:05:44.000Z",
      ecosystems: ["npm"],
      advisories: [expect.objectContaining({ id: "GHSA-35jh-r3h4-6jhm", summary: expect.any(String) })],
    });
    expect(result.watched).toBe(3);
    expect(result.exposed.map((repo) => [repo.path, repo.tip?.state])).toEqual([
      ["acme/fixed", "not-affected"],
      ["acme/widget", "affected"],
    ]);

    const widget = result.exposed.find((repo) => repo.path === "acme/widget")!;
    // The tip and v1.0, by their refs; v0.9 had 4.17.19, which this advisory does not affect.
    expect(widget.commits.map((commit) => [commit.commit, commit.refs.map((ref) => ref.name), commit.tip])).toEqual([
      [commits.widget.tip, ["main"], true],
      [commits.widget.v10, ["v1.0"], false],
    ]);
    expect(widget.commits[0]!.packages).toEqual([
      { ecosystem: "npm", name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", manifests: ["/package-lock.json"], advisories: ["GHSA-35jh-r3h4-6jhm"], baseImage: null },
    ]);
    // Since when: walked back from the tip, the commit lodash 4.17.20 arrived in.
    expect(widget.sinceWhen).toEqual([
      expect.objectContaining({
        name: "lodash",
        version: "4.17.20",
        manifest: "/package-lock.json",
        from: commits.widget.tip,
        result: expect.objectContaining({ ok: true, sinceWhen: expect.objectContaining({ commit: commits.widget.arrived, subject: "lodash 4.17.20", bound: "exact" }) }),
      }),
    ]);

    // Fixed at the tip: affected at v1.0 only, and since when is walked back from there.
    const fixed = result.exposed.find((repo) => repo.path === "acme/fixed")!;
    expect(fixed.commits.map((commit) => commit.refs.map((ref) => ref.name))).toEqual([["v1.0"]]);
    expect(fixed.sinceWhen[0]).toMatchObject({ from: commits.fixed.tag, result: { ok: true, sinceWhen: { commit: commits.fixed.tag } } });

    // Checked and not there.
    expect(result.notAffected).toEqual([expect.objectContaining({ path: "acme/gadget", commits: 1 })]);
    expect(result.gaps).toEqual([]);
  });

  it("accepts any alias in any case and shows the group by its display id", async () => {
    threeRepos();
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    for (const query of ["GHSA-35jh-r3h4-6jhm", "ghsa-35JH-r3h4-6jhm", " cve-2021-23337 "]) {
      const result = cveExposure(fx.ctx(), query, { sinceWhen: false });
      expect(result.vulnerability?.displayId).toBe("CVE-2021-23337");
      expect(result.exposed).toHaveLength(1);
      expect(result.exposed[0]!.sinceWhen.every((entry) => entry.result === null)).toBe(true);
    }
    // The other lodash advisory is another vulnerability, with its own display id.
    expect(cveExposure(fx.ctx(), "GHSA-29mw-wpgm-hmr9", { sinceWhen: false }).vulnerability?.displayId).toBe("CVE-2020-28500");
    // No match run reported it: nothing scanned is known to be affected, and every commit matched in full says so.
    const unknown = cveExposure(fx.ctx(), "CVE-1999-0001");
    expect(unknown).toMatchObject({ vulnerability: null, exposed: [], gaps: [] });
    expect(unknown.notAffected.map((repo) => repo.path)).toEqual(["acme/widget"]);
  });

  it("lists followed commits that say nothing about it as not checked, never as not affected", async () => {
    threeRepos();
    const other = fx.repo("acme/other");
    fx.commitLock(other, { "left-pad": "1.3.0" }, "add left-pad");
    const [widgetCopy, otherCopy] = await fx.watch("acme/widget", "acme/other");
    await runScanPass(fx.scanCtx(), { trigger: "cli", copies: [widgetCopy!] });
    // acme/other is matched without an npm database: its packages were not looked up.
    fx.unchecked = [{ ecosystem: "npm", reason: "no database" }];
    await runScanPass(fx.scanCtx(), { trigger: "cli", copies: [otherCopy!] });
    // Watched after the scan: nothing of it scanned yet.
    fx.repo("acme/later");
    await fx.watch("acme/later");

    const result = cveExposure(fx.ctx(), "CVE-2021-23337", { sinceWhen: false });
    expect(result.notAffected).toEqual([]);
    expect(result.gaps.map((gap) => [gap.path, gap.refs.map((ref) => ref.name), gap.state])).toEqual(
      expect.arrayContaining([
        ["acme/later", ["main"], "not-scanned"],
        ["acme/other", ["main"], "unchecked"],
      ]),
    );
    expect(result.gaps.find((gap) => gap.path === "acme/other")?.detail).toBe("no advisory database for npm");
  });

  it("says a commit's match failed, rather than that it is not matched yet", async () => {
    threeRepos();
    const [copy] = await fx.watch("acme/widget");
    fx.matchFailure = "osv-scanner failed (exit code 2): panic: boom";
    await runScanPass(fx.scanCtx(), { trigger: "cli", copies: [copy!] });
    const gap = cveExposure(fx.ctx(), "CVE-2021-23337", { sinceWhen: false }).gaps.find((each) => each.path === "acme/widget");
    expect(gap).toMatchObject({ state: "not-matched", detail: expect.stringContaining("its match failed: ") });
    expect(gap!.detail).toContain("panic: boom");
  });

  it("reads as of a time: an alias gitlib learned later is not found before then", async () => {
    threeRepos();
    await fx.watch("acme/widget");
    const before = fx.later();
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const scanned = fx.later();

    expect(cveExposure(fx.ctx(), "CVE-2021-23337", { asOf: before, sinceWhen: false })).toMatchObject({ asOf: before, vulnerability: null, exposed: [] });
    // Not matched yet at `before`: the tip is followed but has no SBOM then.
    expect(cveExposure(fx.ctx(), "CVE-2021-23337", { asOf: before, sinceWhen: false }).gaps.map((gap) => gap.state)).toContain("not-scanned");

    // The advisory gains a second CVE alias; a re-match records the new version.
    fx.advisories.set("lodash@4.17.20", [revised(GHSA_LODASH, { modified: "2026-12-20T00:00:00Z", aliases: ["CVE-2021-23337", "CVE-2099-0001"] })]);
    await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });

    expect(cveExposure(fx.ctx(), "CVE-2099-0001", { asOf: scanned, sinceWhen: false }).vulnerability).toBeNull();
    const now = cveExposure(fx.ctx(), "CVE-2099-0001", { sinceWhen: false });
    expect(now.vulnerability).toMatchObject({ displayId: "CVE-2021-23337", ids: ["CVE-2021-23337", "CVE-2099-0001", "GHSA-35jh-r3h4-6jhm"] });
    expect(now.exposed.map((repo) => repo.path)).toEqual(["acme/widget"]);
    // The re-match no longer reports the ReDoS advisory: as of now nothing has it; as of the scan the tip did.
    expect(cveExposure(fx.ctx(), "CVE-2020-28500", { sinceWhen: false }).exposed).toEqual([]);
    expect(cveExposure(fx.ctx(), "CVE-2020-28500", { asOf: scanned, sinceWhen: false }).exposed.map((repo) => repo.path)).toEqual(["acme/widget"]);
  });

  it("says so when the clone can't be read for since when", async () => {
    threeRepos();
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const missing = cveExposure(fx.ctx(), "CVE-2021-23337", { history: (): ManifestHistory | null => null });
    expect(missing.exposed[0]!.sinceWhen[0]!.result).toMatchObject({ ok: false, problem: "no-clone" });
  });
});
