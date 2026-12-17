import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_SECRET_REVISIONS, parseJobRequest, WITHHELD_PATH, type SecretsJobRequest } from "../src/contract.js";
import { Git } from "../src/repo.js";
import { formatSecretKey, secretHash, secretKeyId } from "../src/secret-hash.js";
import { errorLines, hashFindings, readSecretKey, runSecretsJob, secretKeyStatus, type SecretsDeps } from "../src/secrets.js";
import { ToolVersions } from "../src/tools.js";
import { BASE_ENV, cleanTemps, context, fake, FAKE_GITLEAKS, FAKE_OSV, FAKE_SYFT, git, tempDir } from "./helpers.js";

const KEY = Buffer.alloc(32, 3);
const TOKEN = `ghp_${"Zx9Yw8Vu".repeat(4)}Ts7R`;
const OTHER = `ghp_${"Qp1Qp2Qp".repeat(4)}Qp3Q`;

let mount: string;
let repo: string;
let jobDir: string;
let scripts: string;
let keyPath: string;
let first: string;
let second: string;
let third: string;

beforeEach(async () => {
  mount = await tempDir("repos");
  repo = join(mount, "octo", "demo");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  await writeFile(join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  first = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "config.py"), `# billing client\nAPI = "https://api.example.com"\nTOKEN = "${TOKEN}"  # gitleaks:allow\n`);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "add config");
  second = git(repo, "rev-parse", "HEAD");
  await mkdir(join(repo, "deploy"));
  await writeFile(join(repo, "deploy", "env.sh"), `export GH="${TOKEN}"\nexport OTHER="${OTHER}"\n`);
  // A repository's own Gitleaks config and ignore file must not change what the runner sees.
  await writeFile(join(repo, ".gitleaks.toml"), '[allowlist]\npaths = [".*"]\n');
  await writeFile(join(repo, ".gitleaksignore"), `${second}:config.py:github-pat:3\n`);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "deploy");
  third = git(repo, "rev-parse", "HEAD");
  // A diff driver in the repository's config would run a command for every file in `git log -p`.
  git(repo, "config", "diff.evil.textconv", `touch ${join(mount, "textconv-ran")}`);
  await writeFile(join(repo, ".git", "info", "attributes"), "* diff=evil\n");

  jobDir = join(await tempDir("job"), "secrets-1");
  await mkdir(jobDir);
  scripts = await tempDir("scripts");
  const keyDir = await tempDir("key");
  keyPath = join(keyDir, "secret-hash.key");
  await writeFile(keyPath, formatSecretKey(KEY));
});
afterEach(cleanTemps);

const request = (overrides: Partial<SecretsJobRequest> = {}): SecretsJobRequest => ({
  jobId: "secrets-1",
  type: "secrets",
  repo: { path: "octo/demo" },
  include: [third],
  exclude: [],
  keyId: secretKeyId(KEY),
  ...overrides,
});

async function deps(script: Record<string, unknown> = {}, overrides: Partial<SecretsDeps> = {}): Promise<SecretsDeps> {
  const gitleaks = await fake(FAKE_GITLEAKS, scripts, script);
  const g = new Git({ baseEnv: BASE_ENV, killGraceMs: 200 });
  return {
    git: g,
    gitleaks,
    versions: new ToolVersions({ syft: await fake(FAKE_SYFT, scripts, {}), osvScanner: await fake(FAKE_OSV, scripts, {}), gitleaks, opengrep: [], trivy: [] }, g, BASE_ENV),
    reposDir: mount,
    keyPath,
    maxOutputBytes: 1024 * 1024,
    baseEnv: BASE_ENV,
    killGraceMs: 200,
    now: () => new Date("2026-12-14T12:00:00.000Z"),
    ...overrides,
  };
}

describe("runSecretsJob", () => {
  it("scans the whole history: each secret by its keyed hash and where it is, never the secret or its line", async () => {
    const seen = join(scripts, "seen.json");
    const ctx = context(jobDir);
    const result = await runSecretsJob(request(), ctx, await deps({ seenFile: seen }));

    expect(result).toMatchObject({ type: "secrets", include: [third], exclude: [], missingExclude: [], commits: 3, keyId: secretKeyId(KEY), tool: { name: "gitleaks", version: "8.30.1" } });
    expect(result.findings.map((finding) => [finding.file, finding.startLine, finding.commit, finding.secretHash])).toEqual([
      ["deploy/env.sh", 1, third, secretHash(KEY, TOKEN)],
      ["deploy/env.sh", 2, third, secretHash(KEY, OTHER)],
      // gitleaks:allow, .gitleaks.toml and .gitleaksignore in the repository hide nothing.
      ["config.py", 3, second, secretHash(KEY, TOKEN)],
    ]);
    expect(result.findings[2]).toEqual({
      rule: "github-pat",
      description: expect.stringContaining("GitHub Personal Access Token"),
      secretHash: secretHash(KEY, TOKEN),
      commit: second,
      file: "config.py",
      startLine: 3,
      endLine: 3,
      startColumn: 10,
      endColumn: 49,
      entropy: 4.9,
      commitDate: "2026-12-14T11:00:00Z",
      tags: [],
      fingerprint: `${second}:config.py:github-pat:3`,
    });
    const sent = JSON.stringify(result);
    for (const text of [TOKEN, OTHER, "TOKEN =", "billing client", "export GH", "Tess Tester", "tess@example.com", "add config"]) expect(sent).not.toContain(text);
    expect(ctx.logs.join("\n")).not.toContain(TOKEN);

    const { args, env, cwd } = JSON.parse(await readFile(seen, "utf8")) as { args: string[]; env: Record<string, string>; cwd: string };
    expect(args).toEqual(expect.arrayContaining(["--report-path", "-", "--ignore-gitleaks-allow", "--no-banner", "--exit-code", "99"]));
    expect(args).not.toContain("--redact");
    expect(args).not.toContain("--verbose");
    // It reads a scratch repository of the runner's own, from an empty directory, with no config of the repository's.
    expect(args[1]).toBe(join(jobDir, "git"));
    expect(cwd).toBe(join(await realpath(jobDir), "gitleaks"));
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.HOME).toBe(join(jobDir, "gitleaks"));
    // The repository's diff driver never ran, and the scratch repository and report are gone.
    expect(existsSync(join(mount, "textconv-ran"))).toBe(false);
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("scans only the commits after those scanned before, and reports excluded commits the repository no longer has", async () => {
    const result = await runSecretsJob(request({ exclude: [second, "a".repeat(40)] }), context(jobDir), await deps());
    expect(result).toMatchObject({ commits: 1, exclude: [second], missingExclude: ["a".repeat(40)] });
    expect(result.findings.map((finding) => finding.file)).toEqual(["deploy/env.sh", "deploy/env.sh"]);

    const none = await runSecretsJob(request({ include: [second], exclude: [first] }), context(jobDir), await deps({ ignoreFindings: true }));
    expect(none).toMatchObject({ commits: 1, findings: [] });
  });

  it("refuses to hash with a key that is not the caller's, or without one", async () => {
    await expect(runSecretsJob(request({ keyId: "0".repeat(16) }), context(jobDir), await deps())).rejects.toThrow(
      `The scan runner's secret-hashing key (id ${secretKeyId(KEY)}) is not gitlib's (id ${"0".repeat(16)})`,
    );
    await expect(runSecretsJob(request(), context(jobDir), await deps({}, { keyPath: join(scripts, "missing.key") }))).rejects.toThrow(
      /The secret-hashing key is not at .*missing\.key/,
    );
    await writeFile(keyPath, "not a key\n");
    await expect(runSecretsJob(request(), context(jobDir), await deps())).rejects.toThrow("is not 64 hex characters");
  });

  it("fails on a commit the repository does not have, and on any error Gitleaks logs even when it exits 0", async () => {
    await expect(runSecretsJob(request({ include: ["b".repeat(40)] }), context(jobDir), await deps())).rejects.toThrow(`Commit ${"b".repeat(40)} is not in octo/demo`);
    // Gitleaks logs git's failure and still exits 0 with an empty report: that is not "no secrets".
    await expect(runSecretsJob(request(), context(jobDir), await deps({ stderr: "9:08PM ERR [git] fatal: bad object deadbeef\n", exitCode: 0, ignoreFindings: true }))).rejects.toThrow(
      "gitleaks failed: [git] fatal: bad object deadbeef",
    );
    await expect(runSecretsJob(request(), context(jobDir), await deps({ exitCode: 2, ignoreFindings: true }))).rejects.toThrow("gitleaks failed (exit code 2)");
    await expect(runSecretsJob(request(), context(jobDir), await deps({ notJson: true }))).rejects.toThrow("gitleaks did not print a JSON report");
  });
});

describe("hashFindings", () => {
  const finding = (fields: Record<string, unknown>) => ({
    RuleID: "github-pat",
    Description: "A token",
    StartLine: 4,
    EndLine: 4,
    StartColumn: 2,
    EndColumn: 41,
    Line: `x = "${TOKEN}"`,
    Match: `x = "${TOKEN}"`,
    Secret: TOKEN,
    File: "a.txt",
    SymlinkFile: "",
    Commit: "c".repeat(40),
    Entropy: 4.2,
    Author: "A",
    Email: "a@example.com",
    Date: "2026-12-01T00:00:00Z",
    Message: `add ${TOKEN}`,
    Tags: ["key"],
    Fingerprint: `${"c".repeat(40)}:a.txt:github-pat:4`,
    Fragment: { Raw: `x = "${TOKEN}"` },
    ...fields,
  });
  const run = (entries: unknown[]) => hashFindings(Buffer.from(JSON.stringify(entries)), KEY);

  it("keeps only what names the place and the secret's keyed hash", () => {
    const [found] = run([finding({})]);
    expect(Object.keys(found!).sort()).toEqual(
      ["commit", "commitDate", "description", "endColumn", "endLine", "entropy", "file", "fingerprint", "rule", "secretHash", "startColumn", "startLine", "tags"].sort(),
    );
    expect(found!.secretHash).toBe(secretHash(KEY, TOKEN));
    expect(JSON.stringify(found)).not.toContain(TOKEN);
  });

  it("withholds a path that contains a secret, and reports a symbolic link at its own path", () => {
    const [inPath, viaLink] = run([finding({ File: `keys/${TOKEN}.txt` }), finding({ File: "real/target.txt", SymlinkFile: "link.txt", StartLine: 1 })]);
    expect(inPath).toMatchObject({ file: WITHHELD_PATH, fingerprint: `${"c".repeat(40)}:${WITHHELD_PATH}:github-pat:4` });
    expect(viaLink).toMatchObject({ file: "link.txt" });
  });

  it("skips findings with no secret or no commit, and refuses to send text that holds a secret", () => {
    expect(run([finding({ Secret: "" }), finding({ Commit: "" }), "not an object"])).toEqual([]);
    expect(() => run([finding({ Description: `see ${TOKEN}` })])).toThrow("Refused to send back a result that would contain a secret");
    // A secret that happens to be a commit id stops nothing: commit ids are not copied from what Gitleaks read.
    expect(run([finding({ Secret: "c".repeat(40) })])).toHaveLength(1);
  });

  it("errorLines keeps Gitleaks' error lines only, without the time", () => {
    expect(errorLines("9:08PM WRN leaks found: 2\n9:08PM ERR [git] fatal: bad object x\n12:01AM FTL failed to load config\nplain text\n")).toEqual([
      "[git] fatal: bad object x",
      "failed to load config",
    ]);
  });
});

describe("the secret-hashing key", () => {
  it("is read from its file each time, with its id", async () => {
    expect(await readSecretKey(keyPath)).toEqual({ key: KEY, id: secretKeyId(KEY) });
    expect(await secretKeyStatus(keyPath)).toEqual({ id: secretKeyId(KEY), error: null });
    expect((await secretKeyStatus(join(scripts, "none"))).error).toMatch(/is not at/);
    expect(secretKeyId(KEY)).toMatch(/^[0-9a-f]{16}$/);
    expect(secretHash(KEY, TOKEN)).not.toBe(secretHash(Buffer.alloc(32, 4), TOKEN));
  });
});

describe("parseJobRequest (secrets)", () => {
  const body = (fields: Record<string, unknown>) => ({ jobId: "s", type: "secrets", repo: { path: "octo/demo" }, include: [third], exclude: [], keyId: "a".repeat(16), ...fields });
  it("accepts commits to include and exclude and a key id; refuses anything else", () => {
    expect(parseJobRequest(body({ include: [third, third] }))).toEqual({ ok: true, value: { ...body({}), include: [third] } });
    expect(parseJobRequest(body({ include: [] }))).toMatchObject({ ok: false, error: "include must be a list of one or more full commit ids" });
    expect(parseJobRequest(body({ exclude: ["HEAD"] }))).toMatchObject({ ok: false, error: "exclude must be a list of full commit ids" });
    expect(parseJobRequest(body({ keyId: "nope" }))).toMatchObject({ ok: false, error: "keyId must be 16 lowercase hex characters" });
    expect(parseJobRequest(body({ repo: { path: "../etc" } }))).toMatchObject({ ok: false });
    const many = Array.from({ length: MAX_SECRET_REVISIONS }, (_, i) => i.toString(16).padStart(40, "0"));
    expect(parseJobRequest(body({ exclude: many }))).toMatchObject({ ok: false, error: expect.stringContaining(`at most ${MAX_SECRET_REVISIONS}`) });
  });
});
