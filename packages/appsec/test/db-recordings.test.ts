import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppsecRecordingError, isoTime, nextRecordedAt, type Actor, type AppsecDatabase } from "../src/index.js";
import { AppsecFixture, suppress, SUPPRESSIONS } from "./db-fixture.js";

let fx: AppsecFixture;
let db: AppsecDatabase;
beforeEach(() => {
  fx = new AppsecFixture();
  db = fx.open();
});
afterEach(() => fx.cleanup());

const user = { kind: "user", actor: "user:owner", source: "web" } as const;
const scan = { kind: "scan", actor: "job:scan-tips", source: "syft 1.40.0" } as const;

describe("recorded_at", () => {
  it("comes from gitlib's clock and never goes backwards, even when the clock does", () => {
    fx.clock.set("2026-12-05T10:00:00.000Z");
    expect(db.record(user).recording.recordedAt).toBe("2026-12-05T10:00:00.000Z");

    fx.clock.set("2026-12-05T09:00:00.000Z"); // the machine's clock stepped back an hour
    expect(db.record(user).recording.recordedAt).toBe("2026-12-05T10:00:00.001Z");
    expect(db.record(user).recording.recordedAt).toBe("2026-12-05T10:00:00.002Z");

    fx.clock.set("2026-12-05T11:00:00.000Z");
    expect(db.record(user).recording.recordedAt).toBe("2026-12-05T11:00:00.000Z");
  });

  it("gives every writer one ordering, as the CLI and the web server share the file", () => {
    const cli = fx.open();
    const web = fx.open();
    const times = [cli, web, cli, web, web, cli].map((writer) => writer.record(user).recording.recordedAt);
    expect(times).toEqual([...times].sort());
    expect(new Set(times).size).toBe(times.length);
  });

  it("is enforced by the database for writers that skip AppsecDatabase", () => {
    fx.clock.set("2026-12-05T10:00:00.000Z");
    db.record(user);
    const insert = (recordedAt: string) =>
      fx.raw((raw) =>
        raw.prepare("INSERT INTO recordings (recorded_at, kind, actor, source, outcome) VALUES (?, 'user', 'user:x', 'raw', 'ok')").run(recordedAt),
      );
    expect(() => insert("2026-12-05T09:59:59.999Z")).toThrow(/must be later than every earlier recording/);
    expect(() => insert("2026-12-05T10:00:00.000Z")).toThrow(/must be later than every earlier recording/);
    expect(() => insert("2026-12-05T11:00:00Z")).toThrow(/CHECK constraint failed/); // no milliseconds: would sort wrong
  });

  it("is stored as ISO-8601 UTC with milliseconds", () => {
    expect(isoTime("2026-12-01")).toBe("2026-12-01T00:00:00.000Z");
    expect(isoTime("2026-12-01T12:00:00+02:00")).toBe("2026-12-01T10:00:00.000Z");
    expect(() => isoTime("last Tuesday")).toThrow(/Not a time/);
    expect(nextRecordedAt(new Date("2026-12-01T00:00:00.000Z"), "2026-12-01T00:00:00.999Z")).toBe("2026-12-01T00:00:01.000Z");
  });
});

describe("recordings", () => {
  it("each have an actor with a known prefix and a source", () => {
    expect(() => db.record({ ...user, actor: "owner" as Actor })).toThrow(AppsecRecordingError);
    expect(() => db.record({ ...user, actor: "user:" as Actor })).toThrow(/is not an actor/);
    expect(() => db.record({ ...user, source: " " })).toThrow(/needs a source/);
    for (const actor of ["user:owner", "job:scan-tips", "scanner:osv-scanner", "agent:claude"] as const) {
      expect(db.record({ ...user, actor }).recording.actor).toBe(actor);
    }
    const raw = (actor: string) =>
      fx.raw((conn) =>
        conn
          .prepare("INSERT INTO recordings (recorded_at, kind, actor, source, outcome) VALUES ('2999-01-01T00:00:00.000Z', 'user', ?, 'raw', 'ok')")
          .run(actor),
      );
    expect(() => raw("robot:x")).toThrow(/CHECK constraint failed/);
  });

  it("refuse unknown kinds and outcomes, and purge recordings outside a purge", () => {
    expect(() => db.record({ ...user, kind: "guess" as "user" })).toThrow(/is not a recording kind/);
    expect(() => db.record({ ...user, outcome: "maybe" as "ok" })).toThrow(/is not an outcome/);
    expect(() => db.record({ ...user, kind: "purge" as "user" })).toThrow(/only by AppsecDatabase.purge/);
    expect(() => db.start({ ...user, kind: "purge" as "user" })).toThrow(/only by AppsecDatabase.purge/);
  });

  it("keep JSON detail", () => {
    const { recording } = db.record({ ...user, detail: { repos: 3, note: "bulk add" } });
    expect(db.getRecording(recording.id)?.detail).toEqual({ repos: 3, note: "bulk add" });
  });
});

describe("jobs", () => {
  it("write a start row when they begin, so a job that crashed shows as unfinished", () => {
    fx.clock.set("2026-12-05T10:00:00.000Z");
    const started = db.start({ ...scan, detail: { commit: "a".repeat(40) } });
    expect(started).toMatchObject({ outcome: null, startId: null, recordedAt: "2026-12-05T10:00:00.000Z" });

    // The process dies here: nothing else is written.
    expect(db.listRuns()).toEqual([
      expect.objectContaining({ id: started.id, kind: "scan", startedAt: "2026-12-05T10:00:00.000Z", endedAt: null, outcome: null }),
    ]);
  });

  it("append an outcome row when they end, with their facts recorded at the end", () => {
    fx.clock.set("2026-12-05T10:00:00.000Z");
    const started = db.start(scan);
    fx.clock.set("2026-12-05T10:05:00.000Z");
    const { recording, result } = db.finish(started, "ok", {
      source: "syft 1.40.0 (sha256:abc)",
      detail: { packages: 120 },
      write: (facts) => facts.insert("example_suppressions", { finding_key: "issue-1", status: "affected", valid_from: facts.recording.recordedAt }),
    });

    expect(recording).toMatchObject({ outcome: "ok", startId: started.id, kind: "scan", actor: "job:scan-tips" });
    expect(result).toBeGreaterThan(0);
    expect(db.listRuns()).toEqual([
      expect.objectContaining({
        id: started.id,
        source: "syft 1.40.0 (sha256:abc)",
        startedAt: "2026-12-05T10:00:00.000Z",
        endedAt: "2026-12-05T10:05:00.000Z",
        outcome: "ok",
        outcomeId: recording.id,
        outcomeDetail: { packages: 120 },
      }),
    ]);

    // Between start and end gitlib did not know the facts yet, and "as of" says so.
    expect(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-05T10:02:00.000Z" })).toEqual([]);
    expect(db.readAsOf(SUPPRESSIONS, { asOf: "2026-12-05T10:05:00.000Z" })).toEqual([
      expect.objectContaining({ finding_key: "issue-1", recording_id: recording.id, recorded_at: "2026-12-05T10:05:00.000Z" }),
    ]);
  });

  it("end once, and only from a start row", () => {
    const started = db.start(scan);
    db.finish(started.id, "failed", { detail: { error: "runner unreachable" } });
    expect(() => db.finish(started.id, "ok")).toThrow(/already finished/);

    const oneShot = db.record({ ...scan, outcome: "skipped" }).recording;
    expect(() => db.finish(oneShot, "ok")).toThrow(/not a job's start row/);
    expect(() => db.finish(9_999, "ok")).toThrow(/There is no recording 9999/);

    // The database holds the same rules for writers that skip AppsecDatabase.
    const rawOutcome = (startId: number, actor = "job:scan-tips") =>
      fx.raw((conn) =>
        conn
          .prepare("INSERT INTO recordings (recorded_at, kind, actor, source, outcome, start_id) VALUES ('2999-01-01T00:00:00.000Z', 'scan', ?, 'raw', 'ok', ?)")
          .run(actor, startId),
      );
    expect(() => rawOutcome(oneShot.id)).toThrow(/must end a start row of the same kind and actor/);
    expect(() => rawOutcome(db.start(scan).id, "job:someone-else")).toThrow(/must end a start row of the same kind and actor/);
  });

  it("write nothing when writing their facts fails, and can then record the failure", () => {
    expect(() =>
      db.record(user, (facts) => {
        facts.insert("example_suppressions", { finding_key: "issue-1", status: "affected", valid_from: facts.recording.recordedAt });
        throw new Error("parse error");
      }),
    ).toThrow("parse error");
    expect(db.listRuns()).toEqual([]);
    expect(db.readAsOf(SUPPRESSIONS)).toEqual([]);

    const started = db.start(scan);
    expect(() =>
      db.finish(started, "ok", {
        write: () => {
          throw new Error("disk full");
        },
      }),
    ).toThrow("disk full");
    expect(db.listRuns()[0]).toMatchObject({ id: started.id, outcome: null });
    db.finish(started, "failed", { detail: { error: "disk full" } });
    expect(db.listRuns()[0]).toMatchObject({ id: started.id, outcome: "failed", outcomeDetail: { error: "disk full" } });
  });

  it("let a fact writer set everything but the recording", () => {
    expect(() => db.record(user, (facts) => facts.insert("example_suppressions", { recording_id: 1, finding_key: "x" }))).toThrow(
      /recording_id is set by its recording/,
    );
    expect(() => db.record(user, (facts) => facts.insert("example_suppressions; DROP TABLE recordings", {}))).toThrow(/not a usable table name/);
    suppress(db, "issue-1");
    expect(db.readAsOf(SUPPRESSIONS)).toHaveLength(1);
  });

  it("are listed newest first, and can be filtered by kind", () => {
    db.record(user);
    db.start(scan);
    db.record({ ...scan, kind: "match", source: "osv-scanner 2.7.1" });
    expect(db.listRuns().map((run) => run.kind)).toEqual(["match", "scan", "user"]);
    expect(db.listRuns({ kind: "scan" }).map((run) => run.kind)).toEqual(["scan"]);
    expect(db.listRuns({ limit: 1 })).toHaveLength(1);
  });
});
