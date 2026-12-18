// Smaller OSV databases for one match run.
//
// OSV-Scanner loads an ecosystem's whole `all.zip` on every run: npm's is about 214 MiB and 230,000 advisories (most of
// them MAL- records of malicious packages), which took 6–7 s of every npm match. An advisory can only match a package
// it names, so a run only needs the advisories that name one of its SBOM's packages. For a large database the runner
// writes the run its own `all.zip` with just those entries, copied byte for byte from the snapshot (same file names,
// same compressed data, same CRCs), so OSV-Scanner reads exactly the records it would have used.
//
// Names are compared loosely, so a record is never left out by a spelling the two sides disagree on: lower case, only
// the last segment (after the last "/" or ":"), and runs of "-", "_" and "." as one "-". `@babel/core`, `core` and
// `org.example:core` all become `core`. Taking in a few records too many costs nothing; leaving one out would hide a
// finding.
//
// The index (which entries name which packages) is worked out once per snapshot, by reading every record, and kept in
// memory beside the snapshot's hash: a snapshot never changes under its hash.

import { open, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

/** Databases at least this large get a subset; smaller ones load fast enough as they are. */
export const SUBSET_MIN_BYTES = 8 * 1024 * 1024;

/** The loose form of a package name both sides are compared in (see the top of this file). */
export function looseName(name: string): string {
  const last = name.split(/[/:]/).pop() ?? name;
  return last.toLowerCase().replace(/[-_.]+/g, "-");
}

/** One entry of a zip's central directory: what is needed to copy it into another zip. */
interface ZipEntry {
  name: Buffer;
  method: number;
  flags: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  size: number;
  /** Where its local header starts. */
  offset: number;
}

/**
 * A zip's central directory, kept compact: npm's has 230,000 entries, and one object per entry would cost far more
 * than the directory itself. `entry(i)` reads one out.
 */
export class ZipDirectory {
  constructor(
    private readonly directory: Buffer,
    /** Where each entry's record starts in `directory`. */
    private readonly records: Uint32Array,
    /** Each entry's local header offset and sizes, Zip64 values filled in. */
    private readonly offsets: Float64Array,
    private readonly compressedSizes: Float64Array,
    private readonly sizes: Float64Array,
  ) {}

  get length(): number {
    return this.records.length;
  }

  offset(i: number): number {
    return this.offsets[i]!;
  }

  compressedSize(i: number): number {
    return this.compressedSizes[i]!;
  }

  entry(i: number): ZipEntry {
    const at = this.records[i]!;
    const d = this.directory;
    return {
      flags: d.readUInt16LE(at + 8),
      method: d.readUInt16LE(at + 10),
      time: d.readUInt16LE(at + 12),
      date: d.readUInt16LE(at + 14),
      crc: d.readUInt32LE(at + 16),
      compressedSize: this.compressedSizes[i]!,
      size: this.sizes[i]!,
      offset: this.offsets[i]!,
      name: d.subarray(at + 46, at + 46 + d.readUInt16LE(at + 28)),
    };
  }

  method(i: number): number {
    return this.directory.readUInt16LE(this.records[i]! + 10);
  }
}

/** A snapshot's entries and, by loose package name, the entries that name it (one, or a list). */
export interface SnapshotIndex {
  entries: ZipDirectory;
  byName: Map<string, number | number[]>;
  /** Entries that name no package (unreadable or odd records): always kept. */
  always: number[];
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new Error("zip: unexpected end of file");
    done += bytesRead;
  }
  return buffer;
}

/** The central directory, Zip64 included. */
async function readCentralDirectory(file: FileHandle, fileSize: number): Promise<ZipDirectory> {
  const tailLength = Math.min(fileSize, 22 + 0xffff + 20);
  const tail = await readAt(file, fileSize - tailLength, tailLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: no end of central directory");
  let count = tail.readUInt16LE(eocd + 10);
  let size = tail.readUInt32LE(eocd + 12);
  let offset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== ZIP64_LOCATOR) throw new Error("zip: no Zip64 locator");
    const record = await readAt(file, Number(tail.readBigUInt64LE(locator + 8)), 56);
    if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new Error("zip: no Zip64 end of central directory");
    count = Number(record.readBigUInt64LE(32));
    size = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  }
  const directory = await readAt(file, offset, size);
  const records = new Uint32Array(count);
  const offsets = new Float64Array(count);
  const compressedSizes = new Float64Array(count);
  const sizes = new Float64Array(count);
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL) throw new Error("zip: bad central directory entry");
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    records[i] = at;
    let entrySize = directory.readUInt32LE(at + 24);
    let compressed = directory.readUInt32LE(at + 20);
    let local = directory.readUInt32LE(at + 42);
    // Zip64 sizes and offset, in that order, for the fields that are 0xffffffff.
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = directory.readUInt16LE(extra);
      const length = directory.readUInt16LE(extra + 2);
      if (id === 0x0001) {
        let field = extra + 4;
        if (entrySize === 0xffffffff) (entrySize = Number(directory.readBigUInt64LE(field))), (field += 8);
        if (compressed === 0xffffffff) (compressed = Number(directory.readBigUInt64LE(field))), (field += 8);
        if (local === 0xffffffff) local = Number(directory.readBigUInt64LE(field));
      }
      extra += 4 + length;
    }
    offsets[i] = local;
    compressedSizes[i] = compressed;
    sizes[i] = entrySize;
    at = extraEnd + commentLength;
  }
  return new ZipDirectory(directory, records, offsets, compressedSizes, sizes);
}

/** Where an entry's compressed data starts: after its local header, whose name and extra lengths can differ. */
async function dataOffset(file: FileHandle, entry: ZipEntry): Promise<number> {
  const header = await readAt(file, entry.offset, 30);
  if (header.readUInt32LE(0) !== LOCAL) throw new Error("zip: bad local header");
  return entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

/** The package names an OSV record's `affected` entries give. */
function affectedNames(record: unknown): string[] {
  if (typeof record !== "object" || record === null) return [];
  const affected = (record as { affected?: unknown }).affected;
  if (!Array.isArray(affected)) return [];
  return affected.flatMap((entry) => {
    const pkg = typeof entry === "object" && entry !== null ? (entry as { package?: unknown }).package : null;
    const name = typeof pkg === "object" && pkg !== null ? (pkg as { name?: unknown }).name : null;
    return typeof name === "string" && name !== "" ? [name] : [];
  });
}

/** How much of a snapshot is read at a time while indexing it. */
const CHUNK_BYTES = 16 * 1024 * 1024;

/** Reads every record of a snapshot once, a chunk at a time, and indexes it by the loose names of the packages it names. */
export async function indexSnapshot(path: string): Promise<SnapshotIndex> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const entries = await readCentralDirectory(file, size);
    const byName = new Map<string, number | number[]>();
    const always: number[] = [];
    const order = Array.from({ length: entries.length }, (_, position) => position).sort((a, b) => entries.offset(a) - entries.offset(b));
    let chunk: Buffer = Buffer.alloc(0);
    let chunkStart = 0;
    for (const position of order) {
      const offset = entries.offset(position);
      const compressedSize = entries.compressedSize(position);
      const method = entries.method(position);
      let names: string[] = [];
      try {
        // A local header's name and extra field are at most 64 KiB each.
        const end = offset + 30 + 2 * 0xffff + compressedSize;
        if (offset < chunkStart || Math.min(end, size) > chunkStart + chunk.length) {
          chunkStart = offset;
          chunk = await readAt(file, chunkStart, Math.min(size - chunkStart, Math.max(CHUNK_BYTES, end - chunkStart)));
        }
        const at = offset - chunkStart;
        if (chunk.readUInt32LE(at) !== LOCAL) throw new Error("bad local header");
        const start = at + 30 + chunk.readUInt16LE(at + 26) + chunk.readUInt16LE(at + 28);
        const data = chunk.subarray(start, start + compressedSize);
        const text = method === 0 ? data : method === 8 ? inflateRawSync(data) : null;
        names = text === null ? [] : affectedNames(JSON.parse(text.toString("utf8")));
      } catch {
        names = [];
      }
      if (names.length === 0) {
        always.push(position);
        continue;
      }
      for (const name of new Set(names.map(looseName))) {
        const known = byName.get(name);
        if (known === undefined) byName.set(name, position);
        else if (typeof known === "number") byName.set(name, [known, position]);
        else known.push(position);
      }
    }
    return { entries, byName, always: always.sort((a, b) => a - b) };
  } finally {
    await file.close();
  }
}

/** The entries a run needs: those naming one of `names` (loose), and those naming nothing readable. */
export function entriesFor(index: SnapshotIndex, names: Iterable<string>): number[] {
  const wanted = new Set<number>(index.always);
  for (const name of names) {
    const found = index.byName.get(looseName(name));
    if (typeof found === "number") wanted.add(found);
    else for (const position of found ?? []) wanted.add(position);
  }
  return [...wanted].sort((a, b) => a - b);
}

/**
 * Writes a zip of `positions` (entries of the snapshot at `source`) to `dest`, each entry's compressed bytes and CRC
 * copied as they are. Written beside `dest` and renamed over it, so a link `dest` was is replaced, never written
 * through.
 */
export async function writeSubset(source: string, index: SnapshotIndex, positions: readonly number[], dest: string): Promise<void> {
  if (positions.length > 0xfffe) throw new Error("zip: too many entries for a subset");
  const temp = `${dest}.subset`;
  const input = await open(source, "r");
  const output = await open(temp, "w", 0o600);
  try {
    const central: Buffer[] = [];
    let written = 0;
    for (const position of positions) {
      const entry = index.entries.entry(position);
      const data = await readAt(input, await dataOffset(input, entry), entry.compressedSize);
      // The data descriptor flag (bit 3) is cleared: the sizes and CRC are in the header.
      const flags = entry.flags & ~0x0008;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(LOCAL, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(entry.method, 8);
      local.writeUInt16LE(entry.time, 10);
      local.writeUInt16LE(entry.date, 12);
      local.writeUInt32LE(entry.crc, 14);
      local.writeUInt32LE(entry.compressedSize, 18);
      local.writeUInt32LE(entry.size, 22);
      local.writeUInt16LE(entry.name.length, 26);
      local.writeUInt16LE(0, 28);
      await output.write(Buffer.concat([local, entry.name, data]));
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(flags, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressedSize, 20);
      header.writeUInt32LE(entry.size, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt32LE(written, 42);
      central.push(header, entry.name);
      written += 30 + entry.name.length + data.length;
      if (written > 0xfffffff0) throw new Error("zip: subset too large");
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(EOCD, 0);
    end.writeUInt16LE(positions.length, 8);
    end.writeUInt16LE(positions.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(written, 16);
    await output.write(Buffer.concat([directory, end]));
  } finally {
    await input.close();
    await output.close();
  }
  await rename(temp, dest).catch(async (error: unknown) => {
    await rm(temp, { force: true });
    throw error;
  });
}

/** Indexes of the snapshots in use, by SHA-256: built once each, the newest few kept. */
export class SubsetIndexes {
  private readonly indexes = new Map<string, Promise<SnapshotIndex>>();
  private readonly keep: number;
  private readonly minBytes: number;

  constructor(options: { keep?: number; minBytes?: number } = {}) {
    this.keep = options.keep ?? 4;
    this.minBytes = options.minBytes ?? SUBSET_MIN_BYTES;
  }

  /** Whether a database is large enough for a subset to be worth it. */
  async wants(path: string): Promise<boolean> {
    return (await stat(path)).size >= this.minBytes;
  }

  /** The index of the snapshot `sha256` (its file at `path`), built on first use. */
  get(sha256: string, path: string): Promise<SnapshotIndex> {
    let index = this.indexes.get(sha256);
    if (!index) {
      index = indexSnapshot(path);
      index.catch(() => this.indexes.delete(sha256));
      this.indexes.set(sha256, index);
      while (this.indexes.size > this.keep) this.indexes.delete(this.indexes.keys().next().value!);
    } else {
      // Most recently used last.
      this.indexes.delete(sha256);
      this.indexes.set(sha256, index);
    }
    return index;
  }
}
