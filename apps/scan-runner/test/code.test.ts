import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodeJobRequest } from "../src/contract.js";
import { runCodeJob, type CodeDeps } from "../src/code.js";
import { assignFingerprints, linesHash } from "../src/fingerprint.js";
import { Git, parseRenames } from "../src/repo.js";
import { loadRuleIndex } from "../src/rules.js";
import { ToolVersions } from "../src/tools.js";
import { BASE_ENV, cleanTemps, context, fake, FAKE_OPENGREP, git, tempDir } from "./helpers.js";

const EVAL = "javascript_eval_rule-eval-with-expression";
const SECRET = "java_password_rule-HardcodePassword";

let mount: string;
let repo: string;
let jobDir: string;
let scripts: string;
let rulesDir: string;

/** The rules folder an image carries: index.json and the code rules (only their ids matter to the runner). */
async function writeRules(): Promise<string> {
  const dir = await tempDir("rules");
  await mkdir(join(dir, "code"), { recursive: true });
  await writeFile(
    join(dir, "index.json"),
    JSON.stringify({
      sources: { code: { name: "gitlab-sast-rules", version: "v2.10.3", commit: "0b2d308160562fa28e2c6326f44bf03d3995c6e7" } },
      rules: {
        [EVAL]: { kind: "code", file: "code/javascript/eval/rule-eval-with-expression.yml", licence: "MIT", aliases: ["eslint.detect-eval-with-expression"] },
        "fake-rule": { kind: "code", file: "code/fake.yml", licence: "MIT", aliases: [] },
        [SECRET]: { kind: "code", file: "code/java/password/rule-HardcodePassword.yml", licence: "MIT", aliases: [] },
      },
    }),
  );
  return dir;
}

beforeEach(async () => {
  mount = await tempDir("repos");
  repo = join(mount, "octo", "demo");
  await mkdir(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q");
  jobDir = join(await tempDir("job"), "code-1");
  await mkdir(jobDir);
  scripts = await tempDir("scripts");
  rulesDir = await writeRules();
});
afterEach(cleanTemps);

async function commitFiles(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", message);
  return git(repo, "rev-parse", "HEAD");
}

const request = (commit: string, overrides: Partial<CodeJobRequest> = {}): CodeJobRequest => ({ jobId: "code-1", type: "code", repo: { path: "octo/demo" }, commit, ...overrides });

async function deps(script: Record<string, unknown>): Promise<CodeDeps> {
  const opengrep = await fake(FAKE_OPENGREP, scripts, script);
  const g = new Git({ baseEnv: BASE_ENV, killGraceMs: 200 });
  return {
    git: g,
    opengrep,
    versions: new ToolVersions({ syft: [], osvScanner: [], gitleaks: [], opengrep, trivy: [] }, g, BASE_ENV),
    rules: (await loadRuleIndex(rulesDir)).index,
    reposDir: mount,
    maxOutputBytes: 1024 * 1024,
    maxCopyBytes: 10 * 1024 * 1024,
    baseEnv: BASE_ENV,
    killGraceMs: 200,
    now: () => new Date("2026-12-17T12:00:00.000Z"),
  };
}

const APP = `const express = require("express");
const app = express();
app.get("/run", (req, res) => {
  res.send(String(eval(req.query.code)));
});
`;

describe("runCodeJob", () => {
  it("runs opengrep over a clean copy with the image's rules and sends back where each rule matched, never the code", async () => {
    const commit = await commitFiles({ "src/app.js": APP }, "first");
    const seenFile = join(scripts, "seen.json");
    const ctx = context(jobDir);
    const result = await runCodeJob(
      request(commit),
      ctx,
      await deps({
        seenFile,
        results: [
          {
            check_id: `opt.scan-rules.code.javascript.eval.${EVAL}`,
            path: "src/app.js",
            start: { line: 4, col: 19, offset: 0 },
            end: { line: 4, col: 40, offset: 0 },
            extra: {
              severity: "WARNING",
              metadata: {
                shortDescription: "Improper neutralization of directives in dynamically evaluated code ('Eval Injection')",
                cwe: "CWE-95",
                owasp: ["A03:2021-Injection"],
                "security-severity": "High",
                "source-rule-url": "https://github.com/nodesecurity/eslint-plugin-security/blob/master/rules/detect-eval-with-expression.js",
              },
            },
          },
        ],
        errors: [
          { type: "Syntax error", message: "at line 3: const password = 'hunter2'", path: "/src/broken.js" },
          { type: "Syntax error", message: "x", path: "/src/other.js" },
          { type: "Timeout", message: "y" },
        ],
      }),
    );

    expect(result).toMatchObject({
      jobId: "code-1",
      type: "code",
      commit,
      tool: { name: "opengrep", version: "2.1.0" },
      rules: { name: "gitlab-sast-rules", version: "v2.10.3", commit: "0b2d308160562fa28e2c6326f44bf03d3995c6e7", count: 3 },
      errors: { "Syntax error": 2, Timeout: 1 },
      base: null,
      renames: null,
      skippedSymlinks: 0,
    });
    expect(result.findings).toEqual([
      {
        rule: EVAL,
        ruleAliases: ["eslint.detect-eval-with-expression"],
        title: "Improper neutralization of directives in dynamically evaluated code ('Eval Injection')",
        severity: "high",
        file: "src/app.js",
        startLine: 4,
        endLine: 4,
        startColumn: 19,
        endColumn: 40,
        fingerprint: assignFingerprints([{ file: "src/app.js", rule: EVAL, startLine: 4, startColumn: 19, hash: linesHash(`  res.send(String(eval(req.query.code)));`) }])[0],
        cwe: ["CWE-95"],
        owasp: ["A03:2021-Injection"],
        references: ["https://github.com/nodesecurity/eslint-plugin-security/blob/master/rules/detect-eval-with-expression.js"],
      },
    ]);
    // Nothing Opengrep read from the file comes back: not the matched code, its message, its metavariables, or the
    // text of its errors.
    const text = JSON.stringify(result);
    for (const leaked of ["eval(req.query.code)", "Do not do this", "hunter2", "f".repeat(64)]) expect(text).not.toContain(leaked);

    const seen = JSON.parse(await readFile(seenFile, "utf8")) as { args: string[]; env: Record<string, string>; cwd: string; target: string; config: string };
    expect(seen.config).toBe(join(rulesDir, "code"));
    expect(seen.target).toBe(join(jobDir, "src"));
    expect(seen.args).toContain("--json");
    expect(seen.args).toContain("--disable-version-check");
    // Not run inside the copy, with a scrubbed environment and an empty home of its own.
    expect(seen.cwd.startsWith(join(jobDir, "src"))).toBe(false);
    expect(seen.env).not.toHaveProperty("SECRET_TOKEN");
    expect(seen.env.HOME?.startsWith(jobDir)).toBe(true);
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("gives a finding the same fingerprint when it moves or is reformatted, and a new one when its code changes", async () => {
    const script = { matchText: "eval(" };
    const fingerprintsOf = async (files: Record<string, string>) => {
      const commit = await commitFiles(files, `commit ${Math.random()}`);
      const result = await runCodeJob(request(commit), context(jobDir), await deps(script));
      return result.findings.map((finding) => [finding.file, finding.startLine, finding.fingerprint] as const);
    };
    const first = await fingerprintsOf({ "src/run.js": "run(eval(input));\nlog(eval(input));\n" });
    // Two different matches, two fingerprints.
    expect(first).toHaveLength(2);
    expect(first[0]![2]).not.toBe(first[1]![2]);

    // Lines added above and the code reindented: same fingerprints, new lines.
    const moved = await fingerprintsOf({ "src/run.js": "// a comment\n\n  run( eval(input) );\n    log(eval(  input));\n" });
    expect(moved.map(([, line, fingerprint]) => [line, fingerprint])).toEqual([
      [3, first[0]![2]],
      [4, first[1]![2]],
    ]);

    // Two identical matches in one file are two findings: the second counts the first.
    const twice = await fingerprintsOf({ "src/run.js": "run(eval(input));\nrun(eval(input));\n" });
    expect(twice[0]![2]).toBe(first[0]![2]);
    expect(twice[1]![2]).not.toBe(twice[0]![2]);

    // Changed code: a new fingerprint.
    const changed = await fingerprintsOf({ "src/run.js": "run(eval(other));\n" });
    expect(changed[0]![2]).not.toBe(first[0]![2]);
  });

  it("ignores the repository's own .semgrepignore files, so a committed one can't hide code from the scan", async () => {
    const commit = await commitFiles({ ".semgrepignore": "src/\n", "lib/.semgrepignore": "x\n", "src/app.js": APP }, "hide src");
    const ctx = context(jobDir);
    const result = await runCodeJob(request(commit), ctx, await deps({ matchText: "eval(" }));
    expect(result.findings.map((finding) => finding.file)).toEqual(["src/app.js"]);
    expect(ctx.logs).toContain("Ignored the repository's own .semgrepignore, lib/.semgrepignore: Opengrep's default skip list applies");
  });

  it("names the files renamed since the base commit, and ignores a base the repository does not have", async () => {
    const base = await commitFiles({ "src/app.js": APP, "README.md": "hello\n" }, "first");
    await rename(join(repo, "src", "app.js"), join(repo, "src", "server.js"));
    const commit = await commitFiles({}, "rename");

    const result = await runCodeJob(request(commit, { base }), context(jobDir), await deps({}));
    expect(result).toMatchObject({ base, renames: [{ from: "src/app.js", to: "src/server.js" }] });

    const unknown = await runCodeJob(request(commit, { base: "a".repeat(40) }), context(jobDir), await deps({}));
    expect(unknown).toMatchObject({ base: null, renames: null });
  });

  it("leaves out results of rules about secrets and of rules it does not know", async () => {
    const commit = await commitFiles({ "src/A.java": 'String password = "hunter2";\n', "src/app.js": APP }, "first");
    const result = await runCodeJob(
      request(commit),
      context(jobDir),
      await deps({
        results: [
          { check_id: `opt.scan-rules.code.java.${SECRET}`, path: "src/A.java", start: { line: 1, col: 1 }, end: { line: 1, col: 10 }, extra: { severity: "ERROR", metadata: { cwe: "CWE-259: Use of Hard-coded Password" } } },
          { check_id: "somewhere.else.unknown-rule", path: "src/app.js", start: { line: 4, col: 1 }, end: { line: 4, col: 5 }, extra: { severity: "ERROR", metadata: {} } },
        ],
      }),
    );
    expect(result.findings).toEqual([]);
  });

  it("fails with the first line opengrep printed when it gives no report", async () => {
    const commit = await commitFiles({ "src/app.js": APP }, "first");
    await expect(runCodeJob(request(commit), context(jobDir), await deps({ notJson: true, exitCode: 7, stderr: "invalid configuration file found\nmore" }))).rejects.toThrow(
      "opengrep failed: invalid configuration file found",
    );
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("fails when the image has no code rules", async () => {
    const commit = await commitFiles({ "src/app.js": APP }, "first");
    rulesDir = await tempDir("empty-rules");
    await expect(runCodeJob(request(commit), context(jobDir), await deps({}))).rejects.toThrow("has no code rules");
  });
});

describe("the rules index", () => {
  it("names a rule by its own id, whatever folder Opengrep puts in front of it", async () => {
    const { index, error } = await loadRuleIndex(rulesDir);
    expect(error).toBeNull();
    expect(index.ruleOf(`opt.scan-rules.code.javascript.eval.${EVAL}`)?.id).toBe(EVAL);
    expect(index.ruleOf(EVAL)?.aliases).toEqual(["eslint.detect-eval-with-expression"]);
    expect(index.ruleOf("opt.scan-rules.code.nothing")).toBeNull();
    expect(index.info("code")).toEqual({ name: "gitlab-sast-rules", version: "v2.10.3", commit: "0b2d308160562fa28e2c6326f44bf03d3995c6e7", count: 3 });
    expect(index.info("compose")).toBeNull();
  });

  it("is empty, with the reason, when the image has none", async () => {
    const { index, error } = await loadRuleIndex(join(rulesDir, "missing"));
    expect(error).toContain("could not be read");
    expect(index.info("code")).toBeNull();
  });
});

describe("parseRenames", () => {
  it("reads renames out of diff-tree's NUL-separated name-status output", () => {
    expect(parseRenames("M\0a.txt\0R087\0old/a.js\0new/a.js\0C100\0x\0y\0D\0gone.txt\0")).toEqual([{ from: "old/a.js", to: "new/a.js" }]);
    expect(parseRenames("")).toEqual([]);
  });
});
