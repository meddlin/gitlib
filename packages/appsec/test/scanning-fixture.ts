import { clientActor, isRecord, watchRepos, type JobRequest, type LocalCopyKey, type ScanContext, type UncheckedEcosystem } from "../src/index.js";
import { GHSA_BABEL, GHSA_LODASH, GHSA_LODASH_REDOS, matchResult, osvReport, syftDocument, type FixtureComponent, type ReportPackage } from "./dependencies-fixtures.js";
import { IdentityFixture } from "./identities-fixture.js";
import { FakeScanRunner, SBOM_RESULT } from "./scan-runner-fixtures.js";

/** The npm packages of a small project: lodash 4.17.20 has two advisories, @babel/core 7.0.0 one. */
export const VULNERABLE: FixtureComponent[] = [
  { name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20", locations: ["/package-lock.json"], licenses: ["MIT"] },
  { name: "@babel/core", version: "7.0.0", purl: "pkg:npm/%40babel/core@7.0.0", locations: ["/package-lock.json"], licenses: ["MIT"] },
  { name: "vendored-lib", version: "0.1", locations: ["/vendor/lib.so"], hashes: [{ alg: "SHA-256", content: "ab".repeat(32) }] },
];

/** The same project after upgrading lodash and @babel/core: nothing known. */
export const FIXED: FixtureComponent[] = [
  { name: "lodash", version: "4.17.21", purl: "pkg:npm/lodash@4.17.21", locations: ["/package-lock.json"], licenses: ["MIT"] },
  { name: "@babel/core", version: "7.23.2", purl: "pkg:npm/%40babel/core@7.23.2", locations: ["/package-lock.json"], licenses: ["MIT"] },
];

/** What the fake OSV-Scanner knows, by npm package and version. */
const ADVISORIES: Record<string, Record<string, unknown>[]> = {
  "lodash@4.17.20": [GHSA_LODASH, GHSA_LODASH_REDOS],
  "@babel/core@7.0.0": [GHSA_BABEL],
};

function componentsOf(request: Extract<JobRequest, { type: "match" }>): { name: string; version: string }[] {
  const components = Array.isArray(request.sbom.components) ? request.sbom.components : [];
  return components.flatMap((component) =>
    isRecord(component) && typeof component.name === "string" && typeof component.version === "string" && typeof component.purl === "string"
      ? [{ name: component.name, version: component.version }]
      : [],
  );
}

/**
 * Real git repositories in a gitlib home with appsec on (IdentityFixture), and a fake scan runner whose Syft makes the
 * SBOM `dependencies` says for each commit (VULNERABLE by default) and whose OSV-Scanner reports ADVISORIES.
 */
export class ScanFixture extends IdentityFixture {
  readonly runner = new FakeScanRunner();
  /** The packages each commit's SBOM lists. */
  readonly dependencies = new Map<string, FixtureComponent[]>();
  /** Ecosystems the fake matcher says it had no database for. */
  unchecked: UncheckedEcosystem[] = [];
  /** Commits whose sbom job fails, with the runner's reason. */
  readonly failing = new Map<string, string>();
  /** What the fake OSV-Scanner knows, by `name@version` (ADVISORIES by default); its ecosystem by package name. */
  readonly advisories = new Map<string, Record<string, unknown>[]>(Object.entries(ADVISORIES));
  readonly ecosystems = new Map<string, string>();

  constructor() {
    super();
    this.runner.scriptFor = (request) => {
      if (request.type === "sbom") {
        const failure = this.failing.get(request.commit);
        if (failure !== undefined) {
          return {
            streams: [[{ type: "done", state: "failed", error: failure }]],
            status: { jobId: request.jobId, type: "sbom", state: "failed", queuedAt: "2026-12-14T12:00:00.000Z", error: failure },
            result: null,
          };
        }
        const sbom = syftDocument(this.dependencies.get(request.commit) ?? VULNERABLE);
        return { result: { ...SBOM_RESULT, jobId: request.jobId, repo: request.repo, commit: request.commit, sbom } };
      }
      const packages: ReportPackage[] = componentsOf(request).flatMap(({ name, version }) => {
        const vulnerabilities = this.advisories.get(`${name}@${version}`);
        return vulnerabilities ? [{ name, version, ecosystem: this.ecosystems.get(name) ?? "npm", vulnerabilities }] : [];
      });
      return { result: matchResult(osvReport(packages), { jobId: request.jobId, unchecked: this.unchecked }) };
    };
  }

  scanCtx(reposDir: string = this.gitRoot): ScanContext {
    return { ...this.ctx(), runner: this.runner, reposDir };
  }

  async watch(...selectors: string[]): Promise<LocalCopyKey[]> {
    this.app.refresh();
    const result = await watchRepos(this.ctx(), selectors, { actor: clientActor("cli") });
    return result.added.map((entry) => entry.copy);
  }

  /** The jobs the runner was given, as `type commit-or-sbom`. */
  jobs(): string[] {
    return this.runner.submitted.map((request) => (request.type === "sbom" ? `sbom ${request.repo.path} ${request.commit.slice(0, 7)}` : "match"));
  }
}
