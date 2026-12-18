import { link, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { packageNamesInSbom } from "../src/ecosystems.js";
import { entriesFor, indexSnapshot, looseName, SubsetIndexes, writeSubset } from "../src/osv-subset.js";
import { cleanTemps, makeZip, tempDir, type ZipFixtureEntry as Entry } from "./helpers.js";

afterEach(cleanTemps);

/** Every entry of a zip, by name, read with its own directory (a check that the subset is a well-formed zip). */
function readZip(zip: Buffer): Map<string, string> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    const text = method === 8 ? inflateRawSync(data) : data;
    expect(crc32(text)).toBe(crc);
    out.set(name, text.toString("utf8"));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return out;
}

const advisory = (id: string, ...names: string[]) => JSON.stringify({ id, affected: names.map((name) => ({ package: { ecosystem: "npm", name } })) });

const ENTRIES: Entry[] = [
  { name: "GHSA-lodash.json", text: advisory("GHSA-lodash", "lodash") },
  { name: "GHSA-babel.json", text: advisory("GHSA-babel", "@babel/core", "@babel/traverse"), method: 0 },
  { name: "MAL-evil.json", text: advisory("MAL-evil", "evil-package") },
  { name: "GHSA-other.json", text: advisory("GHSA-other", "left-pad") },
  { name: "broken.json", text: "{ not json" },
  { name: "GHSA-none.json", text: JSON.stringify({ id: "GHSA-none", affected: [] }) },
];

describe("OSV database subsets", () => {
  it("compare names loosely: last segment, any case, and -, _ and . alike", () => {
    expect(looseName("@babel/core")).toBe("core");
    expect(looseName("org.example:Core")).toBe("core");
    expect(looseName("Jinja2")).toBe("jinja2");
    expect(looseName("zope.interface")).toBe(looseName("zope_interface"));
    expect(looseName("github.com/acme/widget")).toBe("widget");
  });

  for (const zip64 of [false, true]) {
    it(`keep only the advisories naming the SBOM's packages, copied byte for byte${zip64 ? " (Zip64)" : ""}`, async () => {
      const dir = await tempDir("subset");
      const source = join(dir, "all.zip");
      await writeFile(source, makeZip(ENTRIES, { zip64 }));
      const index = await indexSnapshot(source);
      expect(index.entries.length).toBe(ENTRIES.length);

      // Unreadable records and records naming no package are always kept: leaving one out could hide a finding.
      const positions = entriesFor(index, ["lodash", "core", "unknown"]);
      const dest = join(dir, "subset.zip");
      await writeSubset(source, index, positions, dest);
      const subset = readZip(await readFile(dest));
      expect([...subset.keys()].sort()).toEqual(["GHSA-babel.json", "GHSA-lodash.json", "GHSA-none.json", "broken.json"]);
      for (const entry of ENTRIES.filter((each) => subset.has(each.name))) expect(subset.get(entry.name)).toBe(entry.text);
    });
  }

  it("never write through a link to the snapshot: the run's link is replaced", async () => {
    const dir = await tempDir("subset");
    const blob = join(dir, "blob.zip");
    const bytes = makeZip(ENTRIES);
    await writeFile(blob, bytes);
    const run = join(dir, "all.zip");
    await link(blob, run);
    const index = await indexSnapshot(run);
    await writeSubset(run, index, entriesFor(index, ["left-pad"]), run);
    expect(await readFile(blob)).toEqual(bytes);
    expect([...readZip(await readFile(run)).keys()].sort()).toEqual(["GHSA-none.json", "GHSA-other.json", "broken.json"]);
  });

  it("index each snapshot once, and only databases at least as large as asked", async () => {
    const dir = await tempDir("subset");
    const source = join(dir, "all.zip");
    await writeFile(source, makeZip(ENTRIES));
    const indexes = new SubsetIndexes({ minBytes: 1 });
    expect(await indexes.get("a".repeat(64), source)).toBe(await indexes.get("a".repeat(64), source));
    expect(await indexes.wants(source)).toBe(true);
    expect(await new SubsetIndexes().wants(source)).toBe(false);
  });

  it("take an SBOM's package names by ecosystem, from purls and component names", () => {
    const names = packageNamesInSbom({
      components: [
        { type: "library", name: "core", purl: "pkg:npm/%40babel/core@7.0.0" },
        { type: "library", name: "Jinja2", purl: "pkg:pypi/jinja2@2.10" },
        { type: "library", name: "parent", purl: "pkg:npm/parent@1.0.0", components: [{ type: "library", name: "child", purl: "pkg:npm/child@1.0.0" }] },
        { type: "file", name: "/package-lock.json" },
      ],
    });
    expect([...names.get("npm")!].sort()).toEqual(["child", "core", "parent"]);
    expect([...names.get("PyPI")!].sort()).toEqual(["Jinja2", "jinja2"]);
  });
});
