import fs from "node:fs";
import path from "node:path";
import { toRefName } from "../src/reports/read.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppsecExportError,
  candidatePieces,
  clientActor,
  commitSbom,
  copyIssues,
  csvField,
  exportScrubber,
  findingsExport,
  NO_SECRETS,
  openVexExport,
  readSecretKey,
  recordStatement,
  resolveCommit,
  runScanPass,
  sbomDiff,
  sbomExport,
  scrubberFor,
  secretHash,
  spdxLicense,
  WITHHELD_TEXT,
  type BaseImage,
  type CodeFinding,
} from "../src/index.js";
import { ReportFixture } from "./reports-fixture.js";
import { schemaErrors } from "./schemas/validate.js";

/** A fake GitHub token, committed in the fixture repository and named in a file its v2.0 SBOM lists. It is no one's. */
const SECRET = `ghp_${"Ex9Po7Rt".repeat(4)}Zq2W`;

const fp = (n: number) => n.toString(16).padStart(64, "0");

function codeFinding(overrides: Partial<CodeFinding> = {}): CodeFinding {
  return {
    rule: "javascript_eval_rule-eval-with-expression",
    ruleAliases: ["javascript_eval_rule-eval-with-expression"],
    title: "Improper neutralization of directives in dynamically evaluated code ('Eval Injection')",
    severity: "high",
    file: "src/run.js",
    startLine: 3,
    endLine: 3,
    startColumn: 1,
    endColumn: 12,
    fingerprint: fp(1),
    cwe: ["CWE-95"],
    owasp: [],
    references: ["https://cwe.mitre.org/data/definitions/95.html"],
    ...overrides,
  };
}

const NODE: BaseImage = { file: "Dockerfile", line: 1, stage: 0, alias: null, image: "docker.io/library/node", tag: "24-slim", digest: null, platform: null, final: true };
const IMAGE_DIGEST = `sha256:${"a".repeat(64)}`;
const OPENSSL = { name: "openssl", version: "3.0.11-1~deb12u1", purl: "pkg:deb/debian/openssl@3.0.11-1~deb12u1?distro=debian-12", locations: ["/var/lib/dpkg/status"] };
const DSA = {
  schema_version: "1.6.0",
  id: "DSA-5532-1",
  modified: "2024-01-01T00:00:00Z",
  published: "2023-10-30T00:00:00Z",
  aliases: ["CVE-2023-5363"],
  summary: "openssl: incorrect cipher key and IV length processing",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N" }],
  affected: [{ package: { ecosystem: "Debian:12", name: "openssl" } }],
};

let fx: ReportFixture;
beforeEach(() => {
  fx = new ReportFixture();
});
afterEach(() => fx.cleanup());

/**
 * acme/widget: v1.0 has lodash 4.17.20 and @babel/core 7.0.0 (both vulnerable) and an eval finding; v2.0 (the tip) has
 * lodash 4.17.21 and left-pad, another code finding, a Dockerfile on node:24-slim (openssl with an advisory), and a file
 * named after a secret committed in its history.
 */
async function twoReleases() {
  const repo = fx.repo("acme/widget");
  const v1 = fx.commitLock(repo, { lodash: "4.17.20", "@babel/core": "7.0.0" }, "v1");
  fx.code.set(v1, [codeFinding()]);
  fx.git(repo, "tag", "v1.0");
  fx.commitSecret(repo, "config/settings.py", SECRET);
  const v2 = fx.commitLock(repo, { lodash: "4.17.21", "left-pad": "1.3.0" }, "v2");
  fx.dependencies.set(v2, [
    ...fx.dependencies.get(v2)!,
    // What a stand-in for Syft makes of a file named after the secret: a component whose location is that file.
    { name: "settings", version: "1", locations: [`/keys/${SECRET}.json`] },
  ]);
  fx.code.set(v2, [codeFinding({ rule: "javascript_xss_rule-inner-html", ruleAliases: [], title: "Cross-site scripting through innerHTML", severity: "medium", file: "src/view.js", fingerprint: fp(2), cwe: ["CWE-79"] })]);
  fx.infra.set(v2, { baseImages: [NODE] });
  fx.images.set("docker.io/library/node:24-slim", { digest: IMAGE_DIGEST, components: [OPENSSL] });
  fx.advisories.set(`openssl@${OPENSSL.version}`, [DSA]);
  fx.ecosystems.set("openssl", "Debian:12");
  fx.git(repo, "tag", "v2.0");
  const [copy] = await fx.watch("acme/widget");
  fx.later();
  await runScanPass(fx.scanCtx(), { trigger: "cli" });
  return { repo, copy: copy!, v1, v2 };
}

describe("the SBOM view", () => {
  it("names a commit by tag, tip, branch or id, and gives its SBOM and its base images' SBOMs", async () => {
    const { copy, v1, v2 } = await twoReleases();
    expect(resolveCommit(fx.ctx(), copy, "v1.0")).toMatchObject({ commit: v1, refs: [{ kind: "tag", name: "v1.0" }] });
    expect(resolveCommit(fx.ctx(), copy, "tip").commit).toBe(v2);
    expect(resolveCommit(fx.ctx(), copy, "main").commit).toBe(v2);
    // A remote's branch keeps its remote's name, as the watched list shows it.
    expect(toRefName("refs/remotes/gitlab/main")).toEqual({ ref: "refs/remotes/gitlab/main", kind: "branch", name: "gitlab/main" });
    expect(toRefName("refs/heads/main").name).toBe("main");
    expect(resolveCommit(fx.ctx(), copy, v1.slice(0, 9)).commit).toBe(v1);
    expect(() => resolveCommit(fx.ctx(), copy, "v9.9")).toThrow(AppsecExportError);

    const tip = commitSbom(fx.ctx(), copy, "v2.0");
    expect(tip).toMatchObject({ commit: v2, path: "acme/widget", sbom: { generator: { name: "syft" } } });
    expect(tip.images).toEqual([expect.objectContaining({ file: "Dockerfile", image: "docker.io/library/node", reference: "24-slim", digest: IMAGE_DIGEST, sbom: expect.objectContaining({ componentCount: 1 }) })]);
  });
});

describe("the difference between two releases", () => {
  it("lists packages added, removed and changed, base images, and the issues fixed and introduced", async () => {
    const { copy, v1, v2 } = await twoReleases();
    const diff = sbomDiff(fx.ctx(), copy, "v1.0", "v2.0");
    expect(diff).toMatchObject({ comparable: true, from: { commit: v1 }, to: { commit: v2 } });
    expect(diff.packages.added.map((pkg) => pkg.name)).toEqual(["settings", "left-pad"]);
    expect(diff.packages.removed.map((pkg) => pkg.name)).toEqual(["@babel/core"]);
    expect(diff.packages.changed).toEqual([expect.objectContaining({ name: "lodash", manifest: "package-lock.json", from: ["4.17.20"], to: ["4.17.21"] })]);
    expect(diff.images).toEqual({ added: [expect.objectContaining({ image: "docker.io/library/node", reference: "24-slim" })], removed: [], changed: [] });
    expect(diff.issues.compared).toEqual(["dependency", "code", "infrastructure"]);
    expect(diff.issues.fixed.map((issue) => issue.title).sort()).toEqual(
      [
        "@babel/core 7.0.0 CVE-2023-45133",
        "Improper neutralization of directives in dynamically evaluated code ('Eval Injection')",
        "lodash 4.17.20 CVE-2020-28500",
        "lodash 4.17.20 CVE-2021-23337",
      ],
    );
    expect(diff.issues.introduced.map((issue) => [issue.kind, issue.title, issue.where])).toEqual([
      ["dependency", "openssl 3.0.11-1~deb12u1 CVE-2023-5363", "Dockerfile FROM docker.io/library/node"],
      ["code", "Cross-site scripting through innerHTML", "src/view.js"],
    ]);
    // Each issue is the one the Security tab shows.
    const tabIssues = new Set(copyIssues(fx.ctx(), copy).issues.map((issue) => issue.issue));
    for (const issue of [...diff.issues.fixed, ...diff.issues.introduced].filter((entry) => entry.kind === "dependency")) expect(tabIssues.has(issue.issue)).toBe(true);
    // The other way round, fixed and introduced swap.
    const back = sbomDiff(fx.ctx(), copy, "v2.0", "v1.0");
    expect(back.issues.introduced.map((issue) => issue.issue).sort()).toEqual(diff.issues.fixed.map((issue) => issue.issue).sort());
  });

  it("does not compare packages when a commit has no SBOM", async () => {
    const repo = fx.repo("acme/widget");
    fx.commitLock(repo, { lodash: "4.17.20" }, "v1");
    fx.git(repo, "tag", "v1.0");
    fx.failing.set(fx.commitLock(repo, { lodash: "4.17.21" }, "v2"), "syft crashed");
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const diff = sbomDiff(fx.ctx(), copy!, "v1.0", "tip");
    expect(diff).toMatchObject({ comparable: false, packages: { added: [], removed: [], changed: [] }, to: { sbom: null } });
    expect(diff.issues.compared).not.toContain("dependency");
  });
});

describe("exports", () => {
  it("are valid CycloneDX 1.6, SPDX 2.3, SARIF 2.1.0 and OpenVEX 0.2.0, and gitlib's JSON and CSV", async () => {
    const { copy, v1 } = await twoReleases();
    const scrub = exportScrubber(fx.db, fx.appHome);
    const tip = commitSbom(fx.ctx(), copy, "tip");
    const image = tip.images[0]!;

    for (const [sha256, subject] of [
      [commitSbom(fx.ctx(), copy, "v1.0").sbom!.sha256, { kind: "commit", repository: "acme/widget", commit: v1 }],
      [image.sbom!.sha256, { kind: "image", image: image.image, digest: image.digest! }],
    ] as const) {
      const cdx = sbomExport(fx.db, sha256, "cyclonedx", subject, scrub);
      expect(cdx).toMatchObject({ mediaType: "application/vnd.cyclonedx+json" });
      const cdxDoc = JSON.parse(cdx.text);
      expect(schemaErrors("cyclonedx", cdxDoc)).toEqual([]);
      expect(cdxDoc.metadata.component.version).toBe(subject.kind === "commit" ? v1 : IMAGE_DIGEST);
      const spdx = sbomExport(fx.db, sha256, "spdx", subject, scrub);
      const spdxDoc = JSON.parse(spdx.text);
      expect(schemaErrors("spdx", spdxDoc)).toEqual([]);
      // Made the same way every time.
      expect(sbomExport(fx.db, sha256, "spdx", subject, scrub).text).toBe(spdx.text);
    }
    const v1Spdx = JSON.parse(sbomExport(fx.db, commitSbom(fx.ctx(), copy, "v1.0").sbom!.sha256, "spdx", { kind: "commit", repository: "acme/widget", commit: v1 }, scrub).text);
    expect(v1Spdx.packages.find((pkg: { name: string }) => pkg.name === "lodash")).toMatchObject({
      versionInfo: "4.17.20",
      licenseDeclared: "MIT",
      externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: "pkg:npm/lodash@4.17.20" }],
      sourceInfo: "Found in /package-lock.json",
    });

    // A suppression, so OpenVEX has a statement.
    const openssl = copyIssues(fx.ctx(), copy).issues.find((issue) => issue.name === "openssl")!;
    recordStatement(fx.db, openssl.issue, { status: "not_affected", justification: "vulnerable_code_not_in_execute_path", reason: "We never call it." }, { actor: clientActor("cli") });

    for (const scope of [{ copy }, { copy: null }]) {
      const sarif = JSON.parse(findingsExport(fx.ctx(), scope, "sarif", scrub).text);
      expect(schemaErrors("sarif", sarif)).toEqual([]);
      const results = sarif.runs[0].results as { ruleId: string; level: string; suppressions?: unknown[]; properties: { kind: string } }[];
      expect(new Set(results.map((result) => result.properties.kind))).toEqual(new Set(["dependency", "code", "secret"]));
      expect(results.find((result) => result.ruleId === "CVE-2023-5363")).toMatchObject({ level: "error", suppressions: [{ kind: "external", status: "accepted" }] });

      const json = JSON.parse(findingsExport(fx.ctx(), scope, "json", scrub).text);
      expect(json).toMatchObject({ format: "gitlib-findings", version: 1 });
      const secret = json.issues.find((issue: { kind: string }) => issue.kind === "secret");
      expect(secret).toMatchObject({ ruleId: "github-pat", locations: [{ file: "config/settings.py", line: 1 }], triage: { status: "not_rotated" } });
      expect(Object.keys(secret)).not.toContain("hash");

      const csv = findingsExport(fx.ctx(), scope, "csv", scrub);
      const lines = csv.text.split("\r\n").filter(Boolean);
      expect(lines[0]!.split(",")[0]).toBe("repository");
      expect(lines).toHaveLength(json.issues.length + 1);

      const vex = JSON.parse(openVexExport(fx.ctx(), scope, scrub).text);
      expect(schemaErrors("openvex", vex)).toEqual([]);
      expect(vex.statements).toEqual([
        expect.objectContaining({
          vulnerability: { name: "CVE-2023-5363", aliases: ["DSA-5532-1"] },
          status: "not_affected",
          justification: "vulnerable_code_not_in_execute_path",
          impact_statement: "We never call it.",
          products: [{ "@id": "pkg:generic/acme/widget", subcomponents: [{ "@id": "pkg:deb/debian/openssl@3.0.11-1~deb12u1" }] }],
        }),
      ]);
    }

    // OpenVEX as of a time before the statement: none in force then, and OpenVEX needs one.
    expect(() => openVexExport(fx.ctx(), { copy }, scrub, { asOf: "2000-01-01T00:00:00.000Z" })).toThrow(/No triage statement/);
  });

  it("never hold a secret gitlib found: a string with one in it is withheld whole", async () => {
    const { copy, v2 } = await twoReleases();
    const scrub = exportScrubber(fx.db, fx.appHome);
    expect(scrub.active).toBe(true);
    const tip = commitSbom(fx.ctx(), copy, "tip");
    const openssl = copyIssues(fx.ctx(), copy).issues.find((issue) => issue.name === "openssl")!;
    recordStatement(fx.db, openssl.issue, { status: "under_investigation", reason: "Looking." }, { actor: clientActor("cli") });
    // The stored document has the file name (slice 4's known limit); the exports do not.
    const exports = [
      sbomExport(fx.db, tip.sbom!.sha256, "cyclonedx", { kind: "commit", repository: "acme/widget", commit: v2 }, scrub),
      sbomExport(fx.db, tip.sbom!.sha256, "spdx", { kind: "commit", repository: "acme/widget", commit: v2 }, scrub),
      ...(["sarif", "json", "csv"] as const).flatMap((format) => [findingsExport(fx.ctx(), { copy }, format, scrub), findingsExport(fx.ctx(), { copy: null }, format, scrub)]),
      openVexExport(fx.ctx(), { copy: null }, scrub),
    ];
    for (const file of exports) expect(file.text.includes(SECRET), file.fileName).toBe(false);
    expect(exports[0]!.withheld).toBe(1);
    expect(exports[0]!.text).toContain(WITHHELD_TEXT);
    expect(JSON.parse(exports[1]!.text).packages.find((pkg: { name: string }) => pkg.name === "settings").sourceInfo).toBe(WITHHELD_TEXT);
    expect(schemaErrors("cyclonedx", JSON.parse(exports[0]!.text))).toEqual([]);
    expect(schemaErrors("spdx", JSON.parse(exports[1]!.text))).toEqual([]);
  });
});

describe("the export scrubber", () => {
  const key = Buffer.alloc(32, 7);
  const scrub = () => scrubberFor(key, [secretHash(key, SECRET)]);

  it("finds a secret inside paths, quoted text and longer words' edges, and hashes as the runner does", () => {
    expect(candidatePieces(`keys/${SECRET}.json`)).toContain(SECRET);
    for (const text of [`keys/${SECRET}.json`, `token: "${SECRET}"`, `export TOKEN=${SECRET}`, SECRET, `${SECRET} rotate me`]) {
      expect(scrub().text(text), text).toBe(WITHHELD_TEXT);
    }
    for (const text of ["pkg:npm/lodash@4.17.21", "/package-lock.json", `ghp_${"Ex9Po7Rt".repeat(4)}`, ""]) expect(scrub().text(text)).toBe(text);
    const deep = scrub().deep({ a: [{ b: `x/${SECRET}` }], [SECRET]: 1, n: 3 });
    expect(JSON.stringify(deep)).not.toContain(SECRET);
    expect(NO_SECRETS.text(SECRET)).toBe(SECRET);
  });

  it("is a no-op when gitlib has found no secret, and uses the app home's key", async () => {
    const repo = fx.repo("acme/plain");
    fx.commitLock(repo, { lodash: "4.17.21" }, "first");
    await fx.watch("acme/plain");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    expect(exportScrubber(fx.db, fx.appHome).active).toBe(false);
    fx.commitSecret(repo, "a.env", SECRET);
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const scrubber = exportScrubber(fx.db, fx.appHome);
    expect(scrubber).toMatchObject({ active: true, olderKeys: 0 });
    expect(readSecretKey(fx.appHome)).not.toBeNull();
    expect(scrubber.text(`a/${SECRET}`)).toBe(WITHHELD_TEXT);
  });
});

describe("formats' details", () => {
  it("writes SPDX licence expressions only from ids, and CSV fields safe from spreadsheet formulas", () => {
    expect(spdxLicense(["MIT"])).toBe("MIT");
    expect(spdxLicense(["MIT", "Apache-2.0 OR BSD-3-Clause"])).toBe("MIT AND (Apache-2.0 OR BSD-3-Clause)");
    expect(spdxLicense(["Apache License 2.0"])).toBeNull();
    expect(spdxLicense([])).toBeNull();
    expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvField('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvField(null)).toBe("");
    expect(csvField(7.5)).toBe("7.5");
  });

  it("reads the vendored schemas unchanged", () => {
    const dir = path.join(import.meta.dirname, "schemas");
    expect(fs.readdirSync(dir).filter((file) => file.endsWith(".json")).sort()).toEqual([
      "cyclonedx-bom-1.6.schema.json",
      "cyclonedx-jsf-0.82.schema.json",
      "cyclonedx-spdx.schema.json",
      "openvex-0.2.0.schema.json",
      "sarif-2.1.0.schema.json",
      "spdx-2.3.schema.json",
    ]);
  });
});
