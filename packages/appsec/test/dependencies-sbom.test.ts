import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPSEC_LATEST_SCHEMA_VERSION,
  APPSEC_MIGRATIONS,
  AppsecDisabledError,
  documentForMatching,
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
import { API_ROOT, bomRefOf, PROJECT, PROJECT_WITH_ROOTS, SERVER_CRATE, sbomResult, syftDocument, type FixtureComponent } from "./dependencies-fixtures.js";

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
    expect(SBOM_NORMALISATION).toBe(2);
    expect(hashOf(PROJECT)).toBe("c065024290df2e8a49b09b82b161185221e1b75696120db250249e6aeaeb6844");
    expect(hashOf(PROJECT_WITH_ROOTS)).toBe("107e775c2b77def26c4fba704073b3bedc52e59931b5ec584e8eb77109f1d487");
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

describe("the repository's own packages", () => {
  it("are kept as components, marked, and not counted as unmatchable even without a purl", () => {
    const sbom = normaliseSbom(syftDocument(PROJECT_WITH_ROOTS));
    expect(sbom.components.map((component) => [component.name, component.project])).toEqual(
      expect.arrayContaining([
        ["api", true],
        ["server", true],
        ["lodash", false],
        ["smallvec", false],
      ]),
    );
    expect(sbom.components).toHaveLength(4);
    expect(sbom.projectCount).toBe(2);
    // The path crate has no purl, but it is the repository's own code, not a package gitlib failed to identify.
    expect(sbom.unmatchableCount).toBe(0);
  });

  it("change the hash when marked, but not with the runner's wording of why", () => {
    const unmarked = PROJECT_WITH_ROOTS.map(({ project: _project, ...component }) => component);
    expect(hashOf(unmarked)).not.toBe(hashOf(PROJECT_WITH_ROOTS));
    const reworded = PROJECT_WITH_ROOTS.map((component) => (component.project ? { ...component, project: "other words" } : component));
    expect(hashOf(reworded)).toBe(hashOf(PROJECT_WITH_ROOTS));
    expect(hashOf(PROJECT_WITH_ROOTS, 2)).toBe(hashOf(PROJECT_WITH_ROOTS, 1));
  });

  it("are stored with the SBOM and read back", () => {
    const stored = storeSbom(db, sbomResult(syftDocument(PROJECT_WITH_ROOTS)));
    expect(stored).toMatchObject({ componentCount: 4, unmatchableCount: 0, projectCount: 2 });
    expect(getSbom(db, stored.sha256)).toMatchObject({ normalisation: 2, projectCount: 2, unmatchableCount: 0 });
    const components = getSbomComponents(db, stored.sha256);
    expect(components.filter((component) => component.project).map((component) => component.name).sort()).toEqual(["api", "server"]);
    expect(db.listRuns({ kind: "scan" })[0]?.detail).toMatchObject({ components: 4, unmatchable: 0, projects: 2 });
  });

  it("are left out of the document a match run sends, with the dependency graph's references to them", () => {
    const document = syftDocument(PROJECT_WITH_ROOTS);
    const { document: sent, projectCount } = documentForMatching(document);
    expect(projectCount).toBe(2);
    expect((sent.components as { name: string }[]).map((component) => component.name)).toEqual(["lodash", "smallvec"]);
    expect(document.dependencies).toEqual([{ ref: bomRefOf(API_ROOT), dependsOn: [bomRefOf({ name: "lodash", purl: "pkg:npm/lodash@4.17.20" })] }]);
    expect(sent.dependencies).toEqual([]);
    // The stored document is not changed, and the rest of it goes as it was.
    expect((document.components as unknown[]).length).toBe(4);
    expect(sent.metadata).toEqual(document.metadata);
    expect(sent.serialNumber).toBe(document.serialNumber);
  });

  it("give up their place to their nested components, and an SBOM without any is sent as it is", () => {
    const nested: FixtureComponent[] = [{ ...SERVER_CRATE, components: [{ name: "vendored", version: "2.0", purl: "pkg:cargo/vendored@2.0" }] }];
    const kept = documentForMatching(syftDocument(nested)).document.components as { name: string; components?: unknown }[];
    expect(kept.map((component) => component.name)).toEqual(["vendored"]);
    const plain = syftDocument(PROJECT);
    expect(documentForMatching(plain)).toEqual({ document: plain, projectCount: 0 });
    expect(documentForMatching(plain).document).toBe(plain);
  });

  it("read as ordinary packages in SBOMs stored before the mark existed", () => {
    const old = new AppsecFixture();
    try {
      const v5 = old.open(APPSEC_MIGRATIONS.filter((migration) => migration.version <= 5));
      const sbom = normaliseSbom(syftDocument(PROJECT));
      const lodash = sbom.components.find((component) => component.name === "lodash")!;
      v5.record({ kind: "scan", actor: "scanner:syft", source: "syft 1.57.2" }, (facts) => {
        facts.insert("sboms", {
          sha256: sbom.sha256,
          normalisation: 1,
          format: "cyclonedx-json",
          spec_version: "1.6",
          generator: "syft",
          generator_version: "1.57.2",
          component_count: 1,
          unmatchable_count: 0,
          skipped_count: 0,
          document: JSON.stringify(sbom.document),
        });
        facts.insert("sbom_components", {
          sbom_sha256: sbom.sha256,
          position: 0,
          component_type: "library",
          purl: lodash.purl,
          package: lodash.package,
          package_version: lodash.packageVersion,
          ecosystem: "npm",
          raw_purl: null,
          name: "lodash",
          version: "4.17.20",
          hashes: "[]",
          locations: JSON.stringify(lodash.locations),
          licenses: "[]",
        });
      });
      const upgraded = old.open(APPSEC_MIGRATIONS);
      expect(upgraded.schemaVersion()).toBe(APPSEC_LATEST_SCHEMA_VERSION);
      expect(getSbom(upgraded, sbom.sha256)).toMatchObject({ normalisation: 1, projectCount: 0 });
      expect(getSbomComponents(upgraded, sbom.sha256)).toEqual([expect.objectContaining({ name: "lodash", project: false })]);
      expect(old.raw((raw) => raw.prepare("SELECT project FROM sbom_components_current").all())).toEqual([{ project: 0 }]);
      expect(old.raw((raw) => raw.prepare("SELECT project_count FROM sboms_current").all())).toEqual([{ project_count: 0 }]);
    } finally {
      old.cleanup();
    }
  });

  it("are checked by the schema", () => {
    const { sha256 } = storeSbom(db, sbomResult(syftDocument(PROJECT_WITH_ROOTS)));
    const insert = (values: Record<string, unknown>) =>
      db.record({ kind: "scan", actor: "scanner:syft", source: "test" }, (facts) =>
        facts.insert("sbom_components", {
          sbom_sha256: sha256,
          position: 99,
          component_type: "library",
          name: "x",
          hashes: "[]",
          locations: "[]",
          licenses: "[]",
          ...values,
        }),
      );
    expect(() => insert({ project: 2 })).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.record({ kind: "scan", actor: "scanner:syft", source: "test" }, (facts) =>
        facts.insert("sboms", {
          sha256: "f".repeat(64),
          normalisation: 2,
          format: "cyclonedx-json",
          generator: "syft",
          generator_version: "1",
          component_count: 2,
          unmatchable_count: 1,
          project_count: 2,
          skipped_count: 0,
          document: "{}",
        }),
      ),
    ).toThrow(/CHECK constraint failed/);
  });
});

describe("storeSbom", () => {
  it("stores an SBOM once per content hash and returns the hash", () => {
    const first = storeSbom(db, sbomResult(syftDocument(PROJECT, 1), "sbom-1"));
    expect(first).toEqual({ sha256: hashOf(PROJECT), stored: true, componentCount: 4, unmatchableCount: 1, projectCount: 0, skippedCount: 2 });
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
      normalisation: 2,
      format: "cyclonedx-json",
      specVersion: "1.6",
      generator: { name: "syft", version: "1.57.2" },
      componentCount: 4,
      unmatchableCount: 1,
      projectCount: 0,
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
