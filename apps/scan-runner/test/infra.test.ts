import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InfrastructureJobRequest } from "../src/contract.js";
import { assignFingerprints, linesHash } from "../src/fingerprint.js";
import { runInfrastructureJob, type InfrastructureDeps } from "../src/infra.js";
import { Git } from "../src/repo.js";
import { loadRuleIndex } from "../src/rules.js";
import { ToolVersions } from "../src/tools.js";
import { BASE_ENV, cleanTemps, context, fake, FAKE_OPENGREP, FAKE_TRIVY, git, tempDir } from "./helpers.js";

let mount: string;
let repo: string;
let jobDir: string;
let scripts: string;
let rulesDir: string;

const DOCKERFILE = `FROM node:latest\nRUN apt-get update && apt-get install -y curl\nENV API_TOKEN=not-a-real-token-123\nCMD ["node", "app.js"]\n`;
const COMPOSE = `services:\n  web:\n    image: example/web:1.0\n    privileged: true\n`;
const TERRAFORM = `resource "aws_s3_bucket" "logs" {\n  bucket = "demo-logs"\n}\n`;

beforeEach(async () => {
  mount = await tempDir("repos");
  repo = join(mount, "octo", "demo");
  await mkdir(join(repo, "deploy"), { recursive: true });
  git(repo, "init", "-q");
  await writeFile(join(repo, "Dockerfile"), DOCKERFILE);
  await writeFile(join(repo, "deploy", "Dockerfile.worker"), "ARG BASE=python:3.12-slim\nFROM ${BASE}\nUSER 1000\n");
  await writeFile(join(repo, "docker-compose.yml"), COMPOSE);
  await writeFile(join(repo, "deploy", "main.tf"), TERRAFORM);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "first");
  jobDir = join(await tempDir("job"), "infra-1");
  await mkdir(jobDir);
  scripts = await tempDir("scripts");
  rulesDir = await tempDir("rules");
  await mkdir(join(rulesDir, "compose"), { recursive: true });
  await writeFile(
    join(rulesDir, "index.json"),
    JSON.stringify({
      sources: { compose: { name: "gitlib-compose-rules", version: "1", commit: null } },
      rules: { "gitlib-compose-privileged": { kind: "compose", file: "compose/privileged.yml", licence: "gitlib", aliases: [] } },
    }),
  );
});
afterEach(cleanTemps);

const TRIVY_RESULTS = [
  {
    Target: "Dockerfile",
    Type: "dockerfile",
    Misconfigurations: [
      {
        ID: "DS-0001",
        Namespace: "builtin.dockerfile.DS001",
        Title: "':latest' tag used",
        Description: "When using a 'FROM' statement you should use a specific tag.",
        Severity: "MEDIUM",
        PrimaryURL: "https://avd.aquasec.com/misconfig/ds-0001",
        References: ["https://avd.aquasec.com/misconfig/ds-0001"],
        CauseMetadata: { Provider: "Dockerfile", Service: "general", StartLine: 1, EndLine: 1 },
      },
      { ID: "DS-0002", Namespace: "builtin.dockerfile.DS002", Title: "Image user should not be 'root'", Severity: "HIGH", CauseMetadata: { Provider: "Dockerfile" } },
      {
        ID: "DS-0031",
        Namespace: "builtin.dockerfile.DS031",
        Title: "Secrets passed via `build-args` or envs or copied secret files",
        Severity: "CRITICAL",
        CauseMetadata: { StartLine: 3, EndLine: 3 },
      },
      { ID: "DS-0026", Title: "No HEALTHCHECK defined", Severity: "LOW", Status: "PASS", CauseMetadata: {} },
    ],
  },
  {
    Target: "deploy/main.tf",
    Type: "terraform",
    Misconfigurations: [
      {
        ID: "AWS-0086",
        Namespace: "builtin.aws.s3.aws0086",
        Title: "S3 Access block should block public ACL",
        Severity: "HIGH",
        CauseMetadata: { Resource: "aws_s3_bucket.logs", Provider: "AWS", Service: "s3", StartLine: 1, EndLine: 3 },
      },
    ],
  },
];

async function deps(trivyScript: Record<string, unknown>, opengrepScript: Record<string, unknown> = {}): Promise<InfrastructureDeps> {
  const trivy = await fake(FAKE_TRIVY, scripts, trivyScript);
  const opengrep = await fake(FAKE_OPENGREP, scripts, opengrepScript);
  const g = new Git({ baseEnv: BASE_ENV, killGraceMs: 200 });
  return {
    git: g,
    trivy,
    opengrep,
    versions: new ToolVersions({ syft: [], osvScanner: [], gitleaks: [], opengrep, trivy }, g, BASE_ENV),
    rules: (await loadRuleIndex(rulesDir)).index,
    reposDir: mount,
    maxOutputBytes: 1024 * 1024,
    maxCopyBytes: 10 * 1024 * 1024,
    baseEnv: BASE_ENV,
    killGraceMs: 200,
    now: () => new Date("2026-12-17T12:00:00.000Z"),
  };
}

const request = (overrides: Partial<InfrastructureJobRequest> = {}): InfrastructureJobRequest => ({
  jobId: "infra-1",
  type: "infrastructure",
  repo: { path: "octo/demo" },
  commit: git(repo, "rev-parse", "HEAD"),
  ...overrides,
});

describe("runInfrastructureJob", () => {
  it("runs Trivy offline and the Compose rules, and sends back where each check failed, never the configuration", async () => {
    const seenFile = join(scripts, "trivy-seen.json");
    const result = await runInfrastructureJob(
      request(),
      context(jobDir),
      await deps(
        { seenFile, results: TRIVY_RESULTS },
        {
          results: [
            {
              check_id: "opt.scan-rules.compose.gitlib-compose-privileged",
              path: "docker-compose.yml",
              start: { line: 4, col: 17 },
              end: { line: 4, col: 21 },
              extra: { severity: "ERROR", metadata: { shortDescription: "A Compose service runs privileged", cwe: "CWE-250", "security-severity": "High" }, metavars: { $SERVICE: { abstract_content: "web" } } },
            },
          ],
        },
      ),
    );

    expect(result).toMatchObject({
      type: "infrastructure",
      tools: [
        { name: "trivy", version: "0.77.0" },
        { name: "opengrep", version: "2.1.0" },
      ],
      rules: { name: "gitlib-compose-rules", version: "1", count: 1 },
      errors: {},
      unresolvedImages: [],
    });
    expect(result.findings.map((finding) => [finding.scanner, finding.rule, finding.file, finding.resource, finding.startLine, finding.severity, finding.type])).toEqual([
      // A check about the whole file (no lines) comes first in its file.
      ["trivy", "DS-0002", "Dockerfile", null, null, "high", "dockerfile"],
      ["trivy", "DS-0001", "Dockerfile", null, 1, "medium", "dockerfile"],
      ["trivy", "AWS-0086", "deploy/main.tf", "aws_s3_bucket.logs", 1, "high", "terraform"],
      ["opengrep", "gitlib-compose-privileged", "docker-compose.yml", "web", 4, "high", "compose"],
    ]);
    // The check about secrets in the Dockerfile is left out, and so is a check that passed.
    expect(result.findings.some((finding) => finding.rule === "DS-0031" || finding.rule === "DS-0026")).toBe(false);
    const latest = result.findings.find((finding) => finding.rule === "DS-0001")!;
    expect(latest).toMatchObject({
      ruleAliases: ["builtin.dockerfile.DS001"],
      title: "':latest' tag used",
      description: "When using a 'FROM' statement you should use a specific tag.",
      references: ["https://avd.aquasec.com/misconfig/ds-0001"],
      fingerprint: assignFingerprints([{ file: "Dockerfile", rule: "DS-0001", startLine: 1, startColumn: 0, hash: linesHash("FROM node:latest") }])[0],
    });
    expect(result.findings.find((finding) => finding.rule === "DS-0002")!.fingerprint).toBeNull();
    // Nothing Trivy or Opengrep read from the files comes back: not the lines, not Trivy's message, not the secret.
    const text = JSON.stringify(result);
    for (const leaked of ["Fix this", "not-a-real-token", "apt-get", "demo-logs", "privileged: true", "Do not do this"]) expect(text).not.toContain(leaked);

    // The base images both Dockerfiles name, the build argument's default filled in.
    expect(result.baseImages.map((image) => [image.file, image.line, image.image, image.tag, image.final])).toEqual([
      ["Dockerfile", 1, "docker.io/library/node", "latest", true],
      ["deploy/Dockerfile.worker", 2, "docker.io/library/python", "3.12-slim", true],
    ]);

    const seen = JSON.parse(await readFile(seenFile, "utf8")) as { args: string[]; env: Record<string, string>; target: string };
    expect(seen.args.slice(0, 3)).toEqual(["config", "--format", "json"]);
    for (const flag of ["--skip-check-update", "--skip-version-check", "--disable-telemetry"]) expect(seen.args).toContain(flag);
    expect(seen.target).toBe(join(jobDir, "src"));
    expect(seen.env).not.toHaveProperty("SECRET_TOKEN");
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("follows renames since the base commit, and fails with Trivy's first line when it fails", async () => {
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "mv", "docker-compose.yml", "compose.yaml");
    git(repo, "commit", "-qm", "rename");
    const result = await runInfrastructureJob(request({ base }), context(jobDir), await deps({ results: [] }));
    expect(result).toMatchObject({ base, renames: [{ from: "docker-compose.yml", to: "compose.yaml" }] });

    await expect(runInfrastructureJob(request(), context(jobDir), await deps({ exitCode: 1, noReport: true, stderr: "FATAL\tscan error: boom\nmore" }))).rejects.toThrow(
      "trivy failed: FATAL\tscan error: boom",
    );
  });
});
