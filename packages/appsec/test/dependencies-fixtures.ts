import { PROJECT_PROPERTY, type CycloneDxDocument, type MatchResult, type OsvDatabase, type SbomResult, type UncheckedEcosystem } from "../src/index.js";
import { COMMIT, DB_SHA, SBOM_RESULT } from "./scan-runner-fixtures.js";

export interface FixtureComponent {
  name: string;
  version?: string;
  purl?: string;
  type?: string;
  locations?: string[];
  licenses?: string[];
  hashes?: { alg: string; content: string }[];
  components?: FixtureComponent[];
  /** The scan runner's evidence that this is the repository's own package (`PROJECT_PROPERTY`). */
  project?: string;
  /** The components this one depends on, for the document's `dependencies`. */
  dependsOn?: Pick<FixtureComponent, "name" | "purl">[];
}

/** The bom-ref `syftDocument` gives a component in run `run`. */
export const bomRefOf = (component: Pick<FixtureComponent, "purl" | "name">, run = 1) =>
  `${component.purl ?? component.name}?package-id=${run}${component.name.length}`;

/**
 * A document shaped like Syft's CycloneDX output. `run` changes what Syft changes from run to run (serial number,
 * timestamp, bom-refs) and reverses the component order, so two runs over the same tree differ only in that noise.
 */
export function syftDocument(components: FixtureComponent[], run = 1): CycloneDxDocument {
  const encode = (component: FixtureComponent): Record<string, unknown> => ({
    "bom-ref": bomRefOf(component, run),
    type: component.type ?? "library",
    name: component.name,
    ...(component.version ? { version: component.version } : {}),
    ...(component.licenses ? { licenses: component.licenses.map((id) => ({ license: { id } })) } : {}),
    ...(component.hashes ? { hashes: component.hashes } : {}),
    ...(component.purl ? { purl: component.purl } : {}),
    properties: [
      { name: "syft:package:foundBy", value: `cataloger-run-${run}` },
      ...(component.locations ?? []).map((value, index) => ({ name: `syft:location:${index}:path`, value })),
      ...(component.project ? [{ name: PROJECT_PROPERTY, value: component.project }] : []),
    ],
    ...(component.components ? { components: component.components.map(encode) } : {}),
  });
  const list = components.map(encode);
  const all = (items: FixtureComponent[]): FixtureComponent[] => items.flatMap((item) => [item, ...all(item.components ?? [])]);
  const dependencies = all(components)
    .filter((component) => component.dependsOn)
    .map((component) => ({ ref: bomRefOf(component, run), dependsOn: component.dependsOn!.map((dependency) => bomRefOf(dependency, run)) }));
  return {
    $schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:00000000-0000-4000-8000-00000000000${run}`,
    version: 1,
    metadata: {
      timestamp: `2026-12-1${run}T10:00:00Z`,
      tools: { components: [{ type: "application", author: "anchore", name: "syft", version: "1.57.2" }] },
      component: { "bom-ref": `source-${run}`, type: "file", name: "octo/demo", version: COMMIT },
    },
    components: run % 2 === 0 ? list.reverse() : list,
    dependencies,
  };
}

/** Packages a small npm project has, plus what Syft adds that is not a package. */
export const PROJECT: FixtureComponent[] = [
  { name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/package-lock.json"], licenses: ["MIT"] },
  { name: "@babel/core", version: "7.0.0", purl: "pkg:npm/%40babel/core@7.0.0", locations: ["/package-lock.json"], licenses: ["MIT"] },
  { name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0", locations: ["/package-lock.json"], licenses: ["WTFPL"] },
  {
    name: "vendored-lib",
    version: "0.1",
    locations: ["/vendor/lib.so"],
    hashes: [{ alg: "SHA-256", content: "AB".repeat(32) }],
  },
  { name: "debian", version: "12", type: "operating-system" },
  { name: "/package.json", type: "file", hashes: [{ alg: "SHA-1", content: "1".repeat(40) }] },
];

/**
 * An npm project whose package-lock.json lists the project itself, as Syft 1.57.2 does (`"name": "api"` gives
 * pkg:npm/api@1.0.0 from the javascript-lock-cataloger, at the lockfile's location), marked by the scan runner; and a
 * Cargo path crate, which Syft lists without a purl.
 */
export const API_ROOT: FixtureComponent = {
  name: "api",
  version: "1.0.0",
  purl: "pkg:npm/api@1.0.0",
  locations: ["/services/api/package-lock.json"],
  licenses: ["MIT"],
  project: "package-lock.json: the root project, a workspace or a local directory",
  dependsOn: [{ name: "lodash", purl: "pkg:npm/lodash@4.17.20" }],
};
export const SERVER_CRATE: FixtureComponent = {
  name: "server",
  version: "0.1.0",
  locations: ["/rust/server/Cargo.lock"],
  project: "Cargo.lock: a path crate, with no source",
};
export const PROJECT_WITH_ROOTS: FixtureComponent[] = [
  API_ROOT,
  { name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/services/api/package-lock.json"], licenses: ["MIT"] },
  SERVER_CRATE,
  { name: "smallvec", version: "1.6.0", purl: "pkg:cargo/smallvec@1.6.0", locations: ["/rust/server/Cargo.lock"] },
];

export function sbomResult(sbom: CycloneDxDocument, jobId = "sbom-1"): SbomResult {
  return { ...SBOM_RESULT, jobId, sbom };
}

export const NPM_DB: OsvDatabase = {
  ecosystem: "npm",
  sha256: DB_SHA,
  sizeBytes: 224_000_000,
  downloadedAt: "2026-12-14T11:00:00.000Z",
  sourceUrl: "https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip",
  feedNewest: { modified: "2026-12-14T10:59:00Z", id: "GHSA-xxxx-yyyy-zzzz" },
};

export const PYPI_DB: OsvDatabase = {
  ecosystem: "PyPI",
  sha256: "e".repeat(64),
  sizeBytes: 39_000_000,
  downloadedAt: "2026-12-14T11:05:00.000Z",
  sourceUrl: "https://osv-vulnerabilities.storage.googleapis.com/PyPI/all.zip",
  feedNewest: null,
};

// ---- OSV records, shaped like the ones OSV-Scanner's JSON output carries ----

/** lodash command injection: GitHub's advisory, aliased to its CVE. CVSS 3.1 base 7.2. */
export const GHSA_LODASH = {
  schema_version: "1.6.0",
  id: "GHSA-35jh-r3h4-6jhm",
  modified: "2024-03-01T12:00:00Z",
  published: "2021-02-15T21:05:44Z",
  aliases: ["CVE-2021-23337"],
  related: [],
  summary: "Command Injection in lodash",
  details: "lodash versions prior to 4.17.21 are vulnerable to Command Injection via the template function.",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" }],
  affected: [
    {
      package: { ecosystem: "npm", name: "lodash", purl: "pkg:npm/lodash" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
    },
  ],
  database_specific: { cwe_ids: ["CWE-77", "CWE-94"], severity: "HIGH", github_reviewed: true },
};

/** lodash ReDoS: CVSS 3.1 base 5.3, labelled MODERATE. */
export const GHSA_LODASH_REDOS = {
  schema_version: "1.6.0",
  id: "GHSA-29mw-wpgm-hmr9",
  modified: "2024-02-20T08:00:00Z",
  published: "2022-01-06T20:30:46Z",
  aliases: ["CVE-2020-28500"],
  summary: "Regular Expression Denial of Service (ReDoS) in lodash",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L" }],
  affected: [{ package: { ecosystem: "npm", name: "lodash" }, ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }] }],
  database_specific: { severity: "MODERATE" },
};

/** An advisory with only a label and no vector. */
export const GHSA_BABEL = {
  id: "GHSA-67hx-6x53-jw92",
  modified: "2024-01-10T00:00:00Z",
  published: "2023-10-16T13:55:36Z",
  aliases: ["CVE-2023-45133"],
  summary: "Babel vulnerable to arbitrary code execution when compiling specifically crafted malicious code",
  severity: [{ type: "CVSS_V4", score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N" }],
  affected: [{ package: { ecosystem: "npm", name: "@babel/core" } }],
  database_specific: { severity: "CRITICAL" },
};

/** `record` with its `modified` time (and anything else) changed: a new version of the same advisory. */
export function revised<T extends { modified: string }>(record: T, changes: Record<string, unknown> & { modified: string }): T {
  return { ...record, ...changes };
}

export interface ReportPackage {
  name: string;
  version: string;
  ecosystem: string;
  vulnerabilities: readonly Record<string, unknown>[];
}

/** OSV-Scanner's `--format json` output for an SBOM. */
export function osvReport(packages: readonly ReportPackage[]): Record<string, unknown> {
  return {
    results: [
      {
        source: { path: "/scratch/jobs/match/bom.cdx.json", type: "sbom" },
        packages: packages.map((pkg) => ({
          package: { name: pkg.name, version: pkg.version, ecosystem: pkg.ecosystem },
          vulnerabilities: pkg.vulnerabilities,
          groups: pkg.vulnerabilities.map((vuln) => ({ ids: [vuln.id], aliases: vuln.aliases ?? [], max_severity: "" })),
        })),
      },
    ],
    experimental_config: { licenses: { summary: false, allowlist: null } },
  };
}

export function matchResult(
  report: Record<string, unknown>,
  values: { databases?: OsvDatabase[]; unchecked?: UncheckedEcosystem[]; outcome?: MatchResult["outcome"]; jobId?: string } = {},
): MatchResult {
  const hasFindings = JSON.stringify(report).includes('"vulnerabilities":[{');
  return {
    jobId: values.jobId ?? "match-1",
    type: "match",
    tool: { name: "osv-scanner", version: "2.7.1" },
    databases: values.databases ?? [NPM_DB],
    unchecked: values.unchecked ?? [],
    outcome: values.outcome ?? (hasFindings ? "vulnerabilities" : "clean"),
    report,
    startedAt: "2026-12-15T12:00:00.000Z",
    finishedAt: "2026-12-15T12:00:11.000Z",
  };
}
