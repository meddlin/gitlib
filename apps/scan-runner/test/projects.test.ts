import { describe, expect, it } from "vitest";
import { PROJECT_PROPERTY } from "../src/contract.js";
import { findProjectPackages, gemfileLockPathSpecs, markProjectComponents, packageIdOfBomRef, packageLockLocals } from "../src/projects.js";
import { CYCLONEDX_COMPONENTS, SYFT_ARTIFACTS, TREE_FILES } from "./fixtures/syft-projects.js";

const readFixture = async (path: string) => TREE_FILES[path] ?? null;

/** `purl (or name@version) at location`, for the artifacts in `ids`. */
function described(ids: Iterable<string>): string[] {
  const byId = new Map(SYFT_ARTIFACTS.map((artifact) => [artifact.id as string, artifact]));
  return [...ids]
    .map((id) => {
      const artifact = byId.get(id)!;
      const locations = artifact.locations as { path: string }[];
      return `${(artifact.purl as string) || `${artifact.name as string}@${artifact.version as string}`} at ${locations[0]!.path}`;
    })
    .sort();
}

const document = () => ({ bomFormat: "CycloneDX" as const, specVersion: "1.6", components: structuredClone(CYCLONEDX_COMPONENTS) });

describe("findProjectPackages, on Syft 1.57.2's output", () => {
  it("finds each lockfile's and manifest's own project, workspace members and local directories", async () => {
    const found = await findProjectPackages({ artifacts: SYFT_ARTIFACTS }, readFixture);
    expect(described(found.keys())).toEqual([
      "pkg:composer/acme/util@dev-main at /php/composer.lock",
      "pkg:gem/mygem@0.5.0 at /ruby/mygem/Gemfile.lock",
      "pkg:gem/mygem@0.5.0 at /ruby/mygem/mygem.gemspec",
      "pkg:maven/com.example/svc@1.0.0 at /java/svc/pom.xml",
      "pkg:npm/acme-monorepo@1.0.0 at /npm-edge/package-lock.json",
      "pkg:npm/api@1.0.0 at /services/api/package-lock.json",
      "pkg:npm/app at /npm-edge/package-lock.json",
      "pkg:npm/app@0.1.0 at /npm-edge/package-lock.json",
      "pkg:npm/berry-root@0.0.0-use.local at /berry/yarn.lock",
      "pkg:npm/berry-web@0.0.0-use.local at /berry/yarn.lock",
      "pkg:npm/monorepo@0.0.0 at /mono/package-lock.json",
      "pkg:npm/shared at /npm-edge/package-lock.json",
      "pkg:npm/shared@0.0.1 at /npm-edge/package-lock.json",
      "pkg:npm/web at /mono/package-lock.json",
      "pkg:npm/web at /npm-edge/package-lock.json",
      "pkg:npm/web@2.3.4 at /mono/package-lock.json",
      "pkg:npm/web@2.3.4 at /npm-edge/package-lock.json",
      "pkg:nuget/App@1.0.0 at /dotnet/App/bin/App.deps.json",
      "pkg:pypi/core@0.1.0 at /poetry/poetry.lock",
      "pkg:pypi/lib@0.2.0 at /uv-edge/uv.lock",
      "pkg:pypi/svc@1.0.0 at /uv-edge/uv.lock",
      "server@0.1.0 at /rust/server/Cargo.lock",
    ]);
  });

  it("leaves alone the dependencies that look like a project to a simpler rule", async () => {
    const found = await findProjectPackages({ artifacts: SYFT_ARTIFACTS }, readFixture);
    const ordinary = described(SYFT_ARTIFACTS.map((artifact) => artifact.id as string).filter((id) => !found.has(id)));
    expect(ordinary).toEqual(
      expect.arrayContaining([
        // In the bundle of a registry package: no `resolved` and no `integrity`, like the root, but under node_modules/.
        "pkg:npm/inner@3.0.0 at /npm-edge/package-lock.json",
        // A git dependency (no integrity) and a registry one whose `resolved` npm left out.
        "pkg:npm/gitdep@1.2.3 at /npm-edge/package-lock.json",
        "pkg:npm/omitted@1.0.0 at /npm-edge/package-lock.json",
        // An installed gem's spec, and a vendored gem that no Gemfile.lock builds from its directory.
        "pkg:gem/rack@2.0.1 at /rubyvendor/vendor/bundle/ruby/3.2.0/specifications/rack-2.0.1.gemspec",
        "pkg:gem/forked@1.0.0 at /rubyvendor/vendor/gems/forked/forked.gemspec",
        // A wheel file and a git source in uv.lock.
        "pkg:pypi/localwheel@1.0.0 at /uv-edge/uv.lock",
        "pkg:pypi/gitpkg@0.5.0 at /uv-edge/uv.lock",
        "pkg:maven/org.apache.commons/commons-text@1.9 at /java/svc/pom.xml",
        "pkg:nuget/Newtonsoft.Json@12.0.1 at /dotnet/App/bin/App.deps.json",
        "pkg:cargo/smallvec@1.6.0 at /rust/server/Cargo.lock",
        "pkg:composer/monolog/monolog@1.0.0 at /php/composer.lock",
      ]),
    );
    expect(ordinary).toHaveLength(SYFT_ARTIFACTS.length - found.size);
  });

  it("says why for each", async () => {
    const found = await findProjectPackages({ artifacts: SYFT_ARTIFACTS }, readFixture);
    const why = (purl: string, path: string) =>
      found.get(SYFT_ARTIFACTS.find((a) => a.purl === purl && (a.locations as { path: string }[])[0]!.path === path)!.id as string);
    expect(why("pkg:npm/api@1.0.0", "/services/api/package-lock.json")).toBe("package-lock.json: the root project, a workspace or a local directory");
    expect(why("pkg:npm/web", "/mono/package-lock.json")).toBe("package-lock.json: a link to a local directory");
    expect(why("pkg:npm/berry-root@0.0.0-use.local", "/berry/yarn.lock")).toBe("yarn.lock: a workspace: resolution");
    expect(why("pkg:pypi/svc@1.0.0", "/uv-edge/uv.lock")).toBe("uv.lock: built from a local directory");
    expect(why("pkg:maven/com.example/svc@1.0.0", "/java/svc/pom.xml")).toBe("pom.xml: the pom's own project");
    expect(why("pkg:gem/mygem@0.5.0", "/ruby/mygem/mygem.gemspec")).toBe("gemspec: built by a Gemfile.lock PATH section");
  });

  it("keeps a package-lock.json's packages ordinary when the lockfile cannot be read", async () => {
    const found = await findProjectPackages({ artifacts: SYFT_ARTIFACTS }, async () => null);
    const projects = described(found.keys());
    expect(projects.some((entry) => entry.includes("package-lock.json") || entry.includes("Gemfile.lock") || entry.includes(".gemspec"))).toBe(false);
    // Rules that need no file still apply.
    expect(projects).toContain("pkg:nuget/App@1.0.0 at /dotnet/App/bin/App.deps.json");
  });

  it("reads each lockfile once", async () => {
    const reads: string[] = [];
    await findProjectPackages({ artifacts: SYFT_ARTIFACTS }, async (path) => {
      reads.push(path);
      return TREE_FILES[path] ?? null;
    });
    expect(reads.sort()).toEqual(Object.keys(TREE_FILES).sort());
  });

  it("finds nothing in output it cannot read", async () => {
    expect((await findProjectPackages(null, readFixture)).size).toBe(0);
    expect((await findProjectPackages({ artifacts: "no" }, readFixture)).size).toBe(0);
    expect((await findProjectPackages({ artifacts: [{ name: "no id" }, 7] }, readFixture)).size).toBe(0);
  });
});

describe("packageLockLocals", () => {
  it("takes the root, directories of the tree and links, not packages under node_modules", () => {
    const locals = packageLockLocals(TREE_FILES["/npm-edge/package-lock.json"]!);
    expect([...locals.local].map((key) => key.replace("\u0000", "@")).sort()).toEqual(["acme-monorepo@1.0.0", "app@0.1.0", "shared@0.0.1", "web@2.3.4"]);
    expect([...locals.links].map((key) => key.replace("\u0000", " -> ")).sort()).toEqual(["app -> packages/app", "shared -> libs/shared", "web -> packages/web"]);
  });

  it("names a directory entry without a name as Syft does, and a root without a version matches Syft's UNKNOWN", () => {
    const lock = JSON.stringify({ name: "root", lockfileVersion: 3, packages: { "": { name: "root" }, "tools/gen": { version: "1.0.0" } } });
    expect([...packageLockLocals(lock).local].sort()).toEqual(["root\u0000", "tools/gen\u00001.0.0"]);
  });

  it("finds nothing in a v1 lockfile (Syft lists no root for it) or in text that is not a lockfile", () => {
    expect(packageLockLocals(JSON.stringify({ name: "legacy", version: "3.1.0", lockfileVersion: 1, dependencies: {} })).local.size).toBe(0);
    expect(packageLockLocals("not json").local.size).toBe(0);
  });
});

describe("gemfileLockPathSpecs", () => {
  it("lists the specs of PATH sections with their remote, not their dependencies or other sections", () => {
    expect(gemfileLockPathSpecs(TREE_FILES["/ruby/mygem/Gemfile.lock"]!)).toEqual([{ name: "mygem", version: "0.5.0", remote: "." }]);
    const two = "PATH\n  remote: engines/billing\n  specs:\n    billing (0.1.0)\n\nGIT\n  remote: https://github.com/o/r.git\n  specs:\n    r (1.0)\n\nPATH\r\n  remote: .\r\n  specs:\r\n    app (2.0.0)\r\n      rails (>= 7)\r\n";
    expect(gemfileLockPathSpecs(two)).toEqual([
      { name: "billing", version: "0.1.0", remote: "engines/billing" },
      { name: "app", version: "2.0.0", remote: "." },
    ]);
  });
});

describe("markProjectComponents", () => {
  it("marks the CycloneDX components of the same run, purl or not, with the evidence", async () => {
    const found = await findProjectPackages({ artifacts: SYFT_ARTIFACTS }, readFixture);
    const bom = document();
    expect(markProjectComponents(bom, found)).toBe(found.size);
    const marked = (bom.components as Record<string, unknown>[]).filter((component) =>
      (component.properties as { name: string }[]).some((property) => property.name === PROJECT_PROPERTY),
    );
    expect(marked).toHaveLength(found.size);
    // A path crate has no purl, so its bom-ref is the bare package id.
    const crate = marked.find((component) => component.name === "server")!;
    expect(crate.purl).toBeUndefined();
    expect(crate.properties).toContainEqual({ name: PROJECT_PROPERTY, value: "Cargo.lock: a path crate, with no source" });
    expect(marked.find((component) => component.purl === "pkg:npm/api@1.0.0")!.properties).toContainEqual({
      name: PROJECT_PROPERTY,
      value: "package-lock.json: the root project, a workspace or a local directory",
    });
  });

  it("marks nested components, and a component only once", () => {
    const bom = {
      bomFormat: "CycloneDX" as const,
      components: [{ "bom-ref": "pkg:npm/outer@1?package-id=aaa", name: "outer", components: [{ "bom-ref": "bbb", name: "inner" }] }],
    };
    const projects = new Map([
      ["aaa", "x"],
      ["bbb", "y"],
    ]);
    expect(markProjectComponents(bom, projects)).toBe(2);
    expect(markProjectComponents(bom, projects)).toBe(0);
    expect(bom.components[0]).toMatchObject({ properties: [{ name: PROJECT_PROPERTY, value: "x" }], components: [{ properties: [{ name: PROJECT_PROPERTY, value: "y" }] }] });
  });
});

describe("packageIdOfBomRef", () => {
  it("reads Syft's package id from a bom-ref with or without a purl", () => {
    expect(packageIdOfBomRef("pkg:npm/api@1.0.0?package-id=f778da1291c6876d")).toBe("f778da1291c6876d");
    expect(packageIdOfBomRef("pkg:deb/debian/libc6@2.36?arch=amd64&package-id=0123abcd")).toBe("0123abcd");
    expect(packageIdOfBomRef("86f3d08674e3ab0f")).toBe("86f3d08674e3ab0f");
  });
});
