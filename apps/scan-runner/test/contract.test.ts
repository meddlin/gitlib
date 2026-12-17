import { describe, expect, it } from "vitest";
import { isCommitId, isSafeRepoPath, parseJobRequest } from "../src/contract.js";
import { DEFAULT_ECOSYSTEMS, loadConfig } from "../src/config.js";
import { ecosystemOfPurl, ecosystemsInSbom } from "../src/ecosystems.js";

const SHA1 = "a".repeat(40);
const SHA256 = "0123456789abcdef".repeat(4);
const sbomJob = (overrides: Record<string, unknown> = {}) => ({
  jobId: "job-1",
  type: "sbom",
  repo: { path: "octo/demo" },
  commit: SHA1,
  ...overrides,
});
const matchJob = (overrides: Record<string, unknown> = {}) => ({
  jobId: "job-2",
  type: "match",
  sbom: { bomFormat: "CycloneDX", specVersion: "1.6", components: [] },
  ...overrides,
});

describe("parseJobRequest", () => {
  it("accepts an sbom job with a 40- or 64-character commit", () => {
    expect(parseJobRequest(sbomJob())).toEqual({ ok: true, value: sbomJob() });
    expect(parseJobRequest(sbomJob({ commit: SHA256, timeoutSeconds: 60 }))).toEqual({
      ok: true,
      value: sbomJob({ commit: SHA256, timeoutSeconds: 60 }),
    });
  });

  it("accepts a match job and keeps the SBOM as it is", () => {
    const parsed = parseJobRequest(matchJob());
    expect(parsed).toEqual({ ok: true, value: matchJob() });
  });

  it("accepts a code job, with a base commit to follow renames from (dropped when it is the commit itself)", () => {
    const code = { jobId: "code-1", type: "code", repo: { path: "octo/demo" }, commit: SHA1 };
    expect(parseJobRequest(code)).toEqual({ ok: true, value: code });
    expect(parseJobRequest({ ...code, base: SHA256 })).toEqual({ ok: true, value: { ...code, base: SHA256 } });
    expect(parseJobRequest({ ...code, base: SHA1 })).toEqual({ ok: true, value: code });
    expect(parseJobRequest({ ...code, base: "HEAD~1" }).ok).toBe(false);
    expect(parseJobRequest({ ...code, repo: { path: "../x" } }).ok).toBe(false);
    expect(parseJobRequest({ ...code, commit: "main" }).ok).toBe(false);
  });

  it("drops fields it does not know", () => {
    const parsed = parseJobRequest({ ...sbomJob(), extra: "x", repo: { path: "octo/demo", other: 1 } });
    expect(parsed).toEqual({ ok: true, value: sbomJob() });
  });

  it.each([
    ["not an object", []],
    ["bad jobId", sbomJob({ jobId: "../x" })],
    ["empty jobId", sbomJob({ jobId: "" })],
    ["unknown type", sbomJob({ type: "secrets" })],
    ["timeout 0", sbomJob({ timeoutSeconds: 0 })],
    ["timeout too long", sbomJob({ timeoutSeconds: 3601 })],
    ["timeout fraction", sbomJob({ timeoutSeconds: 1.5 })],
    ["no repo", sbomJob({ repo: undefined })],
    ["repo path with ..", sbomJob({ repo: { path: "octo/../../etc" } })],
    ["absolute repo path", sbomJob({ repo: { path: "/etc" } })],
    ["no commit", sbomJob({ commit: undefined })],
    ["short commit", sbomJob({ commit: "abc123" })],
    ["uppercase commit", sbomJob({ commit: "A".repeat(40) })],
    ["commit as a ref", sbomJob({ commit: "HEAD" })],
    ["commit as an option", sbomJob({ commit: `--output=/tmp/x${"a".repeat(26)}` })],
    ["match without sbom", matchJob({ sbom: undefined })],
    ["match with SPDX", matchJob({ sbom: { spdxVersion: "SPDX-2.3" } })],
    ["components not a list", matchJob({ sbom: { bomFormat: "CycloneDX", components: {} } })],
  ])("rejects %s", (_name, body) => {
    const parsed = parseJobRequest(body);
    expect(parsed.ok).toBe(false);
  });
});

describe("isSafeRepoPath", () => {
  it.each(["demo", "octo/demo", "a.b/c-d_e", "work/client.repo", "..hidden", "dir/.git-ish"])("accepts %s", (path) => {
    expect(isSafeRepoPath(path)).toBe(true);
  });

  it.each(["", ".", "..", "../x", "a/..", "a/../b", "a/./b", "./a", "/abs", "a//b", "a/", "a\\..\\b", "a\u0000b", "a\nb"])(
    "rejects %j",
    (path) => {
      expect(isSafeRepoPath(path)).toBe(false);
    },
  );
});

describe("isCommitId", () => {
  it("accepts only 40 or 64 lowercase hex characters", () => {
    expect(isCommitId(SHA1)).toBe(true);
    expect(isCommitId(SHA256)).toBe(true);
    for (const bad of ["a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "g".repeat(40), ` ${SHA1}`, `${SHA1}\n`, 42]) {
      expect(isCommitId(bad), String(bad)).toBe(false);
    }
  });
});

describe("ecosystems", () => {
  it.each([
    ["pkg:npm/lodash@4.17.15", "npm"],
    ["pkg:npm/%40babel/core@7.0.0", "npm"],
    ["pkg:pypi/jinja2@2.10", "PyPI"],
    ["pkg:golang/github.com/gin-gonic/gin@v1.9.0", "Go"],
    ["pkg:cargo/smallvec@1.6.0", "crates.io"],
    ["pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1", "Maven"],
    ["pkg:gem/rails@7.0.0", "RubyGems"],
    ["pkg:composer/laravel/framework@10.0.0", "Packagist"],
    ["pkg:nuget/Newtonsoft.Json@13.0.1", "NuGet"],
    ["pkg:pub/http@1.0.0", "Pub"],
    ["pkg:hex/phoenix@1.7.0", "Hex"],
    ["pkg:swift/github.com/apple/swift-nio@2.0.0", "SwiftURL"],
    ["pkg:deb/debian/openssl@3.0.11?distro=debian-12", "Debian"],
    ["pkg:deb/ubuntu/openssl@3.0.2", "Ubuntu"],
    ["pkg:apk/alpine/musl@1.2.4", "Alpine"],
    ["pkg:rpm/redhat/openssl@3.0.7", "Red Hat"],
    ["pkg:github/actions/checkout@v7.0.1", "GitHub Actions"],
  ])("%s → %s", (purl, ecosystem) => {
    expect(ecosystemOfPurl(purl)).toBe(ecosystem);
  });

  it.each(["pkg:generic/foo@1", "pkg:deb/unknown/x@1", "not a purl", "pkg:npm"])(
    "does not guess for %s",
    (purl) => {
      expect(ecosystemOfPurl(purl)).toBeUndefined();
    },
  );

  it("collects every ecosystem in an SBOM, nested components included, once each", () => {
    const sbom = {
      bomFormat: "CycloneDX",
      components: [
        { type: "library", purl: "pkg:npm/a@1" },
        { type: "library", purl: "pkg:npm/b@1" },
        { type: "file", name: "/Cargo.lock" },
        { type: "library", purl: "pkg:pypi/c@1", components: [{ type: "library", purl: "pkg:cargo/d@1" }] },
        "junk",
      ],
    };
    expect(ecosystemsInSbom(sbom)).toEqual(["PyPI", "crates.io", "npm"]);
    expect(ecosystemsInSbom({ bomFormat: "CycloneDX" })).toEqual([]);
  });
});

describe("loadConfig", () => {
  it("has defaults for everything", () => {
    const { config, warnings } = loadConfig({});
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({
      port: 4200,
      reposDir: "/repos",
      scratchDir: "/scratch",
      osvDbDir: "/osv-db",
      rulesDir: "/opt/scan-rules",
      refreshHours: 24,
      jobTimeoutSeconds: 900,
      maxOutputBytes: 64 * 1024 * 1024,
    });
    expect(config.ecosystems).toEqual(DEFAULT_ECOSYSTEMS);
    expect(config.maxRequestBytes).toBeGreaterThan(config.maxOutputBytes);
  });

  it("checks OSV at most daily: shorter intervals become 24 hours, 0 turns re-checking off", () => {
    expect(loadConfig({ GITLIB_SCAN_OSV_REFRESH_HOURS: "0" }).config.refreshHours).toBe(0);
    expect(loadConfig({ GITLIB_SCAN_OSV_REFRESH_HOURS: "48" }).config.refreshHours).toBe(48);
    const short = loadConfig({ GITLIB_SCAN_OSV_REFRESH_HOURS: "1" });
    expect(short.config.refreshHours).toBe(24);
    expect(short.warnings[0]).toMatch(/at most daily/);
  });

  it("reads the ecosystem list, or none", () => {
    expect(loadConfig({ GITLIB_SCAN_OSV_ECOSYSTEMS: " npm, PyPI ,npm" }).config.ecosystems).toEqual(["npm", "PyPI"]);
    expect(loadConfig({ GITLIB_SCAN_OSV_ECOSYSTEMS: "none" }).config.ecosystems).toEqual([]);
    expect(() => loadConfig({ GITLIB_SCAN_OSV_ECOSYSTEMS: "npm,../etc" })).toThrow(/not OSV ecosystems/);
  });

  it("refuses values that are not whole numbers in range", () => {
    expect(() => loadConfig({ GITLIB_SCAN_JOB_TIMEOUT_SECONDS: "abc" })).toThrow(/GITLIB_SCAN_JOB_TIMEOUT_SECONDS/);
    expect(() => loadConfig({ GITLIB_SCAN_JOB_TIMEOUT_SECONDS: "7200" })).toThrow(/1 to 3600/);
    expect(() => loadConfig({ GITLIB_SCAN_MAX_OUTPUT_MB: "0" })).toThrow(/GITLIB_SCAN_MAX_OUTPUT_MB/);
  });
});
