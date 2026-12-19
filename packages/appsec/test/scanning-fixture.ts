import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  clientActor,
  isRecord,
  readSecretKey,
  secretHash,
  watchRepos,
  type BaseImage,
  type CodeFinding,
  type InfrastructureFinding,
  type JobRequest,
  type LocalCopyKey,
  type Rename,
  type RulesInfo,
  type ScanContext,
  type SecretFinding,
  type UncheckedEcosystem,
} from "../src/index.js";
import { GHSA_BABEL, GHSA_LODASH, GHSA_LODASH_REDOS, matchResult, osvReport, syftDocument, type FixtureComponent, type ReportPackage } from "./dependencies-fixtures.js";
import { IdentityFixture } from "./identities-fixture.js";
import { CODE_RESULT, FakeScanRunner, IMAGE_RESULT, INFRA_RESULT, SBOM_RESULT, secretsResult } from "./scan-runner-fixtures.js";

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
  /** What the fake Opengrep finds in each commit (nothing by default). */
  readonly code = new Map<string, CodeFinding[]>();
  /** Commits whose code job fails, with the runner's reason. */
  readonly failingCode = new Map<string, string>();
  /** The rules the fake Opengrep says it ran with. */
  codeRules: RulesInfo = CODE_RESULT.rules;
  /** Versions the fake Syft and Trivy report in their results (the canned ones by default). */
  toolVersions: { syft?: string; trivy?: string } = {};
  /** What the fake infrastructure job finds in each commit, and the base images its Dockerfiles name. */
  readonly infra = new Map<string, { findings?: InfrastructureFinding[]; baseImages?: BaseImage[] }>();
  /** Commits whose infrastructure job fails, with the runner's reason. */
  readonly failingInfra = new Map<string, string>();
  /** What the fake registry and Syft make of each image reference (`image:reference`), or the job's error. */
  readonly images = new Map<string, { digest: string; sizeBytes?: number; components?: FixtureComponent[] } | { error: string }>();
  /** What the fake OSV-Scanner knows, by `name@version` (ADVISORIES by default); its ecosystem by package name. */
  readonly advisories = new Map<string, Record<string, unknown>[]>(Object.entries(ADVISORIES));
  readonly ecosystems = new Map<string, string>();

  /** What the fake Gitleaks finds in each commit's diff (see `commitSecret`). */
  readonly secretsAt = new Map<string, { file: string; line: number; secret: string; rule: string }[]>();
  /** When set, every secrets job fails with this reason. */
  secretsFailure: string | null = null;
  /** When set, every match job fails with it. */
  matchFailure: string | null = null;

  constructor() {
    super();
    this.runner.scriptFor = (request) => {
      const failed = (error: string) => ({
        streams: [[{ type: "done" as const, state: "failed" as const, error }]],
        status: { jobId: request.jobId, type: request.type, state: "failed" as const, queuedAt: "2026-12-14T12:00:00.000Z", error },
        result: null,
      });
      if (request.type === "infrastructure") {
        const failure = this.failingInfra.get(request.commit);
        if (failure !== undefined) return failed(failure);
        const renames = request.base ? this.renamesIn(request.repo.path, request.base, request.commit) : null;
        const found = this.infra.get(request.commit) ?? {};
        return {
          result: {
            ...INFRA_RESULT,
            tools: INFRA_RESULT.tools.map((tool) => (tool.name === "trivy" && this.toolVersions.trivy ? { ...tool, version: this.toolVersions.trivy } : tool)),
            jobId: request.jobId,
            repo: request.repo,
            commit: request.commit,
            findings: found.findings ?? [],
            baseImages: found.baseImages ?? [],
            base: renames === null ? null : request.base!,
            renames,
          },
        };
      }
      if (request.type === "image") {
        const image = this.images.get(`${request.image}:${request.reference}`);
        if (!image) return failed(`${request.image}:${request.reference} was not found`);
        if ("error" in image) return failed(image.error);
        const sizeBytes = image.sizeBytes ?? 50_000_000;
        const outcome = request.knownDigests.includes(image.digest) ? "known" : sizeBytes > request.maxBytes ? "too-large" : "sbom";
        return {
          result: {
            ...IMAGE_RESULT,
            jobId: request.jobId,
            image: request.image,
            reference: request.reference,
            platform: request.platform,
            digest: image.digest,
            indexDigest: null,
            sizeBytes,
            outcome,
            tool: outcome === "sbom" ? { name: "syft", version: "1.57.2" } : null,
            sbom: outcome === "sbom" ? syftDocument(image.components ?? []) : null,
          },
        };
      }
      if (request.type === "code") {
        const failure = this.failingCode.get(request.commit);
        if (failure !== undefined) {
          return {
            streams: [[{ type: "done", state: "failed", error: failure }]],
            status: { jobId: request.jobId, type: "code", state: "failed", queuedAt: "2026-12-14T12:00:00.000Z", error: failure },
            result: null,
          };
        }
        const renames = request.base ? this.renamesIn(request.repo.path, request.base, request.commit) : null;
        return {
          result: {
            ...CODE_RESULT,
            rules: this.codeRules,
            jobId: request.jobId,
            repo: request.repo,
            commit: request.commit,
            findings: this.code.get(request.commit) ?? [],
            base: renames === null ? null : request.base!,
            renames,
          },
        };
      }
      if (request.type === "secrets") {
        const failure = this.secretsFailure ?? this.keyMismatch(request.keyId);
        if (failure !== null) {
          return {
            streams: [[{ type: "done", state: "failed", error: failure }]],
            status: { jobId: request.jobId, type: "secrets", state: "failed", queuedAt: "2026-12-14T12:00:00.000Z", error: failure },
            result: null,
          };
        }
        // Like the runner: the commits in range, read with real git, and the secrets each one added, hashed with the key.
        const repo = path.join(this.gitRoot, request.repo.path);
        const range = this.git(repo, "rev-list", ...request.include, ...request.exclude.map((commit) => `^${commit}`));
        const commits = range === "" ? [] : range.split("\n");
        const key = readSecretKey(this.appHome)!.key;
        const findings: SecretFinding[] = commits.flatMap((commit) =>
          (this.secretsAt.get(commit) ?? []).map((found) => ({
            rule: found.rule,
            description: `A ${found.rule} token`,
            secretHash: secretHash(key, found.secret),
            commit,
            file: found.file,
            startLine: found.line,
            endLine: found.line,
            startColumn: 1,
            endColumn: found.secret.length,
            entropy: 4.5,
            commitDate: "2026-12-14T11:00:00Z",
            tags: [],
            fingerprint: `${commit}:${found.file}:${found.rule}:${found.line}`,
          })),
        );
        return { result: secretsResult(request, findings, commits.length) };
      }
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
        const tool = this.toolVersions.syft ? { name: "syft", version: this.toolVersions.syft } : SBOM_RESULT.tool;
        return { result: { ...SBOM_RESULT, tool, jobId: request.jobId, repo: request.repo, commit: request.commit, sbom } };
      }
      if (request.type !== "match") return undefined;
      if (this.matchFailure !== null) {
        const error = this.matchFailure;
        return {
          streams: [[{ type: "done" as const, state: "failed" as const, error }]],
          status: { jobId: request.jobId, type: "match" as const, state: "failed" as const, queuedAt: "2026-12-14T12:00:00.000Z", error },
          result: null,
        };
      }
      const packages: ReportPackage[] = componentsOf(request).flatMap(({ name, version }) => {
        const vulnerabilities = this.advisories.get(`${name}@${version}`);
        return vulnerabilities ? [{ name, version, ecosystem: this.ecosystems.get(name) ?? "npm", vulnerabilities }] : [];
      });
      return { result: matchResult(osvReport(packages), { jobId: request.jobId, unchecked: this.unchecked }) };
    };
  }

  /** What the runner's rename detection says about a repository under the git root (real git, as the runner runs it). */
  renamesIn(repoPath: string, base: string, commit: string): Rename[] | null {
    const cwd = path.join(this.gitRoot, repoPath);
    try {
      execFileSync("git", ["cat-file", "-e", `${base}^{commit}`], { cwd, stdio: "ignore" });
    } catch {
      return null;
    }
    const out = execFileSync("git", ["diff-tree", "-r", "-z", "--find-renames", "--name-status", base, commit], { cwd, encoding: "utf8" });
    const fields = out.split("\0");
    const renames: Rename[] = [];
    for (let i = 0; i < fields.length; ) {
      const status = fields[i] ?? "";
      if (status === "") {
        i++;
        continue;
      }
      const two = status.startsWith("R") || status.startsWith("C");
      if (status.startsWith("R")) renames.push({ from: fields[i + 1]!, to: fields[i + 2]! });
      i += two ? 3 : 2;
    }
    return renames;
  }

  scanCtx(reposDir: string = this.gitRoot): ScanContext {
    return { ...this.ctx(), runner: this.runner, reposDir };
  }

  async watch(...selectors: string[]): Promise<LocalCopyKey[]> {
    this.app.refresh();
    const result = await watchRepos(this.ctx(), selectors, { actor: clientActor("cli") });
    return result.added.map((entry) => entry.copy);
  }

  /** The jobs the runner was given, as `type commit-or-sbom`; secrets jobs only when `withSecrets`. */
  jobs(options: { withSecrets?: boolean } = {}): string[] {
    return this.runner.submitted.flatMap((request) =>
      request.type === "sbom"
        ? [`sbom ${request.repo.path} ${request.commit.slice(0, 7)}`]
        : request.type === "secrets"
          ? options.withSecrets
            ? [`secrets ${request.repo.path} ${request.include.length}/${request.exclude.length}`]
            : []
          : request.type === "match"
            ? ["match"]
            : [],
    );
  }

  /** The code jobs the runner was given, as `code <path> <commit> [base]`. */
  codeJobs(): string[] {
    return this.runner.submitted.flatMap((request) =>
      request.type === "code" ? [`code ${request.repo.path} ${request.commit.slice(0, 7)}${request.base ? ` since ${request.base.slice(0, 7)}` : ""}`] : [],
    );
  }

  /** Why a secrets job fails for a request hashed with `keyId`: the app home's key is another, or there is none. */
  private keyMismatch(keyId: string): string | null {
    const key = readSecretKey(this.appHome);
    return key === null ? "no key" : key.id === keyId ? null : `key ${key.id} is not ${keyId}`;
  }

  /**
   * Commits `file` with `line` lines, the last holding `secret`, and tells the fake Gitleaks it finds `secret` there.
   * Returns the commit.
   */
  commitSecret(repo: string, file: string, secret: string, options: { rule?: string; before?: string[] } = {}): string {
    const lines = [...(options.before ?? []), `TOKEN = "${secret}"`];
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), `${lines.join("\n")}\n`);
    this.git(repo, "add", file);
    this.git(repo, "commit", "--quiet", "-m", `add ${file}`);
    const commit = this.git(repo, "rev-parse", "HEAD");
    this.secretsAt.set(commit, [...(this.secretsAt.get(commit) ?? []), { file, line: lines.length, secret, rule: options.rule ?? "github-pat" }]);
    return commit;
  }
}
