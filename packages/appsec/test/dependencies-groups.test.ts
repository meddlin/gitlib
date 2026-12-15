import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPSEC_MIGRATIONS,
  advisoriesAsOf,
  displayIdOf,
  groupAdvisories,
  vulnerabilityGroupOf,
  vulnerabilityGroupsAsOf,
  writeAdvisoryVersions,
  type AppsecDatabase,
  type VulnerabilityGroup,
} from "../src/index.js";
import { AppsecFixture } from "./db-fixture.js";
import { GHSA_LODASH, GHSA_LODASH_REDOS, revised } from "./dependencies-fixtures.js";

let fx: AppsecFixture;
let db: AppsecDatabase;
beforeEach(() => {
  fx = new AppsecFixture();
  db = fx.open(APPSEC_MIGRATIONS);
});
afterEach(() => fx.cleanup());

function sync(time: string, records: unknown[]): void {
  fx.clock.set(time);
  db.record({ kind: "advisory_sync", actor: "job:test", source: "test" }, (facts) => writeAdvisoryVersions(facts, records));
}

const record = (id: string, values: { aliases?: string[]; related?: string[]; severity?: string; label?: string; withdrawn?: string; modified?: string } = {}) => ({
  id,
  modified: values.modified ?? "2024-01-01T00:00:00Z",
  ...(values.withdrawn ? { withdrawn: values.withdrawn } : {}),
  aliases: values.aliases ?? [],
  related: values.related ?? [],
  severity: values.severity ? [{ type: "CVSS_V3", score: values.severity }] : [],
  ...(values.label ? { database_specific: { severity: values.label } } : {}),
});

const CRITICAL = "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H";
const MEDIUM = "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L";

const summary = (groups: VulnerabilityGroup[]) => groups.map((group) => `${group.displayId}: ${group.ids.join(" ")}`);

describe("vulnerability groups", () => {
  it("joins advisories through aliases, transitively, and never through related", () => {
    sync("2026-12-10T09:00:00.000Z", [
      record("GHSA-aaaa-aaaa-aaaa", { aliases: ["CVE-2024-0001"], related: ["GHSA-bbbb-bbbb-bbbb"] }),
      record("PYSEC-2024-1", { aliases: ["GHSA-aaaa-aaaa-aaaa"] }),
      record("GHSA-bbbb-bbbb-bbbb", { related: ["CVE-2024-0001"] }),
    ]);
    expect(summary(vulnerabilityGroupsAsOf(db))).toEqual([
      "CVE-2024-0001: CVE-2024-0001 GHSA-aaaa-aaaa-aaaa PYSEC-2024-1",
      "GHSA-bbbb-bbbb-bbbb: GHSA-bbbb-bbbb-bbbb",
    ]);
    expect(vulnerabilityGroupOf(db, "PYSEC-2024-1")?.advisories.map((advisory) => advisory.id)).toEqual(["GHSA-aaaa-aaaa-aaaa", "PYSEC-2024-1"]);
    expect(vulnerabilityGroupOf(db, "CVE-2024-0001")?.displayId).toBe("CVE-2024-0001");
    expect(vulnerabilityGroupOf(db, "CVE-1999-0001")).toBeNull();
  });

  it("works groups out as of a time, so an alias added later joins them only from then", () => {
    sync("2026-12-10T09:00:00.000Z", [record("GHSA-cccc-cccc-cccc"), record("CVE-2024-0002")]);
    sync("2026-12-12T09:00:00.000Z", [record("GHSA-cccc-cccc-cccc", { aliases: ["CVE-2024-0002"], modified: "2024-02-01T00:00:00Z" })]);
    expect(summary(vulnerabilityGroupsAsOf(db, { asOf: "2026-12-11T00:00:00.000Z" }))).toEqual([
      "CVE-2024-0002: CVE-2024-0002",
      "GHSA-cccc-cccc-cccc: GHSA-cccc-cccc-cccc",
    ]);
    expect(summary(vulnerabilityGroupsAsOf(db))).toEqual(["CVE-2024-0002: CVE-2024-0002 GHSA-cccc-cccc-cccc"]);
    expect(vulnerabilityGroupsAsOf(db, { asOf: "2026-12-09T00:00:00.000Z" })).toEqual([]);
  });

  it("shows the CVE (the oldest, if several), else the GHSA, else the advisory's own id", () => {
    expect(displayIdOf(["GHSA-x", "CVE-2024-10000", "CVE-2024-9999", "CVE-2023-50000"], ["GHSA-x"])).toBe("CVE-2023-50000");
    expect(displayIdOf(["PYSEC-2024-1", "GHSA-zzzz", "GHSA-aaaa"], ["PYSEC-2024-1"])).toBe("GHSA-aaaa");
    expect(displayIdOf(["RUSTSEC-2024-2", "OSV-2024-1"], ["RUSTSEC-2024-2", "OSV-2024-1"])).toBe("OSV-2024-1");
  });

  it("takes the highest severity of the group's advisories, leaving out withdrawn ones unless all are", () => {
    sync("2026-12-10T09:00:00.000Z", [
      record("GHSA-dddd-dddd-dddd", { aliases: ["CVE-2024-0003"], severity: MEDIUM }),
      record("CVE-2024-0003", { severity: CRITICAL, withdrawn: "2024-03-01T00:00:00Z" }),
      record("PYSEC-2024-3", { aliases: ["CVE-2024-0003"], label: "HIGH" }),
      record("GO-2024-4", { severity: MEDIUM, withdrawn: "2024-03-01T00:00:00Z" }),
    ]);
    const groups = vulnerabilityGroupsAsOf(db);
    const cve = groups.find((group) => group.displayId === "CVE-2024-0003");
    expect(cve?.severity).toMatchObject({ level: "high", source: "label" });
    expect(cve?.withdrawn).toBe(false);
    const go = groups.find((group) => group.displayId === "GO-2024-4");
    expect(go).toMatchObject({ withdrawn: true, severity: { level: "medium", score: 5.3 } });
  });

  it("groups real GitHub advisories by their CVE aliases", () => {
    sync("2026-12-10T09:00:00.000Z", [GHSA_LODASH, GHSA_LODASH_REDOS, record("CVE-2021-23337", { aliases: ["GHSA-35jh-r3h4-6jhm"], severity: CRITICAL })]);
    const groups = vulnerabilityGroupsAsOf(db);
    expect(summary(groups)).toEqual([
      "CVE-2020-28500: CVE-2020-28500 GHSA-29mw-wpgm-hmr9",
      "CVE-2021-23337: CVE-2021-23337 GHSA-35jh-r3h4-6jhm",
    ]);
    expect(groups[1]?.severity).toMatchObject({ level: "critical", score: 9.8 });
  });
});

describe("alias corrections", () => {
  beforeEach(() => {
    sync("2026-12-10T09:00:00.000Z", [
      record("GHSA-eeee-eeee-eeee", { aliases: ["CVE-2024-0005"] }),
      record("PYSEC-2024-5", { aliases: ["CVE-2024-0005"] }),
      record("GO-2024-6"),
    ]);
  });

  it("joins what the feed keeps apart when a correction says they are the same", () => {
    const groups = vulnerabilityGroupsAsOf(db, { corrections: [{ kind: "same", ids: ["GO-2024-6", "GHSA-eeee-eeee-eeee"] }] });
    expect(summary(groups)).toEqual(["CVE-2024-0005: CVE-2024-0005 GHSA-eeee-eeee-eeee GO-2024-6 PYSEC-2024-5"]);
  });

  it("keeps apart what the feed joins when a correction says they are different", () => {
    const groups = vulnerabilityGroupsAsOf(db, { corrections: [{ kind: "different", ids: ["PYSEC-2024-5", "GHSA-eeee-eeee-eeee"] }] });
    expect(summary(groups)).toEqual([
      "CVE-2024-0005: CVE-2024-0005 GHSA-eeee-eeee-eeee",
      "GO-2024-6: GO-2024-6",
      "PYSEC-2024-5: PYSEC-2024-5",
    ]);
  });

  it("lets a 'different' correction win over a chain of 'same' ones, and is deterministic", () => {
    const corrections = [
      { kind: "different", ids: ["GO-2024-6", "PYSEC-2024-5"] },
      { kind: "same", ids: ["GO-2024-6", "CVE-2024-0005"] },
    ] as const;
    const groups = groupAdvisories(advisoriesAsOf(db), corrections);
    expect(summary(groups)).toEqual(["CVE-2024-0005: CVE-2024-0005 GHSA-eeee-eeee-eeee GO-2024-6", "PYSEC-2024-5: PYSEC-2024-5"]);
    expect(summary(groupAdvisories([...advisoriesAsOf(db)].reverse(), corrections))).toEqual(summary(groups));
  });

  it("ignores corrections that name only advisories gitlib does not hold", () => {
    const groups = vulnerabilityGroupsAsOf(db, { corrections: [{ kind: "same", ids: ["CVE-1999-1", "CVE-1999-2"] }] });
    expect(groups.flatMap((group) => group.ids)).not.toContain("CVE-1999-1");
  });
});

describe("revised advisories", () => {
  it("regroup when a new version drops an alias", () => {
    sync("2026-12-10T09:00:00.000Z", [record("GHSA-ffff-ffff-ffff", { aliases: ["CVE-2024-0007"] }), record("CVE-2024-0007")]);
    sync("2026-12-11T09:00:00.000Z", [revised(record("GHSA-ffff-ffff-ffff"), { modified: "2024-05-01T00:00:00Z" })]);
    expect(summary(vulnerabilityGroupsAsOf(db, { asOf: "2026-12-10T12:00:00.000Z" }))).toEqual(["CVE-2024-0007: CVE-2024-0007 GHSA-ffff-ffff-ffff"]);
    expect(summary(vulnerabilityGroupsAsOf(db))).toEqual(["CVE-2024-0007: CVE-2024-0007", "GHSA-ffff-ffff-ffff: GHSA-ffff-ffff-ffff"]);
  });
});
