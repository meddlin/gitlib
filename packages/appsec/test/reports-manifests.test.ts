import { describe, expect, it } from "vitest";
import { manifestHasPackage, manifestKind, type ManifestPackage } from "../src/index.js";

const lodash: ManifestPackage = { ecosystem: "npm", name: "lodash", version: "4.17.20" };
const babel: ManifestPackage = { ecosystem: "npm", name: "@babel/core", version: "7.0.0" };

/** Whether each package is listed, in order. */
const listed = (path: string, text: string, ...pkgs: ManifestPackage[]) => pkgs.map((pkg) => manifestHasPackage(path, text, pkg));

describe("reading a manifest for a package version", () => {
  it("knows the kinds of file Syft reads lockfiles from, and has no reader for the rest", () => {
    expect(manifestKind("/package-lock.json")).toBe("package-lock");
    expect(manifestKind("apps/web/yarn.lock")).toBe("yarn-lock");
    expect(manifestKind("requirements-dev.txt")).toBe("requirements");
    expect(manifestKind("/srv/Cargo.lock")).toBe("cargo-lock");
    expect(manifestKind("pom.xml")).toBeNull();
    expect(manifestHasPackage("/pom.xml", "<project/>", lodash)).toBeNull();
  });

  it("reads package-lock.json v2/v3 packages and v1 nested dependencies, by name and version, not by the version text alone", () => {
    const v3 = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app", version: "4.17.20" },
        "node_modules/lodash": { version: "4.17.20" },
        "node_modules/a/node_modules/@babel/core": { version: "7.0.0" },
        "node_modules/other": { version: "4.17.21" },
      },
    });
    expect(listed("/package-lock.json", v3, lodash, babel, { ...lodash, version: "4.17.21" })).toEqual([true, true, false]);
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", dependencies: { lodash: { version: "4.17.20" } } } } });
    expect(listed("/npm-shrinkwrap.json", v1, lodash, babel)).toEqual([true, false]);
    // A version that is only another package's is not this package's.
    expect(manifestHasPackage("/package-lock.json", JSON.stringify({ packages: { "node_modules/left-pad": { version: "4.17.20" } } }), lodash)).toBe(false);
    expect(manifestHasPackage("/package-lock.json", "not json", lodash)).toBe(false);
  });

  it("reads yarn.lock, classic and Berry", () => {
    const classic = [
      "# yarn lockfile v1",
      "",
      'lodash@^4.17.0, lodash@^4.17.19:',
      '  version "4.17.20"',
      '  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz"',
      "",
      '"@babel/core@^7.0.0":',
      '  version "7.0.1"',
    ].join("\n");
    expect(listed("yarn.lock", classic, lodash, babel, { ...babel, version: "7.0.1" })).toEqual([true, false, true]);
    const berry = ['"lodash@npm:^4.17.0":', "  version: 4.17.20", "  resolution: \"lodash@npm:4.17.20\"", "", '"@babel/core@npm:^7.0.0":', "  version: 7.0.0"].join("\n");
    expect(listed("yarn.lock", berry, lodash, babel)).toEqual([true, true]);
  });

  it("reads pnpm-lock.yaml keys of v5, v6 and v9, with peers", () => {
    const v5 = ["lockfileVersion: 5.4", "packages:", "  /lodash/4.17.20:", "    resolution: {integrity: sha512-x}", "  /@babel/core/7.0.0_react@18.0.0:", "    dev: true"].join("\n");
    expect(listed("pnpm-lock.yaml", v5, lodash, babel)).toEqual([true, true]);
    const v6 = ["lockfileVersion: '6.0'", "importers:", "  .:", "    dependencies:", "      lodash:", "        version: 4.17.20", "packages:", "  /@babel/core@7.0.0(react@18.0.0):", "    dev: true"].join("\n");
    // The importer's dependency lines are not package keys.
    expect(listed("pnpm-lock.yaml", v6, lodash, babel)).toEqual([false, true]);
    const v9 = ["lockfileVersion: '9.0'", "packages:", "  lodash@4.17.20:", "    resolution: {integrity: sha512-x}", "  '@babel/core@7.0.0':", "    resolution: {}", "snapshots:", "  lodash@4.17.20: {}"].join("\n");
    expect(listed("pnpm-lock.yaml", v9, lodash, babel, { ...lodash, version: "4.17.2" })).toEqual([true, true, false]);
  });

  it("reads an installed package.json", () => {
    expect(listed("/node_modules/lodash/package.json", JSON.stringify({ name: "lodash", version: "4.17.20" }), lodash, babel)).toEqual([true, false]);
  });

  it("reads Python's requirements files and lockfiles, with names as PEP 503 normalises them", () => {
    const django: ManifestPackage = { ecosystem: "PyPI", name: "Django", version: "3.2.4" };
    const requirements = ["# pinned", "django==3.2.4 \\", "    --hash=sha256:abc", "requests[socks]===2.25.1 ; python_version >= '3'", "flask>=2.0"].join("\n");
    expect(listed("requirements.txt", requirements, django, { ecosystem: "PyPI", name: "requests", version: "2.25.1" }, { ecosystem: "PyPI", name: "flask", version: "2.0" })).toEqual([
      true,
      true,
      false,
    ]);
    const pipfile = JSON.stringify({ default: { django: { version: "==3.2.4" } }, develop: { "zope.interface": { version: "==5.4.0" } } });
    expect(listed("Pipfile.lock", pipfile, django, { ecosystem: "PyPI", name: "zope-interface", version: "5.4.0" })).toEqual([true, true]);
    const poetry = ['[[package]]', 'name = "django"', 'version = "3.2.4"', "", "[package.dependencies]", 'asgiref = ">=3.3.2"', "", '[[package]]', 'name = "asgiref"', 'version = "3.4.1"'].join("\n");
    expect(listed("poetry.lock", poetry, django, { ecosystem: "PyPI", name: "asgiref", version: "3.3.2" }, { ecosystem: "PyPI", name: "asgiref", version: "3.4.1" })).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("reads Cargo.lock, go.mod, go.sum, Gemfile.lock and composer.lock", () => {
    const cargo = ['[[package]]', 'name = "regex"', 'version = "1.5.4"', 'source = "registry+https://github.com/rust-lang/crates.io-index"'].join("\n");
    expect(listed("Cargo.lock", cargo, { ecosystem: "crates.io", name: "regex", version: "1.5.4" }, { ecosystem: "crates.io", name: "Regex", version: "1.5.4" })).toEqual([true, false]);

    const gomod = ["module example.com/app", "", "go 1.22", "", "require golang.org/x/net v0.7.0", "require (", "\tgithub.com/gin-gonic/gin v1.9.0 // indirect", ")", "replace golang.org/x/text => golang.org/x/text v0.3.8"].join("\n");
    expect(
      listed(
        "go.mod",
        gomod,
        { ecosystem: "Go", name: "golang.org/x/net", version: "v0.7.0" },
        { ecosystem: "Go", name: "github.com/gin-gonic/gin", version: "1.9.0" },
        { ecosystem: "Go", name: "golang.org/x/text", version: "v0.3.8" },
      ),
    ).toEqual([true, true, false]);
    const gosum = ["golang.org/x/net v0.7.0 h1:abc=", "golang.org/x/net v0.7.0/go.mod h1:def="].join("\n");
    expect(listed("go.sum", gosum, { ecosystem: "Go", name: "golang.org/x/net", version: "v0.7.0" }, { ecosystem: "Go", name: "golang.org/x/net", version: "v0.8.0" })).toEqual([true, false]);

    const gemfile = ["GEM", "  remote: https://rubygems.org/", "  specs:", "    nokogiri (1.13.10-x86_64-linux)", "      racc (~> 1.4)", "    rack (2.2.3)", "", "PLATFORMS", "  x86_64-linux"].join("\n");
    expect(
      listed(
        "Gemfile.lock",
        gemfile,
        { ecosystem: "RubyGems", name: "nokogiri", version: "1.13.10" },
        { ecosystem: "RubyGems", name: "rack", version: "2.2.3" },
        { ecosystem: "RubyGems", name: "racc", version: "1.4" },
      ),
    ).toEqual([true, true, false]);

    const composer = JSON.stringify({ packages: [{ name: "guzzlehttp/guzzle", version: "v7.4.4" }], "packages-dev": [{ name: "phpunit/phpunit", version: "9.5.0" }] });
    expect(
      listed("composer.lock", composer, { ecosystem: "Packagist", name: "guzzlehttp/guzzle", version: "7.4.4" }, { ecosystem: "Packagist", name: "phpunit/phpunit", version: "9.5.0" }),
    ).toEqual([true, true]);
  });
});
