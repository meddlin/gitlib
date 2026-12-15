import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SnapshotStore, type SnapshotStoreOptions } from "../src/osv-db.js";
import { cleanTemps, Clock, FakeOsvBucket, feed, sha256, tempDir, zipBytes } from "./helpers.js";

let bucket: FakeOsvBucket;
let dir: string;
let clock: Clock;
const logs: string[] = [];

beforeEach(async () => {
  bucket = new FakeOsvBucket();
  await bucket.start();
  dir = await tempDir("osv-db");
  clock = new Clock();
  logs.length = 0;
});
afterEach(async () => {
  await bucket.stop();
  await cleanTemps();
});

const open = (overrides: Partial<SnapshotStoreOptions> = {}) =>
  SnapshotStore.open({
    dir,
    ecosystems: [],
    refreshHours: 24,
    maxDownloadBytes: 1024 * 1024,
    baseUrl: bucket.url,
    now: clock.now,
    log: (text) => logs.push(text),
    ...overrides,
  });

const blobs = async () => (await readdir(join(dir, "blobs"))).sort();

describe("SnapshotStore", () => {
  it("downloads a missing ecosystem and records its identity", async () => {
    const zip = zipBytes("npm v1");
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00.5Z", "GHSA-aaaa"), zip });
    const store = await open();
    expect(await store.ensure(["npm"])).toEqual([]);

    const [entry] = store.status().ecosystems;
    expect(entry).toEqual({
      ecosystem: "npm",
      database: {
        ecosystem: "npm",
        sha256: sha256(zip),
        sizeBytes: zip.length,
        downloadedAt: "2026-12-14T12:00:00.000Z",
        sourceUrl: `${bucket.url}/npm/all.zip`,
        feedNewest: { modified: "2026-12-14T10:00:00.5Z", id: "GHSA-aaaa" },
      },
      checkedAt: "2026-12-14T12:00:00.000Z",
      lastError: null,
    });
    expect(await blobs()).toEqual([`${sha256(zip)}.zip`]);
    const mode = (await stat(join(dir, "blobs", `${sha256(zip)}.zip`))).mode & 0o777;
    expect(mode).toBe(0o444);
    // Only the head of the change feed was asked for.
    expect(bucket.requests.find((r) => r.path.endsWith("modified_id.csv"))?.range).toBe("bytes=0-4095");
  });

  it("downloads configured ecosystems on the first refresh, then leaves them alone for a day", async () => {
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: zipBytes("npm") });
    bucket.set("PyPI", { feed: feed("2026-12-14T10:00:00Z", "B"), zip: zipBytes("pypi") });
    const store = await open({ ecosystems: ["npm", "PyPI"] });
    await store.refreshDue();
    expect(store.status().ecosystems.map((e) => e.database?.sha256)).toEqual([sha256(zipBytes("pypi")), sha256(zipBytes("npm"))]);
    const before = bucket.requests.length;
    clock.advanceHours(23);
    await store.refreshDue();
    expect(bucket.requests.length).toBe(before);
  });

  it("after a day, reads only the change feed when nothing changed", async () => {
    const zip = zipBytes("npm v1");
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip });
    const store = await open({ ecosystems: ["npm"] });
    await store.refreshDue();
    clock.advanceHours(24);
    await store.refreshDue();
    expect(bucket.count("modified_id.csv")).toBe(2);
    expect(bucket.count("all.zip")).toBe(1);
    const [entry] = store.status().ecosystems;
    expect(entry?.database?.downloadedAt).toBe("2026-12-14T12:00:00.000Z");
    expect(entry?.checkedAt).toBe("2026-12-15T12:00:00.000Z");
  });

  it("after a day, downloads a new snapshot when the feed moved, and drops the old file", async () => {
    const v1 = zipBytes("npm v1");
    const v2 = zipBytes("npm v2");
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: v1 });
    const store = await open({ ecosystems: ["npm"] });
    await store.refreshDue();
    bucket.set("npm", { feed: feed("2026-12-15T09:00:00Z", "B"), zip: v2 });
    clock.advanceHours(25);
    await store.refreshDue();
    const db = store.status().ecosystems[0]?.database;
    expect(db).toMatchObject({
      sha256: sha256(v2),
      downloadedAt: "2026-12-15T13:00:00.000Z",
      feedNewest: { modified: "2026-12-15T09:00:00Z", id: "B" },
    });
    expect(await blobs()).toEqual([`${sha256(v2)}.zip`]);
  });

  it("keeps the snapshot, and its feed position, when the feed moved but all.zip did not", async () => {
    const v1 = zipBytes("npm v1");
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: v1 });
    const store = await open({ ecosystems: ["npm"] });
    await store.refreshDue();
    bucket.set("npm", { feed: feed("2026-12-15T09:00:00Z", "B"), zip: v1 });
    clock.advanceHours(24);
    await store.refreshDue();
    const db = store.status().ecosystems[0]?.database;
    expect(db).toMatchObject({ sha256: sha256(v1), downloadedAt: "2026-12-14T12:00:00.000Z", feedNewest: { id: "A" } });
    // So the next daily check tries again.
    clock.advanceHours(24);
    await store.refreshDue();
    expect(bucket.count("all.zip")).toBe(3);
  });

  it("never re-checks with refreshHours 0, but still downloads missing ecosystems", async () => {
    bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: zipBytes("v1") });
    const store = await open({ ecosystems: ["npm"], refreshHours: 0 });
    await store.refreshDue();
    expect(store.status().refreshHours).toBe(0);
    bucket.set("npm", { feed: feed("2026-12-20T10:00:00Z", "B"), zip: zipBytes("v2") });
    clock.advanceHours(24 * 30);
    await store.refreshDue();
    expect(store.status().ecosystems[0]?.database?.sha256).toBe(sha256(zipBytes("v1")));
  });

  describe("pinning", () => {
    it("gives a run hard links in OSV-Scanner's layout, and removes them on release", async () => {
      const zip = zipBytes("npm v1");
      bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip });
      const store = await open();
      await store.ensure(["npm"]);
      const pinned = await store.pin("job-1");
      expect(pinned.cacheDir).toBe(join(dir, "runs", "job-1"));
      expect(pinned.databases.map((db) => db.sha256)).toEqual([sha256(zip)]);
      const file = join(pinned.cacheDir, "osv-scalibr", "npm", "all.zip");
      expect(await readFile(file)).toEqual(zip);
      await pinned.release();
      expect(existsSync(pinned.cacheDir)).toBe(false);
    });

    it("keeps a run's snapshot unchanged when a refresh replaces it mid-run", async () => {
      const v1 = zipBytes("npm v1");
      const v2 = zipBytes("npm v2");
      bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: v1 });
      const store = await open({ ecosystems: ["npm"] });
      await store.refreshDue();
      const pinned = await store.pin("job-1");

      bucket.set("npm", { feed: feed("2026-12-15T10:00:00Z", "B"), zip: v2 });
      clock.advanceHours(24);
      await store.refreshDue();
      expect(store.status().ecosystems[0]?.database?.sha256).toBe(sha256(v2));

      // The run still reads v1, and v1's file stays until the run lets go of it.
      expect(await readFile(join(pinned.cacheDir, "osv-scalibr", "npm", "all.zip"))).toEqual(v1);
      expect(pinned.databases[0]?.sha256).toBe(sha256(v1));
      expect(await blobs()).toEqual([`${sha256(v1)}.zip`, `${sha256(v2)}.zip`].sort());
      await pinned.release();
      expect(await blobs()).toEqual([`${sha256(v2)}.zip`]);

      // The next run gets v2.
      const next = await store.pin("job-2");
      expect(await readFile(join(next.cacheDir, "osv-scalibr", "npm", "all.zip"))).toEqual(v2);
      await next.release();
    });
  });

  describe("failures", () => {
    it("reports an ecosystem OSV does not publish, and waits an hour before asking again", async () => {
      const store = await open();
      expect(await store.ensure(["Nope"])).toEqual([{ ecosystem: "Nope", reason: 'OSV publishes no database for "Nope"' }]);
      const asked = bucket.requests.length;
      clock.advanceHours(0.5);
      const again = await store.ensure(["Nope"]);
      expect(again[0]?.reason).toMatch(/the last download failed at 2026-12-14T12:00:00.000Z/);
      expect(bucket.requests.length).toBe(asked);
      clock.advanceHours(1);
      await store.ensure(["Nope"]);
      expect(bucket.requests.length).toBeGreaterThan(asked);
    });

    it.each([
      ["a damaged download (MD5)", { wrongMd5: true }, /arrived damaged/],
      ["a file that is not a zip", { zip: Buffer.from("<html>error</html>") }, /not a zip file/],
      ["a file over the size limit", { zip: Buffer.concat([zipBytes("x"), Buffer.alloc(2 * 1024 * 1024)]) }, /over the 1 MiB limit/],
    ])("refuses %s and keeps no snapshot", async (_name, files, reason) => {
      bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: zipBytes("ok"), ...files });
      const store = await open();
      const unchecked = await store.ensure(["npm"]);
      expect(unchecked[0]?.reason).toMatch(reason);
      expect(store.status().ecosystems[0]).toMatchObject({ database: null, lastError: expect.stringMatching(reason) });
      expect(await blobs()).toEqual([]);
      expect(await readdir(join(dir, "tmp"))).toEqual([]);
    });

    it("keeps the old snapshot when a refresh fails", async () => {
      const v1 = zipBytes("v1");
      bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: v1 });
      const store = await open({ ecosystems: ["npm"] });
      await store.refreshDue();
      bucket.set("npm", { feed: "not a feed line\n", zip: zipBytes("v2") });
      clock.advanceHours(24);
      await store.refreshDue();
      const [entry] = store.status().ecosystems;
      expect(entry?.database?.sha256).toBe(sha256(v1));
      expect(entry?.lastError).toMatch(/unexpected first line/);
    });

    it("refuses ecosystem names that could be paths", async () => {
      await expect(open({ ecosystems: ["../etc"] })).rejects.toThrow(/not an OSV ecosystem name/);
      const store = await open();
      expect((await store.ensure(["../../x"]))[0]?.reason).toMatch(/not an OSV ecosystem name/);
    });
  });

  describe("restart", () => {
    it("keeps snapshots across a restart and clears what a crashed process left", async () => {
      const zip = zipBytes("npm v1");
      bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip });
      const store = await open();
      await store.ensure(["npm"]);
      await store.pin("crashed-run"); // never released
      await mkdir(join(dir, "tmp"), { recursive: true });
      await writeFile(join(dir, "tmp", "partial.zip"), "half");
      await writeFile(join(dir, "blobs", `${"f".repeat(64)}.zip`), "orphan");

      const reopened = await open();
      expect(reopened.status().ecosystems[0]?.database?.sha256).toBe(sha256(zip));
      expect(await readdir(join(dir, "runs"))).toEqual([]);
      expect(await readdir(join(dir, "tmp"))).toEqual([]);
      expect(await blobs()).toEqual([`${sha256(zip)}.zip`]);
      expect(bucket.count("all.zip")).toBe(1);
    });

    it("downloads again when a recorded snapshot's file is missing", async () => {
      bucket.set("npm", { feed: feed("2026-12-14T10:00:00Z", "A"), zip: zipBytes("v1") });
      const store = await open();
      await store.ensure(["npm"]);
      await rm(join(dir, "blobs"), { recursive: true, force: true });
      const reopened = await open();
      expect(reopened.status().ecosystems[0]?.database).toBeNull();
      expect(await reopened.ensure(["npm"])).toEqual([]);
      expect(bucket.count("all.zip")).toBe(2);
    });
  });
});
