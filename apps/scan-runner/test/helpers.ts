import { crc32, deflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JobContext } from "../src/jobs.js";

export const NODE = process.execPath;
export const FAKE_SYFT = fileURLToPath(new URL("./fixtures/fake-syft.mjs", import.meta.url));
export const FAKE_OSV = fileURLToPath(new URL("./fixtures/fake-osv-scanner.mjs", import.meta.url));
export const FAKE_GIT = fileURLToPath(new URL("./fixtures/fake-git.mjs", import.meta.url));
export const FAKE_TAR = fileURLToPath(new URL("./fixtures/fake-tar.mjs", import.meta.url));
export const FAKE_OPENGREP = fileURLToPath(new URL("./fixtures/fake-opengrep.mjs", import.meta.url));
export const FAKE_TRIVY = fileURLToPath(new URL("./fixtures/fake-trivy.mjs", import.meta.url));
export const FAKE_GITLEAKS = fileURLToPath(new URL("./fixtures/fake-gitleaks.mjs", import.meta.url));

/** The base environment the runner passes on (allowlisted); SECRET must never reach a tool. */
export const BASE_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  TZ: "UTC",
  SECRET_TOKEN: "do-not-pass-me",
};

const temps: string[] = [];

export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `scan-runner-${prefix}-`));
  temps.push(dir);
  return dir;
}

export async function cleanTemps(): Promise<void> {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
}

/** Writes a fake's script and returns the command prefix that runs the fake with it. */
export async function fake(binary: string, dir: string, script: Record<string, unknown>): Promise<string[]> {
  const path = join(dir, `${binary.split("/").pop()}.script.json`);
  await writeFile(path, JSON.stringify(script));
  return [NODE, binary, "--fake-script", path];
}

const GIT_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** Runs real git for test setup. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: GIT_ENV,
  })
    .toString()
    .trim();
}

/** A context for calling a job handler directly. */
export function context(jobDir: string, signal: AbortSignal = new AbortController().signal): JobContext & { logs: string[] } {
  const logs: string[] = [];
  return { jobDir, signal, log: (text) => logs.push(text), logs };
}

export const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
export const md5base64 = (data: Buffer | string) => createHash("md5").update(data).digest("base64");

/** Bytes that pass the store's zip check ("PK" signature), different per label. */
export function zipBytes(label: string): Buffer {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`fake osv database: ${label}`)]);
}

export interface EcosystemFiles {
  feed?: string;
  zip?: Buffer;
  /** Send this MD5 in x-goog-hash instead of the real one. */
  wrongMd5?: boolean;
  /** Answer the zip request only after this promise resolves. */
  hold?: Promise<void>;
}

/** A stand-in for OSV's bucket: GET /<ecosystem>/modified_id.csv and /<ecosystem>/all.zip. */
export class FakeOsvBucket {
  readonly files = new Map<string, EcosystemFiles>();
  readonly requests: { path: string; range: string | undefined }[] = [];
  private server: Server | undefined;
  url = "";

  set(ecosystem: string, files: EcosystemFiles): void {
    this.files.set(ecosystem, files);
  }

  count(suffix: string): number {
    return this.requests.filter((r) => r.path.endsWith(suffix)).length;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req).then(({ status, headers, body }) => {
        res.writeHead(status, headers);
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; headers: Record<string, string>; body?: Buffer }> {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const range = req.headers.range;
    this.requests.push({ path, range });
    const match = /^\/(.+)\/(modified_id\.csv|all\.zip)$/.exec(path);
    const files = match ? this.files.get(match[1]!) : undefined;
    if (!match || !files) return { status: 404, headers: {} };
    if (match[2] === "modified_id.csv") {
      if (files.feed === undefined) return { status: 404, headers: {} };
      const body = Buffer.from(files.feed);
      const r = range ? /bytes=(\d+)-(\d+)/.exec(range) : null;
      if (r) {
        const part = body.subarray(Number(r[1]), Number(r[2]) + 1);
        return { status: 206, headers: { "content-type": "text/csv" }, body: part };
      }
      return { status: 200, headers: { "content-type": "text/csv" }, body };
    }
    if (!files.zip) return { status: 404, headers: {} };
    await files.hold;
    const md5 = files.wrongMd5 ? md5base64("something else") : md5base64(files.zip);
    return {
      status: 200,
      headers: { "content-type": "application/zip", "x-goog-hash": `crc32c=AAAAAA==, md5=${md5}` },
      body: files.zip,
    };
  }
}

/** A change feed whose newest entry is `modified`, `id`. */
export function feed(modified: string, id: string): string {
  return `${modified},${id}\n2020-01-01T00:00:00Z,OLD-1\n`;
}

/** A clock tests move by hand. */
export class Clock {
  constructor(public time = new Date("2026-12-14T12:00:00.000Z")) {}
  now = () => new Date(this.time);
  advanceHours(hours: number): void {
    this.time = new Date(this.time.getTime() + hours * 3600_000);
  }
}

export interface ZipFixtureEntry {
  name: string;
  text: string;
  /** 0 stored, 8 deflated (default). */
  method?: 0 | 8;
}

/**
 * A zip as OSV publishes one. With `zip64`, the end records say the counts and the directory's place only in the Zip64
 * records (0xffff and 0xffffffff in the classic one), as a zip with more than 65,535 entries must.
 */
export function makeZip(entries: readonly ZipFixtureEntry[], options: { zip64?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.text);
    const method = entry.method ?? 8;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(entry.name);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, data);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(raw.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end: Buffer[] = [];
  if (options.zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    end.push(record, locator);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : directory.length, 12);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...parts, directory, ...end, eocd]);
}
