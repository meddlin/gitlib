import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPSEC_MIGRATIONS,
  AppsecDisabledError,
  getSbom,
  getSbomComponents,
  getSbomDocument,
  listSboms,
  normaliseSbom,
  SBOM_NORMALISATION,
  storeSbom,
  type AppsecDatabase,
} from "../src/index.js";
import { AppsecFixture } from "./db-fixture.js";
import { PROJECT, sbomResult, syftDocument, type FixtureComponent } from "./dependencies-fixtures.js";

let fx: AppsecFixture;
let db: AppsecDatabase;
beforeEach(() => {
  fx = new AppsecFixture();
  db = fx.open(APPSEC_MIGRATIONS);
});
afterEach(() => fx.cleanup());

const hashOf = (components: FixtureComponent[], run = 1) => normaliseSbom(syftDocument(components, run)).sha256;

describe("normaliseSbom", () => {
  it("gives two Syft runs over the same tree one hash, whatever their serial numbers, timestamps, bom-refs and order", () => {
    const first = syftDocument(PROJECT, 1);
    const second = syftDocument(PROJECT, 2);
    expect(first.serialNumber).not.toBe(second.serialNumber);
    expect(JSON.stringify(first.components)).not.toBe(JSON.stringify(second.components));
    expect(normaliseSbom(first).sha256).toBe(normaliseSbom(second).sha256);
  });

  it("keeps the hash of a known document, so stored SBOMs keep matching new scans of the same content", () => {
    // If this changes, the normalisation changed: bump SBOM_NORMALISATION in the same change.
    expect(SBOM_NORMALISATION).toBe(1);
    expect(hashOf(PROJECT)).toBe("70e1a07456679097a4b909dca61a1a09e0fc28c882742466c2152b7a5f9f91aa");
  });

  it("skips operating-system and file components and records components without a purl as unmatchable", () => {
    const sbom = normaliseSbom(syftDocument(PROJECT));
    expect(sbom.skippedCount).toBe(2);
    expect(sbom.components.map((component) => component.name).sort()).toEqual(["@babel/core", "left-pad", "lodash", "vendored-lib"]);
    expect(sbom.unmatchableCount).toBe(1);
    expect(sbom.components.find((component) => component.name === "vendored-lib")).toMatchObject({
      purl: null,
      package: null,
      packageVersion: null,
      version: "0.1",
      hashes: [{ alg: "SHA-256", content: "ab".repeat(32) }],
      locations: ["/vendor/lib.so"],
    });
  });

  it("normalises purls before hashing", () => {
    const spelled = (purl: string): FixtureComponent[] => [{ name: "@babel/core", version: "7.0.0", purl, locations: ["/package-lock.json"] }];
    expect(hashOf(spelled("pkg:npm/%40Babel/Core@7.0.0"))).toBe(hashOf(spelled("pkg:npm/@babel/core@7.0.0")));
    const qualified = (purl: string): FixtureComponent[] => [{ name: "libc6", version: "2.36-9", purl }];
    expect(hashOf(qualified("pkg:deb/debian/libc6@2.36-9?distro=debian-12&arch=amd64"))).toBe(
      hashOf(qualified("pkg:deb/debian/libc6@2.36-9?arch=amd64&distro=debian-12")),
    );
    expect(normaliseSbom(syftDocument(spelled("pkg:npm/@babel/core@7.0.0"))).components[0]).toMatchObject({
      purl: "pkg:npm/%40babel/core@7.0.0",
      package: "pkg:npm/%40babel/core",
      packageVersion: "pkg:npm/%40babel/core@7.0.0",
      ecosystem: "npm",
    });
  });

  it("gives a different hash when a version, a manifest or a licence differs", () => {
    const base = hashOf(PROJECT);
    const changed = (change: (component: FixtureComponent) => FixtureComponent) =>
      hashOf(PROJECT.map((component) => (component.name === "lodash" ? change(component) : component)));
    expect(changed((c) => ({ ...c, version: "4.17.21", purl: "pkg:npm/lodash@4.17.21" }))).not.toBe(base);
    expect(changed((c) => ({ ...c, locations: ["/web/package-lock.json"] }))).not.toBe(base);
    expect(changed((c) => ({ ...c, licenses: ["Apache-2.0"] }))).not.toBe(base);
    // Not packages: a different OS or file list leaves the package list, and the hash, as it was.
    expect(hashOf(PROJECT.filter((component) => component.type !== "file"))).toBe(base);
  });

  it("includes nested components", () => {
    const nested: FixtureComponent[] = [
      { name: "app", version: "1.0", purl: "pkg:npm/app@1.0", components: [{ name: "inner", version: "2.0", purl: "pkg:npm/inner@2.0" }] },
    ];
    expect(normaliseSbom(syftDocument(nested)).components.map((component) => component.purl)).toEqual(["pkg:npm/app@1.0", "pkg:npm/inner@2.0"]);
  });

  it("keeps an unreadable purl as the component's raw purl, unmatchable", () => {
    const sbom = normaliseSbom(syftDocument([{ name: "odd", version: "1", purl: "pkg:" }]));
    expect(sbom.components[0]).toMatchObject({ purl: null, rawPurl: "pkg:", name: "odd" });
    expect(sbom.unmatchableCount).toBe(1);
  });
});

describe("storeSbom", () => {
  it("stores an SBOM once per content hash and returns the hash", () => {
    const first = storeSbom(db, sbomResult(syftDocument(PROJECT, 1), "sbom-1"));
    expect(first).toEqual({ sha256: hashOf(PROJECT), stored: true, componentCount: 4, unmatchableCount: 1, skippedCount: 2 });
    const runs = db.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "scan", actor: "scanner:syft", source: "syft 1.57.2", outcome: "ok" });

    // The same dependencies from another run of Syft: nothing is written, not even a recording.
    const second = storeSbom(db, sbomResult(syftDocument(PROJECT, 2), "sbom-2"));
    expect(second).toEqual({ ...first, stored: false });
    expect(db.listRuns()).toHaveLength(1);
    expect(listSboms(db).map((sbom) => sbom.sha256)).toEqual([first.sha256]);
  });

  it("keeps the first document for export and the normalised components in order", () => {
    const { sha256 } = storeSbom(db, sbomResult(syftDocument(PROJECT, 1)));
    expect(getSbomDocument(db, sha256)?.serialNumber).toBe("urn:uuid:00000000-0000-4000-8000-000000000001");
    expect(getSbom(db, sha256)).toMatchObject({
      sha256,
      normalisation: 1,
      format: "cyclonedx-json",
      specVersion: "1.6",
      generator: { name: "syft", version: "1.57.2" },
      componentCount: 4,
      unmatchableCount: 1,
      skippedCount: 2,
    });
    const components = getSbomComponents(db, sha256);
    expect(components.map((component) => component.position)).toEqual([0, 1, 2, 3]);
    expect(components.find((component) => component.name === "lodash")).toMatchObject({
      type: "library",
      purl: "pkg:npm/lodash@4.17.20",
      package: "pkg:npm/lodash",
      ecosystem: "npm",
      locations: ["/package-lock.json"],
      licenses: ["MIT"],
    });
  });

  it("never stores credentials that sat in the document's URLs", () => {
    const document = syftDocument([
      { name: "private-lib", version: "1.0.0", purl: "pkg:npm/private-lib@1.0.0?download_url=https%3A%2F%2Fci%3Anpm_s3cr3t%40registry.example.com%2Fp.tgz" },
    ]);
    (document.components as Record<string, unknown>[])[0]!.externalReferences = [{ type: "distribution", url: "https://deploy:ghp_t0ken@github.com/o/r.git" }];
    const { sha256 } = storeSbom(db, sbomResult(document));
    const stored = fx.raw((raw) =>
      JSON.stringify([raw.prepare("SELECT * FROM sboms").all(), raw.prepare("SELECT * FROM sbom_components").all(), raw.prepare("SELECT * FROM recordings").all()]),
    );
    expect(stored).not.toContain("npm_s3cr3t");
    expect(stored).not.toContain("ghp_t0ken");
    expect(JSON.stringify(getSbomDocument(db, sha256))).toContain("https://redacted@github.com/o/r.git");
  });

  it("reads SBOMs as of a time", () => {
    fx.clock.set("2026-12-10T09:00:00.000Z");
    const { sha256 } = storeSbom(db, sbomResult(syftDocument(PROJECT)));
    expect(getSbom(db, sha256, { asOf: "2026-12-09T00:00:00.000Z" })).toBeNull();
    expect(getSbomComponents(db, sha256, { asOf: "2026-12-09T00:00:00.000Z" })).toEqual([]);
    expect(getSbom(db, sha256, { asOf: "2026-12-10T09:00:00.000Z" })?.recordedAt).toBe("2026-12-10T09:00:00.000Z");
    expect(listSboms(db, { asOf: "2026-12-09T00:00:00.000Z" })).toEqual([]);
  });

  it("keeps the new tables append-only", () => {
    storeSbom(db, sbomResult(syftDocument(PROJECT)));
    expect(() => fx.raw((raw) => raw.exec("UPDATE sboms SET generator = 'other'"))).toThrow(/sboms is append-only/);
    expect(() => fx.raw((raw) => raw.exec("DELETE FROM sbom_components"))).toThrow(/sbom_components is append-only/);
  });

  it("does nothing while appsec is off", () => {
    fx.setEnabled(false);
    expect(() => storeSbom(db, sbomResult(syftDocument(PROJECT)))).toThrow(AppsecDisabledError);
    fx.setEnabled(true);
    expect(listSboms(db)).toEqual([]);
  });
});
