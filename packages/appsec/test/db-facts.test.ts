import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asOfSql, AppsecFactError, AppsecTimeError, type AppsecDatabase } from "../src/index.js";
import { AppsecFixture, suppress, SUPPRESSIONS } from "./db-fixture.js";

let fx: AppsecFixture;
let db: AppsecDatabase;
beforeEach(() => {
  fx = new AppsecFixture();
  db = fx.open();
});
afterEach(() => fx.cleanup());

const keys = (rows: Record<string, unknown>[]) => rows.map((row) => `${row["finding_key"]}=${row["status"]}`);

describe("fact tables are append-only", () => {
  beforeEach(() => {
    suppress(db, "issue-1");
  });

  it("refuse UPDATE and DELETE from any writer", () => {
    expect(() => fx.raw((raw) => raw.exec("UPDATE example_suppressions SET status = 'fixed'"))).toThrow(
      /example_suppressions is append-only: record a new row/,
    );
    expect(() => fx.raw((raw) => raw.exec("DELETE FROM example_suppressions"))).toThrow(/removed only by a recorded purge/);
    expect(() => fx.raw((raw) => raw.exec("UPDATE recordings SET actor = 'user:someone-else'"))).toThrow(/recordings is append-only/);
    expect(() => fx.raw((raw) => raw.exec("DELETE FROM recordings"))).toThrow(/recordings is append-only/);
    expect(keys(db.readAsOf(SUPPRESSIONS))).toEqual(["issue-1=not_affected"]);
  });

  it("refuse INSERT OR REPLACE and upserts that would rewrite a row", () => {
    expect(() =>
      db.record({ kind: "user", actor: "user:owner", source: "test" }, (facts) =>
        facts.db
          .prepare("INSERT OR REPLACE INTO example_suppressions (id, recording_id, finding_key, status, valid_from) VALUES (1, ?, 'issue-1', 'fixed', ?)")
          .run(facts.recording.id, facts.recording.recordedAt),
      ),
    ).toThrow(/removed only by a recorded purge/);
    expect(() =>
      db.record({ kind: "user", actor: "user:owner", source: "test" }, (facts) =>
        facts.db
          .prepare(
            "INSERT INTO example_suppressions (id, recording_id, finding_key, status, valid_from) VALUES (1, ?, 'issue-1', 'fixed', ?) ON CONFLICT (id) DO UPDATE SET status = 'fixed'",
          )
          .run(facts.recording.id, facts.recording.recordedAt),
      ),
    ).toThrow(/record a new row/);
    expect(keys(db.readAsOf(SUPPRESSIONS))).toEqual(["issue-1=not_affected"]);
  });
});

describe("reading as of a time", () => {
  /** A short history: suppress issue-1, suppress issue-2, change issue-1, retract issue-2. */
  function history(): void {
    fx.clock.set("2026-12-01T09:00:00.000Z");
    suppress(db, "issue-1", { status: "not_affected" });
    fx.clock.set("2026-12-03T09:00:00.000Z");
    suppress(db, "issue-2", { status: "under_investigation" });
    fx.clock.set("2026-12-05T09:00:00.000Z");
    suppress(db, "issue-1", { status: "affected" });
    fx.clock.set("2026-12-07T09:00:00.000Z");
    suppress(db, "issue-2", { status: "under_investigation", retracted: true });
  }

  it("gives the newest row per key at or before the time, leaving out retractions", () => {
    history();
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-11-30" }))).toEqual([]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-02" }))).toEqual(["issue-1=not_affected"]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-04" }))).toEqual(["issue-1=not_affected", "issue-2=under_investigation"]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: new Date("2026-12-06") }))).toEqual(["issue-1=affected", "issue-2=under_investigation"]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-08" }))).toEqual(["issue-1=affected"]);
    expect(keys(db.readAsOf(SUPPRESSIONS))).toEqual(["issue-1=affected"]);
    // At exactly a recording's time, that recording counts.
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-05T09:00:00.000Z" }))).toEqual(["issue-1=affected", "issue-2=under_investigation"]);
  });

  it("filters by valid time, and backdating never changes what gitlib knew before", () => {
    // Entered on Dec 5, valid from Dec 1 until Dec 10 (the time model's example).
    fx.clock.set("2026-12-05T09:00:00.000Z");
    suppress(db, "issue-1", { validFrom: "2026-12-01T00:00:00.000Z", validTo: "2026-12-10T00:00:00.000Z" });

    expect(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-03", validAt: "2026-12-03" })).toEqual([]);
    const known = db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-06", validAt: "2026-12-03" });
    expect(keys(known)).toEqual(["issue-1=not_affected"]);
    // Reports flag backdating by comparing the two times; nothing is stored for it.
    expect(String(known[0]!["valid_from"]) < String(known[0]!["recorded_at"])).toBe(true);

    expect(db.readAsOf(SUPPRESSIONS, { validAt: "2026-11-30" })).toEqual([]);
    expect(db.readAsOf(SUPPRESSIONS, { validAt: "2026-12-10T00:00:00.000Z" })).toEqual([]); // valid_to is exclusive
    expect(keys(db.readAsOf(SUPPRESSIONS, { validAt: "2026-12-09T23:59:59.999Z" }))).toEqual(["issue-1=not_affected"]);
  });

  it("applies extra conditions to the newest row per key, not to older ones", () => {
    history();
    expect(keys(db.readAsOf(SUPPRESSIONS, { where: "status = ?", params: ["not_affected"] }))).toEqual([]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-02", where: "status = ?", params: ["not_affected"] }))).toEqual([
      "issue-1=not_affected",
    ]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-04", where: "finding_key = ?", params: ["issue-2"] }))).toEqual([
      "issue-2=under_investigation",
    ]);
  });

  it("narrows to some keys before ranking, with the same answer as a where condition on them", () => {
    history();
    const narrowed = (asOf: string, key: string) => keys(db.readAsOf(SUPPRESSIONS, { asOf, keys: { finding_key: key } }));
    for (const asOf of ["2026-12-02", "2026-12-04", "2026-12-06", "2026-12-08"]) {
      for (const key of ["issue-1", "issue-2"]) {
        expect(narrowed(asOf, key)).toEqual(keys(db.readAsOf(SUPPRESSIONS, { asOf, where: "finding_key = ?", params: [key] })));
      }
    }
    expect(narrowed("2026-12-06", "issue-2")).toEqual(["issue-2=under_investigation"]);
    expect(keys(db.readAsOf(SUPPRESSIONS, { keys: { finding_key: "issue-1" }, where: "status = ?", params: ["affected"] }))).toEqual(["issue-1=affected"]);
    expect(() => asOfSql(SUPPRESSIONS, { keys: { status: "affected" } })).toThrow(/not a key column/);
  });

  it("has a *_current view: as of now and in force now", () => {
    history();
    suppress(db, "issue-3", { validFrom: "2999-01-01T00:00:00.000Z" }); // not in force yet
    suppress(db, "issue-4", { validFrom: "2020-01-01T00:00:00.000Z", validTo: "2021-01-01T00:00:00.000Z" }); // expired
    const current = db.read((conn) => conn.prepare("SELECT * FROM example_suppressions_current").all() as Record<string, unknown>[]);
    expect(keys(current)).toEqual(["issue-1=affected"]);
    expect(current[0]).toHaveProperty("recorded_at", "2026-12-05T09:00:00.000Z");
    expect(current[0]).not.toHaveProperty("newest");
  });

  it("refuses times it cannot compare and tables or columns it cannot name", () => {
    expect(() => db.readAsOf(SUPPRESSIONS, { asOf: "soon" })).toThrow(AppsecTimeError);
    expect(() => asOfSql({ table: "recordings; --", key: ["id"] })).toThrow(AppsecFactError);
    expect(() => asOfSql({ ...SUPPRESSIONS, key: [] })).toThrow(/at least one key column/);
    expect(() => asOfSql({ table: "example_suppressions", key: ["finding_key"] }, { validAt: "2026-12-01" })).toThrow(
      /no valid-time columns/,
    );
    expect(() => asOfSql(SUPPRESSIONS, { params: ["x"] })).toThrow(/without a where condition/);
  });
});

describe("purge", () => {
  const owner = { actor: "user:owner", reason: "a token was pasted into a reason by mistake" } as const;
  const gateRows = () => fx.raw((raw) => (raw.prepare("SELECT COUNT(*) AS n FROM purge_in_progress").get() as { n: number }).n);

  it("deletes the facts it names and records that it did, without their content", () => {
    suppress(db, "issue-1", { reason: "ghp_notARealTokenButStillSecret" });
    suppress(db, "issue-1", { reason: "still ghp_notARealTokenButStillSecret" });
    suppress(db, "issue-2");

    const result = db.purge(owner, (purge) => {
      expect(purge.delete("example_suppressions", "reason LIKE ?", "%ghp_%")).toBe(2);
    });

    expect(result.removed).toEqual([{ table: "example_suppressions", rows: 2 }]);
    expect(result.recording).toMatchObject({ kind: "purge", outcome: "ok", detail: { reason: owner.reason, removed: result.removed } });
    expect(keys(db.readAsOf(SUPPRESSIONS))).toEqual(["issue-2=not_affected"]);
    expect(gateRows()).toBe(0);
    expect(db.listRuns({ kind: "purge" })).toEqual([expect.objectContaining({ actor: "user:owner", outcome: "ok" })]);
    const everything = fx.raw((raw) => JSON.stringify(raw.prepare("SELECT * FROM recordings").all()));
    expect(everything).not.toContain("ghp_");

    // The purge itself is history now, and append-only like everything else.
    expect(() => fx.raw((raw) => raw.exec(`DELETE FROM recordings WHERE id = ${result.recording.id}`))).toThrow(/append-only/);
  });

  it("deletes nothing and records nothing when it fails part way", () => {
    suppress(db, "issue-1");
    expect(() =>
      db.purge(owner, (purge) => {
        purge.delete("example_suppressions", "1 = 1");
        throw new Error("changed my mind");
      }),
    ).toThrow("changed my mind");
    expect(keys(db.readAsOf(SUPPRESSIONS))).toEqual(["issue-1=not_affected"]);
    expect(db.listRuns({ kind: "purge" })).toEqual([]);
    expect(gateRows()).toBe(0);
  });

  it("deletes only from fact tables, and only rows it names", () => {
    expect(() => db.purge(owner, (purge) => purge.delete("purge_in_progress", "1 = 1"))).toThrow(/not an appsec fact table/);
    expect(() => db.purge(owner, (purge) => purge.delete("sqlite_master", "1 = 1"))).toThrow(/not an appsec fact table/);
    expect(() => db.purge(owner, (purge) => purge.delete("example_suppressions; DROP TABLE x", "1 = 1"))).toThrow(/not a usable table name/);
    expect(() => db.purge(owner, (purge) => purge.delete("example_suppressions", " "))).toThrow(/give a where condition/);
    expect(() => db.purge({ ...owner, reason: "" }, () => {})).toThrow(/needs a reason/);
  });

  it("can remove a recording along with its facts, but never its own record", () => {
    const factId = suppress(db, "issue-1");
    const recordingId = Number(db.readAsOf(SUPPRESSIONS)[0]!["recording_id"]);

    // A recording that facts still point at cannot go on its own.
    expect(() => db.purge(owner, (purge) => purge.delete("recordings", "id = ?", recordingId))).toThrow(/FOREIGN KEY constraint failed/);

    const result = db.purge(owner, (purge) => {
      purge.delete("example_suppressions", "id = ?", factId);
      purge.delete("recordings", "id = ?", recordingId);
      purge.delete("recordings", "kind = 'purge'"); // its own start row is kept
    });
    expect(result.removed).toEqual([
      { table: "example_suppressions", rows: 1 },
      { table: "recordings", rows: 1 },
    ]);
    expect(db.getRecording(recordingId)).toBeNull();
    expect(db.getRecording(result.recording.startId!)).toMatchObject({ kind: "purge", outcome: null });
  });

  it("cannot be done by hand without recording it", () => {
    suppress(db, "issue-1");
    const notAPurge = db.listRuns()[0]!.id;
    expect(() => fx.raw((raw) => raw.exec(`INSERT INTO purge_in_progress (id, recording_id) VALUES (1, ${notAPurge})`))).toThrow(
      /must write its purge recording before it deletes anything/,
    );

    expect(() =>
      fx.raw((raw) => {
        raw.exec("BEGIN");
        try {
          raw.exec(
            "INSERT INTO recordings (recorded_at, kind, actor, source) VALUES ('2999-01-01T00:00:00.000Z', 'purge', 'user:sneaky', 'raw')",
          );
          const id = Number((raw.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
          raw.exec(`INSERT INTO purge_in_progress (id, recording_id) VALUES (1, ${id})`);
          raw.exec("DELETE FROM example_suppressions");
          raw.exec("DELETE FROM purge_in_progress"); // without an outcome row saying what went
          raw.exec("COMMIT");
        } catch (error) {
          raw.exec("ROLLBACK");
          throw error;
        }
      }),
    ).toThrow(/must record what it removed before it ends/);
    expect(keys(db.readAsOf(SUPPRESSIONS))).toEqual(["issue-1=not_affected"]);
  });
});
