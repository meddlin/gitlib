import { describe, expect, it } from "vitest";
import { baseEcosystem, osvPackageKey, osvPackageName, parsePurl, redactUrlCredentials } from "../src/index.js";

describe("parsePurl", () => {
  // These outputs are SBOM hash input. If an upgrade of packageurl-js changes one, stored SBOMs would stop matching
  // new scans of the same content: bump SBOM_NORMALISATION (sbom.ts) in the same change.
  it.each([
    ["pkg:npm/%40Babel/Core@7.0.0", "pkg:npm/%40babel/core@7.0.0"],
    ["pkg:npm/@babel/core@7.0.0", "pkg:npm/%40babel/core@7.0.0"],
    ["pkg:npm/JSONStream@1.3.5", "pkg:npm/jsonstream@1.3.5"],
    ["pkg:NPM/left-pad@1.3.0", "pkg:npm/left-pad@1.3.0"],
    ["pkg://npm/left-pad@1.3.0", "pkg:npm/left-pad@1.3.0"],
    ["pkg:pypi/Zope_Interface@5.0", "pkg:pypi/zope-interface@5.0"],
    ["pkg:maven/org.apache.commons/commons-text@1.9?type=jar&classifier=sources", "pkg:maven/org.apache.commons/commons-text@1.9?classifier=sources&type=jar"],
    ["pkg:golang/github.com/Foo/Bar@v1.2.3", "pkg:golang/github.com/Foo/Bar@v1.2.3"],
    ["pkg:github/Actions/Checkout@v4.2.2", "pkg:github/actions/checkout@v4.2.2"],
    ["pkg:deb/debian/libc6@2.36-9?distro=debian-12&arch=amd64", "pkg:deb/debian/libc6@2.36-9?arch=amd64&distro=debian-12"],
  ])("normalises %s to %s", (input, normalised) => {
    expect(parsePurl(input)?.purl).toBe(normalised);
  });

  it("gives the package (no version or qualifiers) and the package version (with the distro qualifier only)", () => {
    expect(parsePurl("pkg:deb/debian/openssl@3.0.11-1?arch=amd64&distro=debian-12&upstream=openssl")).toMatchObject({
      package: "pkg:deb/debian/openssl",
      packageVersion: "pkg:deb/debian/openssl@3.0.11-1?distro=debian-12",
      ecosystem: "Debian",
      namespace: "debian",
      name: "openssl",
      version: "3.0.11-1",
    });
    expect(parsePurl("pkg:maven/org.apache.commons/commons-text@1.9?type=jar")).toMatchObject({
      package: "pkg:maven/org.apache.commons/commons-text",
      packageVersion: "pkg:maven/org.apache.commons/commons-text@1.9",
      ecosystem: "Maven",
    });
  });

  it("names OSV's ecosystem for the purl types the scan runner downloads databases for", () => {
    const ecosystem = (purl: string) => parsePurl(purl)?.ecosystem;
    expect(ecosystem("pkg:npm/a@1")).toBe("npm");
    expect(ecosystem("pkg:cargo/serde@1.0.0")).toBe("crates.io");
    expect(ecosystem("pkg:github/actions/checkout@v4")).toBe("GitHub Actions");
    expect(ecosystem("pkg:apk/alpine/musl@1.2.4-r2?distro=alpine-3.19")).toBe("Alpine");
    expect(ecosystem("pkg:rpm/redhat/openssl@3.0.7")).toBe("Red Hat");
    expect(ecosystem("pkg:generic/thing@1")).toBeNull();
    expect(ecosystem("pkg:deb/unknown-distro/x@1")).toBeNull();
  });

  it("returns null for anything that is not a readable purl", () => {
    expect(parsePurl("not a purl")).toBeNull();
    expect(parsePurl("https://example.com/x")).toBeNull();
    expect(parsePurl("pkg:npm")).toBeNull();
    expect(parsePurl("")).toBeNull();
  });

  it("takes credentials out of URL qualifiers", () => {
    const parsed = parsePurl("pkg:generic/tool@1.0?download_url=https%3A%2F%2Fbuild%3As3cr3t%40files.example.com%2Ftool.tgz");
    expect(parsed?.purl).not.toContain("s3cr3t");
    expect(parsed?.qualifiers.download_url).toBe("https://redacted@files.example.com/tool.tgz");
  });
});

describe("redactUrlCredentials", () => {
  it("takes the user info out of URLs but keeps git@ and text that is not a URL", () => {
    expect(redactUrlCredentials("https://user:ghp_abc123@github.com/o/r.git")).toBe("https://redacted@github.com/o/r.git");
    expect(redactUrlCredentials("see https://npm_TOKEN@registry.example.com/a and http://x:y@h")).toBe(
      "see https://redacted@registry.example.com/a and http://redacted@h",
    );
    expect(redactUrlCredentials("git+ssh://git@github.com/o/r.git")).toBe("git+ssh://git@github.com/o/r.git");
    expect(redactUrlCredentials("Jane Doe <jane@example.com>")).toBe("Jane Doe <jane@example.com>");
    expect(redactUrlCredentials("pkg:npm/%40scope/name@1.0.0")).toBe("pkg:npm/%40scope/name@1.0.0");
    expect(redactUrlCredentials("pkg:npm/p@1?download_url=https%3A%2F%2Fci%3Atok%40reg.example.com%2Fp.tgz&x=1")).toBe(
      "pkg:npm/p@1?download_url=https%3A%2F%2Fredacted%40reg.example.com%2Fp.tgz&x=1",
    );
    expect(redactUrlCredentials("vcs_url=git%2Bssh%3A%2F%2Fgit%40github.com%2Fo%2Fr")).toBe("vcs_url=git%2Bssh%3A%2F%2Fgit%40github.com%2Fo%2Fr");
  });
});

describe("telling a reported package apart", () => {
  it("names packages as OSV does", () => {
    const name = (purl: string) => osvPackageName(parsePurl(purl)!);
    expect(name("pkg:npm/%40babel/core@7.0.0")).toBe("@babel/core");
    expect(name("pkg:maven/org.apache.commons/commons-text@1.9")).toBe("org.apache.commons:commons-text");
    expect(name("pkg:golang/github.com/foo/bar@v1.2.3")).toBe("github.com/foo/bar");
    expect(name("pkg:github/actions/checkout@v4")).toBe("actions/checkout");
    expect(name("pkg:deb/debian/libc6@2.36-9")).toBe("libc6");
    expect(name("pkg:pypi/requests@2.0.0")).toBe("requests");
  });

  it("compares names case-insensitively, PyPI names as PEP 503 does, and Go versions without their v", () => {
    expect(osvPackageKey("npm", "JSONStream", "1.3.5")).toBe(osvPackageKey("npm", "jsonstream", "1.3.5"));
    expect(osvPackageKey("PyPI", "Zope.Interface", "5.0")).toBe(osvPackageKey("PyPI", "zope-interface", "5.0"));
    expect(osvPackageKey("Go", "github.com/foo/bar", "1.2.3")).toBe(osvPackageKey("Go", "github.com/foo/bar", "v1.2.3"));
    expect(osvPackageKey("Debian:12", "libc6", "2.36-9")).toBe(osvPackageKey("Debian", "libc6", "2.36-9"));
    expect(osvPackageKey("npm", "a", "1.0.0")).not.toBe(osvPackageKey("npm", "a", "v1.0.0"));
    expect(osvPackageKey("npm", "a", "1.0.0")).not.toBe(osvPackageKey("PyPI", "a", "1.0.0"));
    expect(baseEcosystem("Ubuntu:22.04:LTS")).toBe("Ubuntu");
  });
});
