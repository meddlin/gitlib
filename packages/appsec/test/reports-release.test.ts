import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clientActor, releaseReport, resolveWatchedCopy, runRematchPass, runScanPass, setShipTime, syncIdentities, type ReleaseReport } from "../src/index.js";
import { GHSA_LODASH, GHSA_LODASH_REDOS } from "./dependencies-fixtures.js";
import { ReportFixture } from "./reports-fixture.js";

/** A lodash advisory made public on 10 December 2026, after the releases below shipped. */
const GHSA_LODASH_NEW = {
  schema_version: "1.6.0",
  id: "GHSA-new1-new2-new3",
  modified: "2026-12-10T00:00:00Z",
  published: "2026-12-10T00:00:00Z",
  aliases: ["CVE-2026-50001"],
  summary: "Prototype pollution in lodash.zipObjectDeep",
  severity: [],
  affected: [{ package: { ecosystem: "npm", name: "lodash" } }],
  database_specific: { severity: "LOW" },
};

let fx: ReportFixture;
beforeEach(() => {
  fx = new ReportFixture();
});
afterEach(() => fx.cleanup());

/** Each view's vulnerabilities as `package version id`. */
const vulns = (view: { packages: ReleaseReport["knownNow"]["packages"] }) =>
  view.packages.flatMap((pkg) => pkg.vulnerabilities.map((vulnerability) => `${pkg.name} ${pkg.version} ${vulnerability.displayId}`)).sort();

describe("the release report", () => {
  it("shows what gitlib knew at ship time, what was public then, what is known now and what was learned since, each read at its own time", async () => {
    const repo = fx.repo("acme/widget");
    const tagged = fx.commitLock(repo, { lodash: "4.17.20" }, "add lodash");
    fx.git(repo, "tag", "v1.0");
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH]);
    const [copy] = await fx.watch("acme/widget");
    fx.later();
    await runScanPass(fx.scanCtx(), { trigger: "cli" });

    // Shipped after the scan, at a time set by hand.
    const shippedAt = fx.later(60 * 60_000);
    setShipTime(fx.ctx(), "acme/widget", "v1.0", shippedAt, { actor: clientActor("cli") });
    fx.later();

    // Before anything new is learned, the views agree.
    const atFirst = releaseReport(fx.ctx(), copy!, "v1.0")!;
    expect(atFirst).toMatchObject({ tag: "v1.0", commit: tagged, movedTo: null, shippedAt, source: "manual", approximate: false });
    expect(vulns(atFirst.knewAtShipTime)).toEqual(["lodash 4.17.20 CVE-2021-23337"]);
    expect(vulns(atFirst.knownNow)).toEqual(["lodash 4.17.20 CVE-2021-23337"]);
    expect(atFirst.learnedSinceShipping).toEqual({ comparable: true, learned: [], noLongerReported: [] });

    // Days later the matcher reports two more lodash advisories: one public since 2022, one published after shipping.
    fx.later(5 * 24 * 60 * 60_000);
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH, GHSA_LODASH_REDOS, GHSA_LODASH_NEW]);
    await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });

    const report = releaseReport(fx.ctx(), copy!, "v1.0")!;
    expect(report.knewAtShipTime).toMatchObject({ state: "vulnerable", sbom: { scannedAt: expect.any(String) }, match: { complete: true } });
    expect(report.knewAtShipTime.match!.recordedAt <= shippedAt).toBe(true);
    expect(vulns(report.knewAtShipTime)).toEqual(["lodash 4.17.20 CVE-2021-23337"]);
    // Reconstructed from today's advisories by their published dates.
    expect(vulns(report.publicAtShipTime)).toEqual(["lodash 4.17.20 CVE-2020-28500", "lodash 4.17.20 CVE-2021-23337"]);
    expect(report.publicAtShipTime.undated).toBe(0);
    expect(vulns(report.knownNow)).toEqual(["lodash 4.17.20 CVE-2020-28500", "lodash 4.17.20 CVE-2021-23337", "lodash 4.17.20 CVE-2026-50001"]);
    expect(report.knownNow.match!.recordedAt > shippedAt).toBe(true);
    expect(report.learnedSinceShipping.comparable).toBe(true);
    expect(report.learnedSinceShipping.learned.map((item) => [item.vulnerability.displayId, item.publicAtShipTime])).toEqual([
      ["CVE-2020-28500", true],
      ["CVE-2026-50001", false],
    ]);
    expect(report.learnedSinceShipping.noLongerReported).toEqual([]);

    // The matcher stops reporting the first advisory: known at ship time, no longer reported now.
    fx.later();
    fx.advisories.set("lodash@4.17.20", [GHSA_LODASH_NEW]);
    await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });
    const after = releaseReport(fx.ctx(), copy!, "v1.0")!;
    expect(vulns(after.knewAtShipTime)).toEqual(["lodash 4.17.20 CVE-2021-23337"]);
    expect(vulns(after.knownNow)).toEqual(["lodash 4.17.20 CVE-2026-50001"]);
    expect(after.learnedSinceShipping.noLongerReported.map((item) => item.vulnerability.displayId)).toEqual(["CVE-2021-23337"]);
    expect(vulns(after.publicAtShipTime)).toEqual([]);
    expect(after.publicAtShipTime.state).toBe("clean");
  });

  it("says not scanned by ship time, and that the ship time is approximate, when gitlib first saw the tag before it scanned it", async () => {
    const repo = fx.repo("acme/widget");
    const [copy] = await fx.watch("acme/widget");
    // Tagged after the repo was watched, so its ship time is when a sync first saw it.
    fx.commitLock(repo, { lodash: "4.17.20" }, "add lodash");
    fx.git(repo, "tag", "v1.0");
    fx.later();
    fx.app.refresh();
    await syncIdentities(fx.ctx(), { trigger: "cli" });
    const scanAt = fx.later(2 * 60 * 60_000);
    await runScanPass(fx.scanCtx(), { trigger: "cli" });

    const report = releaseReport(fx.ctx(), copy!, "v1.0")!;
    expect(report).toMatchObject({ source: "tag_seen", approximate: true });
    expect(report.shippedAt < scanAt).toBe(true);
    expect(report.firstScannedAt! >= scanAt).toBe(true);
    expect(report.knewAtShipTime).toEqual({ state: "not-scanned", sbom: null, match: null, packages: [], baseImages: [] });
    expect(report.knownNow.state).toBe("vulnerable");
    // Everything known now was learned after shipping; nothing to compare it with.
    expect(report.learnedSinceShipping.comparable).toBe(false);
    expect(report.learnedSinceShipping.learned.map((item) => item.vulnerability.displayId)).toEqual(["CVE-2020-28500", "CVE-2021-23337"]);
    // Both were public long before: gitlib simply had not looked.
    expect(report.learnedSinceShipping.learned.every((item) => item.publicAtShipTime === true)).toBe(true);
    expect(vulns(report.publicAtShipTime)).toEqual(["lodash 4.17.20 CVE-2020-28500", "lodash 4.17.20 CVE-2021-23337"]);
  });

  it("dates a release that was tagged before the repo was watched by the tag, approximate, with nothing known by then", async () => {
    const repo = fx.repo("acme/widget");
    fx.gitDate = "2026-06-01T09:00:00Z";
    const shipped = fx.commitLock(repo, { lodash: "4.17.20" }, "add lodash");
    fx.gitDate = "2026-06-02T15:30:00Z";
    fx.git(repo, "tag", "-a", "v1.0", "-m", "release 1.0");
    fx.gitDate = null;
    const [copy] = await fx.watch("acme/widget");
    fx.later();
    await runScanPass(fx.scanCtx(), { trigger: "cli" });

    // The tag is moved after gitlib first saw it: the report stays on the commit gitlib first saw it name.
    fx.later();
    const moved = fx.commitLock(repo, { lodash: "4.17.21" }, "upgrade lodash");
    fx.git(repo, "tag", "-f", "-a", "v1.0", "-m", "release 1.0, retagged");
    fx.later();
    fx.app.refresh();
    await syncIdentities(fx.ctx(), { trigger: "cli" });

    const report = releaseReport(fx.ctx(), copy!, "v1.0")!;
    expect(report).toMatchObject({ source: "tag_date", approximate: true, shippedAt: "2026-06-02T15:30:00.000Z", commit: shipped, movedTo: moved });
    // gitlib was not watching in June: nothing was known by then, and everything known now was learned since.
    expect(report.knewAtShipTime.state).toBe("not-scanned");
    expect(report.learnedSinceShipping.comparable).toBe(false);
    expect(vulns(report.knownNow)).toEqual(["lodash 4.17.20 CVE-2020-28500", "lodash 4.17.20 CVE-2021-23337"]);
    // Both advisories were public long before June 2026.
    expect(vulns(report.publicAtShipTime)).toEqual(["lodash 4.17.20 CVE-2020-28500", "lodash 4.17.20 CVE-2021-23337"]);
  });

  it("reports on the commit the tag pointed at when it shipped, and says when the tag has moved since", async () => {
    const repo = fx.repo("acme/widget");
    const shipped = fx.commitLock(repo, { lodash: "4.17.20" }, "add lodash");
    fx.git(repo, "tag", "v1.0");
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    fx.later();

    const moved = fx.commitLock(repo, { lodash: "4.17.21" }, "upgrade lodash");
    fx.git(repo, "tag", "-f", "v1.0");
    fx.later();
    await syncIdentities(fx.ctx(), { trigger: "cli" });

    const report = releaseReport(fx.ctx(), resolveWatchedCopy(fx.ctx(), "acme/widget"), "v1.0")!;
    expect(report).toMatchObject({ copy, commit: shipped, movedTo: moved });
    // First seen (and so shipped) before the scan; known now, the shipped commit has lodash 4.17.20, the moved-to one 4.17.21.
    expect(report.knewAtShipTime.state).toBe("not-scanned");
    expect(vulns(report.knownNow)).toEqual(["lodash 4.17.20 CVE-2020-28500", "lodash 4.17.20 CVE-2021-23337"]);
    expect(releaseReport(fx.ctx(), copy!, "v9.9")).toBeNull();
  });
});
