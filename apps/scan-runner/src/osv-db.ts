// OSV database snapshots for match runs.
//
// OSV-Scanner's JSON does not say which database it matched against, and OSV.dev only publishes the current one, so
// the runner keeps the databases itself and names them in every result. A snapshot is one ecosystem's `all.zip` from
// OSV's public bucket, identified by its SHA-256 and the time the runner downloaded it.
//
// Layout of the snapshot volume (GITLIB_SCAN_OSV_DB, /osv-db in the container):
//   state.json                                 the current snapshot per ecosystem, and when each was last checked
//   blobs/<sha256>.zip                         snapshot files, read-only, named by content
//   runs/<jobId>/osv-scalibr/<eco>/all.zip     one run's frozen view: hard links to the blobs it started with
//   tmp/                                       downloads in progress
//
// A run points OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY at its own runs/<jobId> directory. A refresh writes a new blob
// and switches state.json; links already made keep pointing at the old file, so a snapshot never changes under a
// running scan. Blobs no run and no ecosystem uses any more are deleted once no run is going.
//
// Refreshing: each ecosystem's change feed (`<eco>/modified_id.csv`, newest entry first) is checked at most once per
// refresh interval (24 hours by default). The newest entry is compared with the one recorded when the current
// snapshot was downloaded; only if it moved is `all.zip` downloaded again. Ecosystems with no snapshot yet are
// downloaded straight away (the configured ones at start, others the first time an SBOM needs them).

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { isRecord, type OsvDatabase, type OsvStatus, type UncheckedEcosystem } from "./contract.js";
import { formatBytes, Stopped } from "./exec.js";

/** OSV's public export bucket, over HTTPS. */
export const OSV_BUCKET = "https://osv-vulnerabilities.storage.googleapis.com";

const ECOSYSTEM_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/;

/** OSV ecosystem names the runner can keep: letters, digits, space and ._+- (no "/", no ".."). */
export function isEcosystemName(name: string): boolean {
  return ECOSYSTEM_NAME.test(name) && !name.includes("..");
}

export interface SnapshotStoreOptions {
  /** The snapshot volume. */
  dir: string;
  /** Ecosystems kept up to date even before an SBOM needs them. */
  ecosystems: readonly string[];
  /** Hours between change-feed checks of one ecosystem; 0 = never re-check, only download missing ones. */
  refreshHours: number;
  maxDownloadBytes: number;
  baseUrl?: string;
  /** How long after a failed download or check before it is tried again. Default one hour. */
  retryMs?: number;
  downloadTimeoutMs?: number;
  now?: () => Date;
  fetch?: typeof fetch;
  log?: (text: string) => void;
}

/** One run's snapshots. Call release() when the run ends. */
export interface PinnedSnapshots {
  /** Value for OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: holds osv-scalibr/<ecosystem>/all.zip for every database. */
  cacheDir: string;
  databases: OsvDatabase[];
  release(): Promise<void>;
}

interface EcosystemState {
  database: OsvDatabase | null;
  checkedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

interface StateFile {
  version: 1;
  ecosystems: Record<string, EcosystemState>;
}

type FeedEntry = NonNullable<OsvDatabase["feedNewest"]>;

const HOUR = 60 * 60 * 1000;

export class SnapshotStore {
  private readonly blobsDir: string;
  private readonly runsDir: string;
  private readonly tmpDir: string;
  private readonly statePath: string;
  private readonly baseUrl: string;
  private readonly refreshMs: number;
  private readonly retryMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly now: () => Date;
  private readonly fetch: typeof fetch;
  private readonly log: (text: string) => void;
  private state: StateFile = { version: 1, ecosystems: {} };
  /** Downloads and checks run one at a time, in this chain. */
  private chain: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private activePins = 0;

  private constructor(private readonly opts: SnapshotStoreOptions) {
    this.blobsDir = join(opts.dir, "blobs");
    this.runsDir = join(opts.dir, "runs");
    this.tmpDir = join(opts.dir, "tmp");
    this.statePath = join(opts.dir, "state.json");
    this.baseUrl = (opts.baseUrl ?? OSV_BUCKET).replace(/\/+$/, "");
    this.refreshMs = Math.max(0, opts.refreshHours) * HOUR;
    this.retryMs = opts.retryMs ?? HOUR;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? 30 * 60 * 1000;
    this.now = opts.now ?? (() => new Date());
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.log = opts.log ?? ((text) => console.log(`osv-db: ${text}`));
    for (const ecosystem of opts.ecosystems) {
      if (!isEcosystemName(ecosystem)) throw new Error(`"${ecosystem}" is not an OSV ecosystem name`);
    }
  }

  /** Opens the volume: clears what a previous process left half done, loads state.json, drops unused blobs. */
  static async open(opts: SnapshotStoreOptions): Promise<SnapshotStore> {
    const store = new SnapshotStore(opts);
    await mkdir(store.blobsDir, { recursive: true });
    for (const dir of [store.runsDir, store.tmpDir]) {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
    }
    await store.load();
    await store.gc();
    return store;
  }

  status(): OsvStatus {
    return {
      refreshHours: this.refreshMs / HOUR,
      refreshing: this.busy > 0,
      ecosystems: this.known().map((ecosystem) => {
        const entry = this.state.ecosystems[ecosystem];
        return {
          ecosystem,
          database: entry?.database ? { ...entry.database } : null,
          checkedAt: entry?.checkedAt ?? null,
          lastError: entry?.lastError ?? null,
        };
      }),
    };
  }

  /** Checks every ecosystem whose check is due, one at a time. Failures are recorded, never thrown. */
  refreshDue(): Promise<void> {
    return this.exclusive(async () => {
      for (const ecosystem of this.known()) {
        if (this.isDue(ecosystem)) await this.check(ecosystem).catch(() => {});
      }
    });
  }

  /**
   * Makes sure each ecosystem has a snapshot, downloading the missing ones. Returns the ones that still have none, with
   * the reason. Ecosystems that already have a snapshot are not checked for updates here.
   */
  async ensure(ecosystems: readonly string[], signal?: AbortSignal): Promise<UncheckedEcosystem[]> {
    const missing = ecosystems.filter((ecosystem) => !this.state.ecosystems[ecosystem]?.database);
    if (missing.length === 0) return [];
    const work = this.exclusive(async () => {
      const unchecked: UncheckedEcosystem[] = [];
      for (const ecosystem of missing) {
        if (!isEcosystemName(ecosystem)) {
          unchecked.push({ ecosystem, reason: "not an OSV ecosystem name the runner can store" });
          continue;
        }
        const entry = this.state.ecosystems[ecosystem];
        if (entry?.database) continue;
        if (entry?.lastErrorAt && this.since(entry.lastErrorAt) < this.retryMs) {
          unchecked.push({ ecosystem, reason: `the last download failed at ${entry.lastErrorAt}: ${entry.lastError}` });
          continue;
        }
        if (signal?.aborted) throw new Stopped();
        await this.check(ecosystem, signal).catch((error: unknown) => {
          if (error instanceof Stopped) throw error;
        });
        const after = this.state.ecosystems[ecosystem];
        if (!after?.database) unchecked.push({ ecosystem, reason: after?.lastError ?? "no database could be downloaded" });
      }
      return unchecked;
    });
    return signal ? untilAborted(work, signal) : work;
  }

  /**
   * Freezes the current snapshots for one run: hard links under runs/<runId>, which no refresh touches. The run must
   * call release() when it ends.
   */
  async pin(runId: string): Promise<PinnedSnapshots> {
    // Counted before the first await, so a refresh finishing meanwhile cannot delete a blob this run is about to link.
    this.activePins++;
    const databases = Object.values(this.state.ecosystems)
      .map((entry) => entry.database)
      .filter((db): db is OsvDatabase => db !== null)
      .map((db) => ({ ...db }))
      .sort((a, b) => a.ecosystem.localeCompare(b.ecosystem));
    const cacheDir = join(this.runsDir, runId);
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await rm(cacheDir, { recursive: true, force: true });
      this.activePins--;
      if (this.activePins === 0) await this.gc();
    };
    try {
      await rm(cacheDir, { recursive: true, force: true });
      for (const db of databases) {
        const dir = join(cacheDir, "osv-scalibr", db.ecosystem);
        await mkdir(dir, { recursive: true });
        await linkOrCopy(this.blobPath(db.sha256), join(dir, "all.zip"));
      }
    } catch (error) {
      await release();
      throw error;
    }
    return { cacheDir, databases, release };
  }

  // ---- checking and downloading ----

  /** Configured ecosystems and every one the runner has a record of. */
  private known(): string[] {
    return [...new Set([...this.opts.ecosystems, ...Object.keys(this.state.ecosystems)])].sort();
  }

  private isDue(ecosystem: string): boolean {
    const entry = this.state.ecosystems[ecosystem];
    if (entry?.lastErrorAt && this.since(entry.lastErrorAt) < this.retryMs) return false;
    if (!entry?.database) return true;
    if (this.refreshMs === 0) return false;
    return !entry.checkedAt || this.since(entry.checkedAt) >= this.refreshMs;
  }

  /** Reads the change feed and downloads all.zip if it moved (or if there is no snapshot). Records failures. */
  private async check(ecosystem: string, signal?: AbortSignal): Promise<void> {
    const entry = (this.state.ecosystems[ecosystem] ??= { database: null, checkedAt: null, lastError: null, lastErrorAt: null });
    try {
      const head = await this.feedHead(ecosystem, signal);
      const current = entry.database;
      if (current && head && sameEntry(current.feedNewest, head)) {
        this.checked(entry);
        await this.save();
        this.log(`${ecosystem}: unchanged since ${head.modified}`);
        return;
      }
      const tmp = join(this.tmpDir, `${randomUUID()}.zip`);
      try {
        const got = await this.download(ecosystem, tmp, signal);
        if (current && current.sha256 === got.sha256) {
          // The feed moved but all.zip has not caught up yet. Keep the snapshot and the feed position it was taken at,
          // so the next check downloads again.
          this.checked(entry);
          await this.save();
          this.log(`${ecosystem}: the change feed moved but all.zip is unchanged; keeping ${current.sha256.slice(0, 12)}`);
          return;
        }
        await chmod(tmp, 0o444);
        await rename(tmp, this.blobPath(got.sha256));
        entry.database = {
          ecosystem,
          sha256: got.sha256,
          sizeBytes: got.sizeBytes,
          downloadedAt: this.now().toISOString(),
          sourceUrl: got.url,
          feedNewest: head,
        };
        this.checked(entry);
        await this.save();
        this.log(`${ecosystem}: new snapshot ${got.sha256.slice(0, 12)} (${formatBytes(got.sizeBytes)})`);
        await this.gc();
      } finally {
        await rm(tmp, { force: true });
      }
    } catch (error) {
      if (signal?.aborted) throw new Stopped();
      entry.lastError = error instanceof Error ? error.message : String(error);
      entry.lastErrorAt = this.now().toISOString();
      await this.save().catch(() => {});
      this.log(`${ecosystem}: ${entry.lastError}`);
      throw error;
    }
  }

  private checked(entry: EcosystemState): void {
    entry.checkedAt = this.now().toISOString();
    entry.lastError = null;
    entry.lastErrorAt = null;
  }

  /** The newest entry of the ecosystem's change feed, reading only its first few kilobytes. Null if there is none. */
  private async feedHead(ecosystem: string, signal?: AbortSignal): Promise<FeedEntry | null> {
    const url = `${this.baseUrl}/${encodeURIComponent(ecosystem)}/modified_id.csv`;
    const res = await this.fetch(url, { headers: { range: "bytes=0-4095" }, signal: withTimeout(signal, 60_000) });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel();
      throw new Error(`${url} answered HTTP ${res.status}`);
    }
    const line = (await readPrefix(res, 4096)).split("\n")[0]?.trim() ?? "";
    if (line === "") return null;
    const comma = line.indexOf(",");
    const modified = line.slice(0, comma);
    const id = line.slice(comma + 1).trim();
    if (comma <= 0 || id === "" || Number.isNaN(Date.parse(modified))) {
      throw new Error(`unexpected first line in ${url}: ${line.slice(0, 120)}`);
    }
    return { modified, id };
  }

  /** Streams all.zip to `dest`, hashing it on the way. Checks the size limit, the zip signature and GCS's MD5. */
  private async download(
    ecosystem: string,
    dest: string,
    signal?: AbortSignal,
  ): Promise<{ sha256: string; sizeBytes: number; url: string }> {
    const url = `${this.baseUrl}/${encodeURIComponent(ecosystem)}/all.zip`;
    const max = this.opts.maxDownloadBytes;
    const res = await this.fetch(url, { signal: withTimeout(signal, this.downloadTimeoutMs) });
    if (res.status === 404) {
      await res.body?.cancel();
      throw new Error(`OSV publishes no database for "${ecosystem}"`);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`${url} answered HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > max) {
      await res.body.cancel();
      throw new Error(`${url} is ${formatBytes(declared)}, over the ${formatBytes(max)} limit (GITLIB_SCAN_OSV_MAX_DB_MB)`);
    }
    const hasher = new HashingLimit(max, url);
    await pipeline(
      Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
      hasher,
      createWriteStream(dest, { flags: "wx", mode: 0o600 }),
    );
    if (hasher.size < 4 || hasher.head.readUInt16BE(0) !== 0x504b) throw new Error(`${url} is not a zip file`);
    const expectedMd5 = /(?:^|,)\s*md5=([A-Za-z0-9+/]+=*)/.exec(res.headers.get("x-goog-hash") ?? "")?.[1];
    const md5 = hasher.md5.digest("base64");
    if (expectedMd5 && expectedMd5 !== md5) throw new Error(`${url} arrived damaged (MD5 ${md5}, expected ${expectedMd5})`);
    return { sha256: hasher.sha256.digest("hex"), sizeBytes: hasher.size, url };
  }

  // ---- files ----

  private blobPath(sha256: string): string {
    return join(this.blobsDir, `${sha256}.zip`);
  }

  /** Deletes blobs no ecosystem uses, unless a run is going (its links may still need them). */
  private async gc(): Promise<void> {
    if (this.activePins > 0) return;
    const used = new Set(
      Object.values(this.state.ecosystems)
        .map((entry) => entry.database?.sha256)
        .filter(Boolean),
    );
    for (const name of await readdir(this.blobsDir)) {
      const sha = name.replace(/\.zip$/, "");
      if (!used.has(sha)) await rm(join(this.blobsDir, name), { force: true, recursive: true });
    }
  }

  private async load(): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.statePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log(`state.json is unreadable, starting over: ${error}`);
      return;
    }
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.ecosystems)) {
      this.log("state.json has an unknown format, starting over");
      return;
    }
    for (const [ecosystem, value] of Object.entries(raw.ecosystems)) {
      if (!isEcosystemName(ecosystem) || !isRecord(value)) continue;
      let database = parseDatabase(value.database, ecosystem);
      if (database && !(await stat(this.blobPath(database.sha256)).catch(() => undefined))) {
        this.log(`${ecosystem}: snapshot file ${database.sha256.slice(0, 12)} is missing, it will be downloaded again`);
        database = null;
      }
      this.state.ecosystems[ecosystem] = {
        database,
        checkedAt: database && typeof value.checkedAt === "string" ? value.checkedAt : null,
        lastError: typeof value.lastError === "string" ? value.lastError : null,
        lastErrorAt: typeof value.lastErrorAt === "string" ? value.lastErrorAt : null,
      };
    }
  }

  /** Writes state.json atomically: a reader sees the old file or the new one, never half of one. */
  private async save(): Promise<void> {
    const tmp = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o644 });
    await rename(tmp, this.statePath);
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      this.busy++;
      try {
        return await fn();
      } finally {
        this.busy--;
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private since(iso: string): number {
    return this.now().getTime() - Date.parse(iso);
  }
}

function sameEntry(a: FeedEntry | null, b: FeedEntry): boolean {
  return a !== null && a.modified === b.modified && a.id === b.id;
}

function parseDatabase(value: unknown, ecosystem: string): OsvDatabase | null {
  if (!isRecord(value)) return null;
  const { sha256, sizeBytes, downloadedAt, sourceUrl, feedNewest } = value;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof sizeBytes !== "number" || typeof downloadedAt !== "string" || typeof sourceUrl !== "string") return null;
  const feed =
    isRecord(feedNewest) && typeof feedNewest.modified === "string" && typeof feedNewest.id === "string"
      ? { modified: feedNewest.modified, id: feedNewest.id }
      : null;
  return { ecosystem, sha256, sizeBytes, downloadedAt, sourceUrl, feedNewest: feed };
}

async function linkOrCopy(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP" && code !== "EMLINK") throw error;
    await copyFile(from, to);
  }
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** The first `limit` bytes of the body as text; the rest is not downloaded. */
async function readPrefix(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      if (value.includes(0x0a)) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
}

/** Rejects once the work is done or the signal fires, whichever is first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(new Stopped());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

class HashingLimit extends Transform {
  readonly sha256 = createHash("sha256");
  readonly md5 = createHash("md5");
  size = 0;
  head = Buffer.alloc(0);

  constructor(
    private readonly max: number,
    private readonly url: string,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.max) {
      callback(new Error(`${this.url} is over the ${formatBytes(this.max)} limit (GITLIB_SCAN_OSV_MAX_DB_MB)`));
      return;
    }
    if (this.head.length < 4) this.head = Buffer.concat([this.head, chunk]).subarray(0, 4);
    this.sha256.update(chunk);
    this.md5.update(chunk);
    callback(null, chunk);
  }
}
