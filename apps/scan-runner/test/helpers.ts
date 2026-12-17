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
