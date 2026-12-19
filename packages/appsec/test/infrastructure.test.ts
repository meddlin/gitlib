import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allIssuesOverview,
  copyFindingIssues,
  copyIssues,
  copyScanResults,
  cveExposure,
  releaseReport,
  dueImages,
  IMAGE_RESOLVE_INTERVAL_MS,
  imageSettingsFromEnv,
  runRematchPass,
  runScanPass,
  sbomsAtCurrentRefs,
  scanAttemptsOf,
  type BaseImage,
  type InfrastructureFinding,
} from "../src/index.js";
import { ScanFixture } from "./scanning-fixture.js";

let fx: ScanFixture;
beforeEach(() => {
  fx = new ScanFixture();
});
afterEach(() => fx.cleanup());

const fp = (n: number) => n.toString(16).padStart(64, "0");

function infraFinding(overrides: Partial<InfrastructureFinding> = {}): InfrastructureFinding {
  return {
    scanner: "trivy",
    rule: "DS-0001",
    ruleAliases: ["builtin.dockerfile.DS001"],
    title: "':latest' tag used",
    description: "When using a 'FROM' statement you should use a specific tag.",
    severity: "medium",
    type: "dockerfile",
    file: "Dockerfile",
    resource: null,
    startLine: 1,
    endLine: 1,
    fingerprint: fp(1),
    references: ["https://avd.aquasec.com/misconfig/ds-0001"],
    ...overrides,
  };
}

function baseImage(overrides: Partial<BaseImage> = {}): BaseImage {
  return { file: "Dockerfile", line: 1, stage: 0, alias: null, image: "docker.io/library/node", tag: "24-slim", digest: null, platform: null, final: true, ...overrides };
}

function commitFiles(repo: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  }
  fx.git(repo, "add", "-A");
  fx.git(repo, "commit", "--quiet", "-m", message);
  return fx.git(repo, "rev-parse", "HEAD");
}

/** openssl in Debian 12, with one advisory: what an image SBOM and the fake matcher say. */
const DSA = {
  schema_version: "1.6.0",
  id: "DSA-5532-1",
  modified: "2024-01-01T00:00:00Z",
  published: "2023-10-30T00:00:00Z",
  aliases: ["CVE-2023-5363"],
  related: [],
  summary: "openssl: incorrect cipher key and IV length processing",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N" }],
  affected: [{ package: { ecosystem: "Debian:12", name: "openssl" } }],
};
const OPENSSL_OLD = { name: "openssl", version: "3.0.11-1~deb12u1", purl: "pkg:deb/debian/openssl@3.0.11-1~deb12u1?distro=debian-12", locations: ["/var/lib/dpkg/status"] };
const OPENSSL_NEWER = { ...OPENSSL_OLD, version: "3.0.11-1~deb12u2", purl: "pkg:deb/debian/openssl@3.0.11-1~deb12u2?distro=debian-12" };

describe("infrastructure findings", () => {
  it("become issues keyed by file, rule and resource (else the flagged lines, else the file), beside code issues", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { Dockerfile: "FROM node:latest\n", "deploy/main.tf": 'resource "aws_s3_bucket" "logs" {}\n', "compose.yaml": "services: {}\n" }, "config");
    fx.infra.set(tip, {
      findings: [
        infraFinding(),
        infraFinding({ rule: "DS-0002", title: "Image user should not be 'root'", severity: "high", startLine: null, endLine: null, fingerprint: null }),
        infraFinding({ rule: "AWS-0086", title: "S3 Access block should block public ACL", severity: "high", type: "terraform", file: "deploy/main.tf", resource: "aws_s3_bucket.logs", fingerprint: fp(2) }),
        infraFinding({ scanner: "opengrep", rule: "gitlib-compose-privileged", title: "A Compose service runs privileged", severity: "high", type: "compose", file: "compose.yaml", resource: "web", fingerprint: fp(3), startLine: 4, endLine: 4 }),
      ],
    });
    const [copy] = await fx.watch("acme/widget");
    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.copies[0]).toMatchObject({ infrastructure: [{ commit: tip, findings: 4 }], infrastructureFailed: [] });
    expect(scanAttemptsOf(fx.db, copy!).find((attempt) => attempt.scanner === "infrastructure")).toMatchObject({
      outcome: "ok",
      source: "trivy 0.77.0, opengrep 2.1.0 (gitlib-compose-rules 1)",
      findings: 4,
    });

    const view = copyFindingIssues(fx.ctx(), copy!, "infrastructure");
    const byRule = new Map(view.issues.map((issue) => [issue.rule, issue]));
    expect(byRule.get("AWS-0086")).toMatchObject({ resource: "aws_s3_bucket.logs", type: "terraform", file: "deploy/main.tf", severity: { level: "high" }, state: "open" });
    expect(byRule.get("gitlib-compose-privileged")).toMatchObject({ resource: "web", scanner: "opengrep", type: "compose" });
    expect(byRule.get("DS-0002")).toMatchObject({ resource: null, locations: [{ file: "Dockerfile", startLine: null }] });
    expect(byRule.get("DS-0001")).toMatchObject({ resource: null, description: "When using a 'FROM' statement you should use a specific tag." });
    expect(fx.rows("issues").filter((row) => row.kind === "infrastructure").map((row) => (JSON.parse(String(row.parts)) as { anchor: string }).anchor).sort()).toEqual([
      "",
      "aws_s3_bucket.logs",
      `lines:${fp(1)}`,
      "web",
    ]);
    expect(allIssuesOverview(fx.ctx()).kinds.find((kind) => kind.kind === "infrastructure")).toMatchObject({ total: 4, open: { high: 3, medium: 1 } });

    // The Compose service's lines change (a key added above): the resource keeps the issue.
    const next = commitFiles(repo, { "compose.yaml": "services:\n  web: {}\n" }, "more");
    fx.infra.set(next, {
      findings: [infraFinding({ scanner: "opengrep", rule: "gitlib-compose-privileged", title: "A Compose service runs privileged", severity: "high", type: "compose", file: "compose.yaml", resource: "web", fingerprint: fp(9), startLine: 6, endLine: 6 })],
    });
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const after = copyFindingIssues(fx.ctx(), copy!, "infrastructure");
    expect(after.issues.map((issue) => [issue.issue, issue.locations[0]?.startLine])).toEqual([[byRule.get("gitlib-compose-privileged")!.issue, 6]]);
    expect(after.gone).toHaveLength(3);
  });
});

describe("base images", () => {
  it("named in Dockerfiles get an SBOM from their registry, matched, and their vulnerabilities become dependency issues of the commit", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { Dockerfile: "FROM node:24-slim\n" }, "dockerfile");
    fx.infra.set(tip, { baseImages: [baseImage()] });
    fx.images.set("docker.io/library/node:24-slim", { digest: `sha256:${"a".repeat(64)}`, sizeBytes: 80_000_000, components: [OPENSSL_OLD] });
    fx.advisories.set(`openssl@${OPENSSL_OLD.version}`, [DSA]);
    fx.ecosystems.set("openssl", "Debian:12");
    const [copy] = await fx.watch("acme/widget");

    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.images).toMatchObject({
      resolved: [{ image: "docker.io/library/node", reference: "24-slim", platform: "linux/amd64", digest: `sha256:${"a".repeat(64)}`, outcome: "sbom" }],
      sboms: [{ image: "docker.io/library/node", matched: true }],
      stopped: null,
    });
    // The image job: by reference, for the platform, with the size limit; and what gitlib recorded.
    const job = fx.runner.submitted.find((request) => request.type === "image");
    expect(job).toMatchObject({ image: "docker.io/library/node", reference: "24-slim", platform: "linux/amd64", maxBytes: 1024 * 1024 * 1024, knownDigests: [] });
    expect(fx.rows("image_resolutions")).toEqual([expect.objectContaining({ outcome: "ok", digest: `sha256:${"a".repeat(64)}`, size_bytes: 80_000_000 })]);
    expect(fx.rows("image_sboms")).toEqual([expect.objectContaining({ digest: `sha256:${"a".repeat(64)}`, image: "docker.io/library/node", generator: "syft" })]);

    const commit = copyScanResults(fx.ctx(), copy!)!.commits[0]!;
    expect(commit.images).toEqual([expect.objectContaining({ image: "docker.io/library/node", tag: "24-slim", resolution: expect.objectContaining({ outcome: "ok" }), sbom: expect.any(Object) })]);

    // The image's openssl advisory is a dependency issue of the repository, under the Dockerfile and image.
    const issues = copyIssues(fx.ctx(), copy!).issues.filter((issue) => issue.manifest.startsWith("Dockerfile FROM"));
    expect(issues).toEqual([
      expect.objectContaining({ manifest: "Dockerfile FROM docker.io/library/node", package: "pkg:deb/debian/openssl", firstAdvisory: "DSA-5532-1", state: "open", tip: true }),
    ]);
    const [issue] = issues;

    // The daily re-match takes image SBOMs too.
    expect(sbomsAtCurrentRefs(fx.db)).toContain(fx.rows("image_sboms")[0]!.sbom_sha256);
    const rematch = await runRematchPass(fx.scanCtx(), { trigger: "cli", scope: "all" });
    expect(rematch.sboms).toContain(fx.rows("image_sboms")[0]!.sbom_sha256);

    // A newer image under a new tag (a new digest, openssl still vulnerable): the same issue, since the key is the
    // Dockerfile, the image without its tag, the package and the advisory.
    const next = commitFiles(repo, { Dockerfile: "FROM node:24.25-slim\n" }, "bump");
    fx.infra.set(next, { baseImages: [baseImage({ tag: "24.25-slim" })] });
    fx.images.set("docker.io/library/node:24.25-slim", { digest: `sha256:${"b".repeat(64)}`, components: [OPENSSL_NEWER] });
    fx.advisories.set(`openssl@${OPENSSL_NEWER.version}`, [DSA]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const bumped = copyIssues(fx.ctx(), copy!).issues.filter((each) => each.manifest.startsWith("Dockerfile FROM"));
    expect(bumped.map((each) => [each.issue, each.versions])).toEqual([[issue!.issue, [OPENSSL_NEWER.version]]]);
  });

  it("show up in the CVE search and the release report, and an image with no SBOM is never read as not affected", async () => {
    const repo = fx.repo("acme/widget");
    // Two stages FROM the same image: one image, listed once.
    const tip = commitFiles(repo, { Dockerfile: "FROM node:24-slim AS build\nFROM node:24-slim\n" }, "dockerfile");
    fx.git(repo, "tag", "v1.0");
    fx.dependencies.set(tip, []);
    fx.infra.set(tip, { baseImages: [baseImage({ final: false }), baseImage({ line: 2, stage: 1 })] });
    fx.images.set("docker.io/library/node:24-slim", { digest: `sha256:${"a".repeat(64)}`, components: [OPENSSL_OLD] });
    fx.advisories.set(`openssl@${OPENSSL_OLD.version}`, [DSA]);
    fx.ecosystems.set("openssl", "Debian:12");
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    // The CVE search, by the advisory's alias: the commit is affected through its base image.
    const exposure = cveExposure(fx.ctx(), "cve-2023-5363", { sinceWhen: false });
    expect(exposure.exposed).toHaveLength(1);
    expect(exposure.exposed[0]!.tip?.state).toBe("affected");
    expect(exposure.exposed[0]!.commits[0]!.packages).toEqual([
      expect.objectContaining({
        name: "openssl",
        version: OPENSSL_OLD.version,
        baseImage: { file: "Dockerfile", image: "docker.io/library/node", reference: "24-slim", digest: `sha256:${"a".repeat(64)}` },
      }),
    ]);
    expect(exposure.exposed[0]!.sinceWhen).toEqual([]);

    // The release report: known now has the image and its advisory; learned since shipping names the image.
    const report = releaseReport(fx.ctx(), copy!, "v1.0")!;
    expect(report.knownNow.state).toBe("vulnerable");
    expect(report.knownNow.packages).toEqual([]);
    expect(report.knownNow.baseImages).toEqual([
      expect.objectContaining({ file: "Dockerfile", image: "docker.io/library/node", reference: "24-slim", state: "vulnerable", packages: [expect.objectContaining({ name: "openssl" })] }),
    ]);
    expect(report.learnedSinceShipping.learned).toEqual([expect.objectContaining({ name: "openssl", baseImage: { file: "Dockerfile", image: "docker.io/library/node" } })]);

    // An image that could not be pulled: the commit is not checked for the CVE, and the report is not clean.
    const next = commitFiles(repo, { Dockerfile: "FROM big/image:1\n" }, "bigger");
    fx.dependencies.set(next, []);
    fx.infra.set(next, { baseImages: [baseImage({ image: "docker.io/big/image", tag: "1" })] });
    fx.images.set("docker.io/big/image:1", { digest: `sha256:${"c".repeat(64)}`, sizeBytes: 5 * 1024 * 1024 * 1024 });
    fx.git(repo, "tag", "v2.0");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const later = cveExposure(fx.ctx(), "CVE-2023-5363", { sinceWhen: false });
    expect(later.exposed[0]!.tip?.state).toBe("not-checked");
    expect(later.gaps).toEqual([
      expect.objectContaining({ commit: next, state: "image-not-checked", detail: "base image docker.io/big/image:1 (Dockerfile): larger than the size limit, so it was not pulled" }),
    ]);
    expect(releaseReport(fx.ctx(), copy!, "v2.0")!.knownNow).toMatchObject({ state: "clean-unchecked", baseImages: [expect.objectContaining({ state: "not-scanned" })] });
  });

  it("are asked about at most daily, never pulled twice or over the size limit, and a failure is recorded", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { Dockerfile: "FROM node:24-slim\nFROM ghcr.io/acme/private:1\nFROM big/image:1\n" }, "dockerfile");
    fx.infra.set(tip, {
      baseImages: [
        baseImage({ final: false }),
        baseImage({ line: 2, stage: 1, image: "ghcr.io/acme/private", tag: "1", final: false }),
        baseImage({ line: 3, stage: 2, image: "docker.io/big/image", tag: "1" }),
      ],
    });
    fx.images.set("docker.io/library/node:24-slim", { digest: `sha256:${"a".repeat(64)}` });
    fx.images.set("ghcr.io/acme/private:1", { error: "ghcr.io/acme/private needs a login (or does not exist)" });
    fx.images.set("docker.io/big/image:1", { digest: `sha256:${"c".repeat(64)}`, sizeBytes: 5 * 1024 * 1024 * 1024 });
    const [copy] = await fx.watch("acme/widget");
    const ctx = { ...fx.scanCtx(), images: imageSettingsFromEnv({ GITLIB_SCAN_MAX_IMAGE_MB: "2048" }) };

    const first = await runScanPass(ctx, { trigger: "schedule" });
    expect(first.images!.resolved.map((item) => [item.image, item.outcome])).toEqual([
      ["docker.io/big/image", "too-large"],
      ["docker.io/library/node", "sbom"],
      ["ghcr.io/acme/private", "failed"],
    ]);
    expect(fx.runner.submitted.filter((request) => request.type === "image").map((request) => (request as { maxBytes: number }).maxBytes)).toEqual([2048 * 1024 * 1024, 2048 * 1024 * 1024, 2048 * 1024 * 1024]);
    const images = copyScanResults(fx.ctx(), copy!)!.commits[0]!.images;
    expect(images.map((image) => [image.image, image.resolution?.outcome ?? null, image.failure?.error ?? null, image.sbom !== null])).toEqual([
      ["docker.io/library/node", "ok", null, true],
      ["ghcr.io/acme/private", null, "ghcr.io/acme/private needs a login (or does not exist)", false],
      ["docker.io/big/image", "too-large", null, false],
    ]);

    // Nothing is due again within a day; then each tag is asked again, and the one it already has is not pulled again.
    expect(dueImages(fx.db, ctx.images).due).toEqual([]);
    await runScanPass(ctx, { trigger: "web" });
    expect(fx.runner.submitted.filter((request) => request.type === "image")).toHaveLength(3);
    const newest = fx.db.listRuns({ limit: 1 })[0]!;
    fx.clock.set(new Date(Date.parse(newest.endedAt ?? newest.startedAt) + IMAGE_RESOLVE_INTERVAL_MS + 1_000).toISOString());
    expect(dueImages(fx.db, ctx.images).due).toHaveLength(3);
    const again = await runScanPass(ctx, { trigger: "schedule" });
    expect(again.images!.resolved.find((item) => item.image === "docker.io/library/node")).toMatchObject({ outcome: "known" });
    expect(fx.runner.submitted.filter((request) => request.type === "image").at(-2)).toMatchObject({ knownDigests: [`sha256:${"a".repeat(64)}`] });
    expect(fx.rows("image_sboms")).toHaveLength(1);
  });

  it("a digest pinned in the Dockerfile is resolved once", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { Dockerfile: "FROM node@sha256:...\n" }, "pinned");
    const pinned = `sha256:${"d".repeat(64)}`;
    fx.infra.set(tip, { baseImages: [baseImage({ tag: null, digest: pinned })] });
    fx.images.set(`docker.io/library/node:${pinned}`, { digest: `sha256:${"e".repeat(64)}` });
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const newest = fx.db.listRuns({ limit: 1 })[0]!;
    fx.clock.set(new Date(Date.parse(newest.endedAt ?? newest.startedAt) + 3 * IMAGE_RESOLVE_INTERVAL_MS).toISOString());
    expect(dueImages(fx.db, { platform: "linux/amd64" }).due).toEqual([]);
  });

  it("refuses a bad platform or size limit in the environment", () => {
    expect(imageSettingsFromEnv({})).toEqual({ platform: "linux/amd64", maxBytes: 1024 * 1024 * 1024 });
    expect(imageSettingsFromEnv({ GITLIB_SCAN_IMAGE_PLATFORM: "linux/arm64" }).platform).toBe("linux/arm64");
    expect(() => imageSettingsFromEnv({ GITLIB_SCAN_IMAGE_PLATFORM: "arm64" })).toThrow("GITLIB_SCAN_IMAGE_PLATFORM");
    expect(() => imageSettingsFromEnv({ GITLIB_SCAN_MAX_IMAGE_MB: "0" })).toThrow("GITLIB_SCAN_MAX_IMAGE_MB");
  });
});
