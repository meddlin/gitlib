import fs from "node:fs";
import path from "node:path";
import { isRecord, type JobRequest } from "../src/index.js";
import { GHSA_BABEL, GHSA_LODASH, GHSA_LODASH_REDOS, matchResult, osvReport, type FixtureComponent, type ReportPackage } from "./dependencies-fixtures.js";
import { ScanFixture } from "./scanning-fixture.js";

/** package-lock.json listing `packages` (name → version). */
export function packageLock(packages: Record<string, string>): string {
  const entries = Object.fromEntries(Object.entries(packages).map(([name, version]) => [`node_modules/${name}`, { version }]));
  return `${JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, ...entries } }, null, 2)}\n`;
}

/** The SBOM Syft would make of a commit whose package-lock.json lists `packages`. */
export function lockComponents(packages: Record<string, string>): FixtureComponent[] {
  return Object.entries(packages).map(([name, version]) => ({
    name,
    version,
    purl: `pkg:npm/${name.replace("@", "%40")}@${version}`,
    locations: ["/package-lock.json"],
    licenses: ["MIT"],
  }));
}

/**
 * ScanFixture with a matcher whose advisories a test can change (`advisories`, by `name@version`), and commits that
 * carry a real package-lock.json, so "since when" has history to read.
 */
export class ReportFixture extends ScanFixture {
  readonly advisories = new Map<string, Record<string, unknown>[]>([
    ["lodash@4.17.20", [GHSA_LODASH, GHSA_LODASH_REDOS]],
    ["@babel/core@7.0.0", [GHSA_BABEL]],
  ]);

  constructor() {
    super();
    const sbomScript = this.runner.scriptFor;
    this.runner.scriptFor = (request: JobRequest) => {
      if (request.type === "sbom") return sbomScript?.(request);
      const components = Array.isArray(request.sbom.components) ? request.sbom.components : [];
      const packages: ReportPackage[] = components.flatMap((component) => {
        if (!isRecord(component) || typeof component.name !== "string" || typeof component.version !== "string" || typeof component.purl !== "string") return [];
        const vulnerabilities = this.advisories.get(`${component.name}@${component.version}`);
        return vulnerabilities ? [{ name: component.name, version: component.version, ecosystem: "npm", vulnerabilities }] : [];
      });
      return { result: matchResult(osvReport(packages), { jobId: request.jobId, unchecked: this.unchecked }) };
    };
  }

  /** Commits package-lock.json listing `packages` to `repo` (and says the commit's SBOM lists them), returning the commit. */
  commitLock(repo: string, packages: Record<string, string>, message: string): string {
    fs.writeFileSync(path.join(repo, "package-lock.json"), packageLock(packages));
    this.git(repo, "add", "package-lock.json");
    const commit = this.commit(repo, message);
    this.dependencies.set(commit, lockComponents(packages));
    return commit;
  }

  /** A commit that changes nothing in the lockfile: its SBOM is the one before it. */
  commitOther(repo: string, message: string, packages: Record<string, string>): string {
    const commit = this.commit(repo, message);
    this.dependencies.set(commit, lockComponents(packages));
    return commit;
  }

  /**
   * Moves the clock `ms` past the newest recording. (Recorded times run a little ahead of a clock that stands still:
   * each recording is 1 ms after the one before.)
   */
  later(ms = 60_000): string {
    const newest = this.db.listRuns({ limit: 1 })[0];
    const base = Math.max(this.db.now().getTime(), Date.parse(newest?.endedAt ?? newest?.startedAt ?? this.db.now().toISOString()));
    const time = new Date(base + ms).toISOString();
    this.clock.set(time);
    return time;
  }
}
