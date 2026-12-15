import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ADVISORY_VERSIONS,
  advisoriesAsOf,
  advisoryHistory,
  APPSEC_MIGRATIONS,
  getAdvisory,
  readOsvRecord,
  writeAdvisoryVersions,
  type AdvisoryWriteSummary,
  type AppsecDatabase,
} from "../src/index.js";
import { AppsecFixture } from "./db-fixture.js";
import { GHSA_BABEL, GHSA_LODASH, GHSA_LODASH_REDOS, revised } from "./dependencies-fixtures.js";

let fx: AppsecFixture;
let db: AppsecDatabase;
beforeEach(() => {
  fx = new AppsecFixture();
  db = fx.open(APPSEC_MIGRATIONS);
});
afterEach(() => fx.cleanup());

/** Writes records as a sync would, in a recording at `time`. */
function sync(time: string, records: unknown[]): AdvisoryWriteSummary {
  fx.clock.set(time);
  return db.record({ kind: "advisory_sync", actor: "job:test", source: "test" }, (facts) => writeAdvisoryVersions(facts, records)).result;
}

describe("readOsvRecord", () => {
  it("reads the id, aliases, times, severity and label, and hashes the record whatever its key order", () => {
    const advisory = readOsvRecord(GHSA_LODASH);
    expect(advisory).toMatchObject({
      id: "GHSA-35jh-r3h4-6jhm",
      modified: "2024-03-01T12:00:00.000Z",
      published: "2021-02-15T21:05:44.000Z",
      withdrawn: null,
      aliases: ["CVE-2021-23337"],
      related: [],
      summary: "Command Injection in lodash",
      severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" }],
      severityLabel: "HIGH",
    });
    const reordered = Object.fromEntries(Object.entries(GHSA_LODASH).reverse());
    expect(readOsvRecord(reordered)?.recordSha256).toBe(advisory?.recordSha256);
  });

  it("refuses records without an id or a readable modified time", () => {
    expect(readOsvRecord({ modified: "2024-01-01T00:00:00Z" })).toBeNull();
    expect(readOsvRecord({ id: "X-1" })).toBeNull();
    expect(readOsvRecord({ id: "X-1", modified: "yesterday" })).toBeNull();
    expect(readOsvRecord({ id: "X-1", modified: "2024-01-01T00:00:00Z", withdrawn: "soon" })).toBeNull();
    expect(readOsvRecord("GHSA-1")).toBeNull();
  });

  it("drops the advisory's own id from its aliases and keeps related apart", () => {
    const advisory = readOsvRecord({ id: "PYSEC-1", modified: "2024-01-01T00:00:00Z", aliases: ["PYSEC-1", "CVE-1", "CVE-1"], related: ["GHSA-r"] });
    expect(advisory).toMatchObject({ aliases: ["CVE-1"], related: ["GHSA-r"] });
  });
});

describe("advisory versions", () => {
  it("stores each version once: identical records add no row, a newer one does", () => {
    expect(sync("2026-12-10T09:00:00.000Z", [GHSA_LODASH, GHSA_LODASH, GHSA_BABEL])).toEqual({
      stored: ["GHSA-35jh-r3h4-6jhm", "GHSA-67hx-6x53-jw92"],
      unchanged: [],
      stale: [],
      unreadable: 0,
    });
    expect(sync("2026-12-11T09:00:00.000Z", [GHSA_LODASH])).toMatchObject({ stored: [], unchanged: ["GHSA-35jh-r3h4-6jhm"] });
    const newer = revised(GHSA_LODASH, { modified: "2024-06-01T00:00:00Z", aliases: ["CVE-2021-23337", "SNYK-JS-LODASH-1040724"] });
    expect(sync("2026-12-12T09:00:00.000Z", [newer])).toMatchObject({ stored: ["GHSA-35jh-r3h4-6jhm"] });
    expect(advisoryHistory(db, "GHSA-35jh-r3h4-6jhm").map((version) => [version.modified, version.recordedAt])).toEqual([
      ["2024-03-01T12:00:00.000Z", "2026-12-10T09:00:00.000Z"],
      ["2024-06-01T00:00:00.000Z", "2026-12-12T09:00:00.000Z"],
    ]);
  });

  it("does not store a version older than the newest held, which an older database snapshot carries", () => {
    const newer = revised(GHSA_LODASH, { modified: "2024-06-01T00:00:00Z", summary: "Command Injection in lodash (revised)" });
    sync("2026-12-10T09:00:00.000Z", [newer]);
    expect(sync("2026-12-11T09:00:00.000Z", [GHSA_LODASH])).toMatchObject({ stored: [], stale: ["GHSA-35jh-r3h4-6jhm"] });
    expect(getAdvisory(db, "GHSA-35jh-r3h4-6jhm")?.summary).toBe("Command Injection in lodash (revised)");
  });

  it("writes two versions carried by one run oldest first, so the newer is the one gitlib knows", () => {
    const newer = revised(GHSA_LODASH, { modified: "2024-06-01T00:00:00Z" });
    sync("2026-12-10T09:00:00.000Z", [newer, GHSA_LODASH]);
    expect(getAdvisory(db, "GHSA-35jh-r3h4-6jhm")?.modified).toBe("2024-06-01T00:00:00.000Z");
  });

  it("counts records it cannot read", () => {
    expect(sync("2026-12-10T09:00:00.000Z", [{ summary: "no id" }, 42, GHSA_BABEL])).toMatchObject({ stored: ["GHSA-67hx-6x53-jw92"], unreadable: 2 });
  });

  it("reads advisories as of a time: the newest version gitlib had seen by then", () => {
    sync("2026-12-10T09:00:00.000Z", [GHSA_LODASH]);
    sync("2026-12-11T09:00:00.000Z", [GHSA_LODASH_REDOS]);
    const withdrawn = revised(GHSA_LODASH, { modified: "2024-07-01T00:00:00Z", withdrawn: "2024-07-01T00:00:00Z" });
    sync("2026-12-12T09:00:00.000Z", [withdrawn]);

    const at = (asOf: string) => advisoriesAsOf(db, { asOf }).map((advisory) => `${advisory.id} ${advisory.withdrawn ?? "live"}`);
    expect(at("2026-12-09T00:00:00.000Z")).toEqual([]);
    expect(at("2026-12-10T12:00:00.000Z")).toEqual(["GHSA-35jh-r3h4-6jhm live"]);
    expect(at("2026-12-11T12:00:00.000Z")).toEqual(["GHSA-29mw-wpgm-hmr9 live", "GHSA-35jh-r3h4-6jhm live"]);
    expect(at("2026-12-12T12:00:00.000Z")).toEqual(["GHSA-29mw-wpgm-hmr9 live", "GHSA-35jh-r3h4-6jhm 2024-07-01T00:00:00.000Z"]);
    expect(advisoriesAsOf(db, { ids: ["GHSA-29mw-wpgm-hmr9"] }).map((advisory) => advisory.id)).toEqual(["GHSA-29mw-wpgm-hmr9"]);
    expect(getAdvisory(db, "GHSA-29mw-wpgm-hmr9", { asOf: "2026-12-10T12:00:00.000Z" })).toBeNull();
  });

  it("works severity out when read", () => {
    sync("2026-12-10T09:00:00.000Z", [GHSA_LODASH, GHSA_LODASH_REDOS, GHSA_BABEL]);
    const ratings = Object.fromEntries(advisoriesAsOf(db).map((advisory) => [advisory.id, [advisory.rating.level, advisory.rating.score]]));
    expect(ratings).toEqual({
      "GHSA-35jh-r3h4-6jhm": ["high", 7.2],
      "GHSA-29mw-wpgm-hmr9": ["medium", 5.3],
      "GHSA-67hx-6x53-jw92": ["critical", null],
    });
  });

  it("is append-only", () => {
    sync("2026-12-10T09:00:00.000Z", [GHSA_LODASH]);
    expect(() => fx.raw((raw) => raw.exec(`UPDATE ${ADVISORY_VERSIONS.table} SET summary = 'x'`))).toThrow(/append-only/);
  });
});
