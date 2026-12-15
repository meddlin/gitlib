import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApplication } from "@gitlib/core";
import {
  APPSEC_LATEST_SCHEMA_VERSION,
  APPSEC_MIGRATIONS,
  AppsecDisabledError,
  AppsecSchemaError,
  appendOnlySql,
  openAppsecDatabase,
  type AppsecMigration,
} from "../src/index.js";
import { AppsecFixture, suppress, SUPPRESSIONS, WITH_EXAMPLE } from "./db-fixture.js";

let fx: AppsecFixture;
beforeEach(() => {
  fx = new AppsecFixture();
});
afterEach(() => fx.cleanup());

const tableNames = () =>
  fx.raw((db) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name));

describe("appsec.db and the appsec switch", () => {
  it("neither opens nor creates appsec.db, or even the app home, while appsec is off", () => {
    fx.setEnabled(false);
    expect(() => fx.open()).toThrow(AppsecDisabledError);
    expect(() => fx.open()).toThrow(/Application security is off/);
    expect(fs.existsSync(fx.appHome)).toBe(false);
  });

  it("creates appsec.db on first use with appsec on, at the newest schema", () => {
    expect(fs.existsSync(fx.dbPath)).toBe(false);
    const db = openAppsecDatabase(fx.config);
    expect(fs.existsSync(fx.dbPath)).toBe(true);
    expect(db.schemaVersion()).toBe(APPSEC_LATEST_SCHEMA_VERSION);
    expect(tableNames()).toEqual(expect.arrayContaining(["purge_in_progress", "recordings"]));

    const { recording } = db.record({ kind: "user", actor: "user:owner", source: "test" });
    expect(openAppsecDatabase(fx.config).getRecording(recording.id)).toEqual(recording);
  });

  it("keeps the file when appsec is turned off, and stops touching it until it is on again", () => {
    const db = fx.open();
    suppress(db, "issue-1");
    const before = { bytes: fs.readFileSync(fx.dbPath), mtime: fs.statSync(fx.dbPath).mtimeMs };

    fx.setEnabled(false);
    expect(() => suppress(db, "issue-2")).toThrow(AppsecDisabledError);
    expect(() => db.readAsOf(SUPPRESSIONS)).toThrow(AppsecDisabledError);
    expect(() => db.listRuns()).toThrow(AppsecDisabledError);
    expect(() => fx.open()).toThrow(AppsecDisabledError);
    expect(fs.readFileSync(fx.dbPath).equals(before.bytes)).toBe(true);
    expect(fs.statSync(fx.dbPath).mtimeMs).toBe(before.mtime);

    fx.setEnabled(true);
    expect(fx.open().readAsOf(SUPPRESSIONS).map((row) => row["finding_key"])).toEqual(["issue-1"]);
  });

  it("is never created by core, which only names it", () => {
    fs.mkdirSync(fx.appHome, { recursive: true });
    fs.writeFileSync(path.join(fx.appHome, "config.toml"), "roots = []\n\n[search]\nenabled = false\n");
    const app = createApplication({ GITLIB_HOME: fx.appHome, GITLIB_APPSEC_ENABLED: "true" });
    app.refresh();
    expect(app.config.appsecDbPath).toBe(fx.dbPath);
    expect(fs.existsSync(fx.dbPath)).toBe(false);

    // The app's own config works as the switch, and turning it off at runtime is seen at once.
    const db = openAppsecDatabase(app.config);
    expect(fs.existsSync(fx.dbPath)).toBe(true);
    app.config.appsec = { ...app.config.appsec, enabled: false };
    expect(() => db.listRuns()).toThrow(AppsecDisabledError);
  });
});

describe("appsec migrations", () => {
  it("refuses an appsec.db newer than this gitlib", () => {
    fx.open();
    fx.raw((db) => db.exec("PRAGMA user_version = 99"));
    expect(() => fx.open()).toThrow(AppsecSchemaError);
    expect(() => fx.open()).toThrow(/schema version 99, newer than this gitlib understands/);
  });

  it("applies only migrations that are new, and leaves earlier data alone", () => {
    const db = fx.open(APPSEC_MIGRATIONS);
    const { recording } = db.record({ kind: "user", actor: "user:owner", source: "test" });
    expect(tableNames()).not.toContain("example_suppressions");

    const upgraded = fx.open(WITH_EXAMPLE);
    expect(upgraded.schemaVersion()).toBe(WITH_EXAMPLE.length);
    expect(tableNames()).toContain("example_suppressions");
    expect(upgraded.getRecording(recording.id)).toEqual(recording);
  });

  it("rolls back a migration that fails, leaving the schema where it was", () => {
    const broken: AppsecMigration = {
      version: APPSEC_MIGRATIONS.length + 1,
      name: "broken",
      sql: "CREATE TABLE derived_half_done (id INTEGER PRIMARY KEY); SELECT * FROM no_such_table;",
    };
    expect(() => fx.open([...APPSEC_MIGRATIONS, broken])).toThrow(new RegExp(`Appsec migration ${broken.version} \\(broken\\) failed`));
    expect(fx.open(APPSEC_MIGRATIONS).schemaVersion()).toBe(APPSEC_MIGRATIONS.length);
    expect(tableNames()).not.toContain("derived_half_done");
  });

  it("refuses a migration that adds a fact table without its append-only triggers", () => {
    const next = APPSEC_MIGRATIONS.length + 1;
    const forgot: AppsecMigration = {
      version: next,
      name: "forgot the triggers",
      sql: "CREATE TABLE findings (id INTEGER PRIMARY KEY, recording_id INTEGER NOT NULL REFERENCES recordings (id)) STRICT;",
    };
    expect(() => fx.open([...APPSEC_MIGRATIONS, forgot])).toThrow(/findings is not append-only/);
    expect(tableNames()).not.toContain("findings");

    const noRecording: AppsecMigration = {
      version: next,
      name: "no recording",
      sql: `CREATE TABLE findings (id INTEGER PRIMARY KEY, recorded_at TEXT) STRICT; ${appendOnlySql("findings")}`,
    };
    expect(() => fx.open([...APPSEC_MIGRATIONS, noRecording])).toThrow(/findings has no recording_id column/);
    expect(() => fx.open([...APPSEC_MIGRATIONS, noRecording])).toThrow(/findings has a recorded_at column/);

    // Derived data can be rebuilt from the facts, so it needs no triggers.
    const derived: AppsecMigration = { version: next, name: "derived", sql: "CREATE TABLE derived_open_issues (issue TEXT) STRICT;" };
    expect(fx.open([...APPSEC_MIGRATIONS, derived]).schemaVersion()).toBe(next);
  });

  it("requires migrations numbered 1, 2, 3 in order", () => {
    const skipped = [...APPSEC_MIGRATIONS, { ...WITH_EXAMPLE[WITH_EXAMPLE.length - 1]!, version: APPSEC_MIGRATIONS.length + 2 }];
    expect(() => fx.open(skipped)).toThrow(/numbered 1, 2, 3/);
  });
});
