import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupFileName, createApplication, createBackup, restoreBackup, verifyBackup } from "@gitlib/core";
import { APPSEC_LATEST_SCHEMA_VERSION } from "../src/index.js";
import { AppsecFixture, DatabaseSync, suppress, SUPPRESSIONS, WITH_EXAMPLE } from "./db-fixture.js";

let fx: AppsecFixture;
beforeEach(() => {
  fx = new AppsecFixture();
  // The files every gitlib home has, which a backup requires.
  fs.mkdirSync(fx.appHome, { recursive: true });
  fs.writeFileSync(path.join(fx.appHome, "config.toml"), "roots = []\n\n[search]\nenabled = false\n");
  createApplication({ GITLIB_HOME: fx.appHome }).refresh();
});
afterEach(() => fx.cleanup());

describe("backups of appsec.db", () => {
  it("include it while appsec is off, and a restore brings its facts and history back", () => {
    const db = fx.open();
    fx.clock.set("2026-12-01T09:00:00.000Z");
    suppress(db, "issue-1", { status: "not_affected" });
    fx.clock.set("2026-12-05T09:00:00.000Z");
    suppress(db, "issue-1", { status: "affected" });
    const job = db.start({ kind: "scan", actor: "job:scan-tips", source: "syft" });
    const before = { now: db.readAsOf(SUPPRESSIONS), then: db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-02" }), runs: db.listRuns() };

    // Backups are core's and work with the switch off: turning appsec off keeps its data, so they keep it too.
    fx.setEnabled(false);
    const backup = createBackup(fx.appHome, path.join(fx.base, "out", backupFileName()));
    expect(backup.manifest.files.map((file) => file.name).sort()).toEqual(["appsec.db", "config.toml", "gitlib.db", "planning.db"]);
    expect(backup.manifest.appsecSchemaVersion).toBe(APPSEC_LATEST_SCHEMA_VERSION + 1); // with the example table
    expect(backup.manifest.summary).toMatchObject({ recordings: 3 });
    expect(verifyBackup(backup.path).files.map((file) => file.name)).toContain("appsec.db");

    const elsewhere = path.join(fx.base, "restored-home");
    expect(restoreBackup(backup.path, elsewhere).restored).toContain("appsec.db");
    const restored = fx.open(WITH_EXAMPLE, fx.configFor(elsewhere));
    expect(restored.readAsOf(SUPPRESSIONS)).toEqual(before.now);
    expect(restored.readAsOf(SUPPRESSIONS, { asOf: "2026-12-02" })).toEqual(before.then);
    expect(restored.listRuns()).toEqual(before.runs);
    expect(restored.listRuns().find((run) => run.id === job.id)?.outcome).toBeNull(); // still unfinished

    // Still append-only after the round trip.
    const raw = new DatabaseSync(path.join(elsewhere, "appsec.db"));
    try {
      expect(() => raw.exec("DELETE FROM example_suppressions")).toThrow(/append-only/);
    } finally {
      raw.close();
    }
  });
});
