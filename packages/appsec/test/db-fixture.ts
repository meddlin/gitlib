import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APPSEC_MIGRATIONS,
  appendOnlySql,
  currentViewSql,
  ISO_TIME_GLOB,
  openAppsecDatabase,
  type AppsecDatabase,
  type AppsecDatabaseConfig,
  type AppsecMigration,
  type FactTable,
} from "../src/index.js";

export const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

/**
 * A test-only fact table, from the suppressions sketch in docs/appsec-time-model.md: keyed by issue, with a
 * retraction flag and a valid-time interval. The real suppressions table comes with triage (E6).
 */
export const SUPPRESSIONS: FactTable = {
  table: "example_suppressions",
  key: ["finding_key"],
  retracted: "retracted",
  valid: { from: "valid_from", to: "valid_to" },
};

export const EXAMPLE_MIGRATION: AppsecMigration = {
  version: APPSEC_MIGRATIONS.length + 1,
  name: "example suppressions (tests only)",
  sql: `
    CREATE TABLE example_suppressions (
      id INTEGER PRIMARY KEY,
      recording_id INTEGER NOT NULL REFERENCES recordings (id),
      finding_key TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      valid_from TEXT NOT NULL CHECK (valid_from GLOB '${ISO_TIME_GLOB}'),
      valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '${ISO_TIME_GLOB}'),
      retracted INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1))
    ) STRICT;
    ${appendOnlySql("example_suppressions")}
    ${currentViewSql(SUPPRESSIONS)}
  `,
};

export const WITH_EXAMPLE = [...APPSEC_MIGRATIONS, EXAMPLE_MIGRATION];

/** A clock the test moves by hand, including backwards. */
export class FakeClock {
  private current: Date;
  constructor(start = "2026-12-01T09:00:00.000Z") {
    this.current = new Date(start);
  }
  set(time: string): void {
    this.current = new Date(time);
  }
  readonly now = (): Date => new Date(this.current);
}

export class AppsecFixture {
  readonly base: string;
  readonly appHome: string;
  readonly config: AppsecDatabaseConfig;
  readonly clock = new FakeClock();

  constructor() {
    this.base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-test-")));
    this.appHome = path.join(this.base, "gitlib-home");
    this.config = this.configFor(this.appHome);
  }

  configFor(appHome: string, enabled = true): AppsecDatabaseConfig {
    return {
      appsec: { enabled, source: enabled ? "settings" : "default", enabledFromEnv: false },
      appsecDbPath: path.join(appHome, "appsec.db"),
    };
  }

  /** Flips the switch the way `GitLibApp.setAppsecEnabled` does: a new `appsec` object on the same config. */
  setEnabled(enabled: boolean): void {
    this.config.appsec = { enabled, source: "settings", enabledFromEnv: false };
  }

  get dbPath(): string {
    return this.config.appsecDbPath;
  }

  open(migrations: readonly AppsecMigration[] = WITH_EXAMPLE, config = this.config): AppsecDatabase {
    return openAppsecDatabase(config, { migrations, clock: this.clock.now });
  }

  /** A plain read-write connection that bypasses AppsecDatabase, as a buggy writer would. */
  raw<T>(operation: (db: InstanceType<typeof DatabaseSync>) => T): T {
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      return operation(db);
    } finally {
      db.close();
    }
  }

  cleanup(): void {
    fs.rmSync(this.base, { recursive: true, force: true });
  }
}

/** Records a suppression the way triage will: one recording, one fact row, valid from the recording's time. */
export function suppress(
  db: AppsecDatabase,
  findingKey: string,
  values: { status?: string; reason?: string; validFrom?: string; validTo?: string | null; retracted?: boolean } = {},
): number {
  return db.record({ kind: "user", actor: "user:owner", source: "test" }, (facts) =>
    facts.insert("example_suppressions", {
      finding_key: findingKey,
      status: values.status ?? "not_affected",
      reason: values.reason ?? null,
      valid_from: values.validFrom ?? facts.recording.recordedAt,
      valid_to: values.validTo ?? null,
      retracted: values.retracted ? 1 : 0,
    }),
  ).result;
}
