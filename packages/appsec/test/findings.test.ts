import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allIssuesOverview,
  clientActor,
  copyFindingIssues,
  copyScanResults,
  currentScanners,
  findingsOutdated,
  sbomOutdated,
  FINDING_OBSERVATIONS,
  findingIssueDetail,
  normaliseFindings,
  recordRuleAlias,
  recordStatement,
  resolveIssue,
  RULE_ALIASES,
  ruleAliases,
  runScanPass,
  scanAttemptsOf,
  scanRules,
  splitIssue,
  syncIssues,
  withdrawRuleAlias,
  type CodeFinding,
  type FindingIssue,
} from "../src/index.js";
import { HEALTH } from "./scan-runner-fixtures.js";
import { ScanFixture } from "./scanning-fixture.js";

let fx: ScanFixture;
beforeEach(() => {
  fx = new ScanFixture();
});
afterEach(() => fx.cleanup());

const EVAL = "javascript_eval_rule-eval-with-expression";
const fp = (n: number) => n.toString(16).padStart(64, "0");

/** A finding as the scan runner sends it: where, and a fingerprint, never code. */
function finding(overrides: Partial<CodeFinding> = {}): CodeFinding {
  return {
    rule: EVAL,
    ruleAliases: ["eslint.detect-eval-with-expression"],
    title: "Improper neutralization of directives in dynamically evaluated code ('Eval Injection')",
    severity: "high",
    file: "src/app.js",
    startLine: 4,
    endLine: 4,
    startColumn: 19,
    endColumn: 40,
    fingerprint: fp(1),
    cwe: ["CWE-95"],
    owasp: ["A03:2021-Injection"],
    references: ["https://example.com/eval"],
    ...overrides,
  };
}

/** Writes and commits `files` in the repo, returning the commit. */
function commitFiles(repo: string, files: Record<string, string | null>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(repo, file);
    if (text === null) fs.rmSync(full);
    else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
  }
  fx.git(repo, "add", "-A");
  fx.git(repo, "commit", "--quiet", "-m", message);
  return fx.git(repo, "rev-parse", "HEAD");
}

const CODE = "res.send(String(eval(req.query.code)));\n";
const open = (issues: readonly FindingIssue[]) => issues.filter((issue) => issue.state === "open");

describe("code findings", () => {
  it("are scanned with each commit, stored once per content, and become one issue per rule, file and fingerprint", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { "src/app.js": `// app\n\n\n${CODE}`, "src/other.js": CODE }, "code");
    fx.code.set(tip, [
      finding(),
      finding({ file: "src/other.js", startLine: 1, endLine: 1 }),
      finding({ rule: "python_crypto_rule-hash-md5", ruleAliases: [], title: "Use of a broken hash (MD5)", severity: "medium", fingerprint: fp(2), startLine: 2, endLine: 2 }),
    ]);
    const [copy] = await fx.watch("acme/widget");

    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.copies[0]).toMatchObject({ status: "scanned", code: [{ commit: tip, findings: 3 }], codeFailed: [] });
    expect(fx.codeJobs()).toEqual([`code acme/widget ${tip.slice(0, 7)}`]);
    // Sorted at the end of the pass, with the fixture's dependency findings.
    expect(pass.issues).toMatchObject({ recordingId: expect.any(Number) });

    const scans = scanAttemptsOf(fx.db, copy!).filter((attempt) => attempt.scanner === "code");
    expect(scans).toEqual([expect.objectContaining({ commit: tip, outcome: "ok", source: "opengrep 2.1.0 (gitlab-sast-rules v2.10.3)", findings: 3 })]);
    expect(fx.rows(FINDING_OBSERVATIONS.table).filter((row) => row.kind === "code")).toEqual([
      expect.objectContaining({ copy, commit_sha: tip, kind: "code", base_commit: null, renames: null, tools: JSON.stringify([{ name: "opengrep", version: "2.1.0" }]) }),
    ]);
    expect(fx.rows("finding_sets").filter((row) => row.kind === "code")).toEqual([expect.objectContaining({ kind: "code", finding_count: 3 })]);
    expect(fx.rows("scan_rules").map((row) => row.rule)).toEqual(["python_crypto_rule-hash-md5", EVAL]);

    const view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.unsorted).toBe(0);
    // Most severe first; issues found together are in key order, so sort the two high ones by file to compare.
    const listed = view.issues.map((issue) => [issue.title, issue.severity.level, issue.file, issue.locations[0]?.startLine, issue.state]);
    expect([...listed.slice(0, 2).sort((a, b) => String(a[2]).localeCompare(String(b[2]))), listed[2]]).toEqual([
      ["Improper neutralization of directives in dynamically evaluated code ('Eval Injection')", "high", "src/app.js", 4, "open"],
      ["Improper neutralization of directives in dynamically evaluated code ('Eval Injection')", "high", "src/other.js", 1, "open"],
      ["Use of a broken hash (MD5)", "medium", "src/app.js", 2, "open"],
    ]);
    expect(view.issues.find((issue) => issue.file === "src/app.js" && issue.rule === EVAL)).toMatchObject({
      kind: "code",
      scanner: "opengrep",
      cwe: ["CWE-95"],
      tip: true,
      occurrences: 1,
    });

    // What the repo's Security tab reads about the commit's code scan.
    const commit = copyScanResults(fx.ctx(), copy!)!.commits[0]!;
    expect(commit.code).toMatchObject({ findings: 3, observation: expect.objectContaining({ set: expect.stringMatching(/^[0-9a-f]{64}$/) }) });

    // The overview counts code issues beside dependency issues.
    const overview = allIssuesOverview(fx.ctx());
    expect(overview.kinds.find((kind) => kind.kind === "code")).toMatchObject({ total: 3, suppressed: 0, open: { high: 2, medium: 1 } });
    expect(overview.findings).toHaveLength(3);

    // The code itself is never stored.
    expect(fx.allText()).not.toContain("eval(req.query.code)");
  });

  it("keep their issue when the code moves, when the file is renamed, and are gone when fixed", async () => {
    const repo = fx.repo("acme/widget");
    const first = commitFiles(repo, { "src/app.js": `${CODE}` }, "code");
    fx.code.set(first, [finding({ startLine: 1, endLine: 1 })]);
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const [issue] = copyFindingIssues(fx.ctx(), copy!, "code").issues;

    // Lines added above it: same fingerprint, a new set of findings, the same issue.
    const moved = commitFiles(repo, { "src/app.js": `// header\n\n${CODE}` }, "move");
    fx.code.set(moved, [finding({ startLine: 3, endLine: 3 })]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(fx.codeJobs()).toEqual([`code acme/widget ${first.slice(0, 7)}`, `code acme/widget ${moved.slice(0, 7)} since ${first.slice(0, 7)}`]);
    let view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.issues.map((each) => [each.issue, each.locations[0]?.startLine])).toEqual([[issue!.issue, 3]]);
    expect(view.gone).toEqual([]);

    // The file renamed: the runner names the rename since the copy's previous code scan, and the issue follows it.
    fx.git(repo, "mv", "src/app.js", "src/server.js");
    const renamed = commitFiles(repo, {}, "rename");
    fx.code.set(renamed, [finding({ file: "src/server.js", startLine: 3, endLine: 3 })]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(fx.rows(FINDING_OBSERVATIONS.table).filter((row) => row.kind === "code").at(-1)).toMatchObject({
      base_commit: moved,
      renames: JSON.stringify([{ from: "src/app.js", to: "src/server.js" }]),
    });
    view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.issues.map((each) => [each.issue, each.file, each.firstFile])).toEqual([[issue!.issue, "src/server.js", "src/app.js"]]);

    // Renamed again: the issue still follows it, through the occurrence at the middle name.
    fs.mkdirSync(path.join(repo, "lib"));
    fx.git(repo, "mv", "src/server.js", "lib/server.js");
    const again = commitFiles(repo, {}, "rename again");
    fx.code.set(again, [finding({ file: "lib/server.js", startLine: 3, endLine: 3 })]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(copyFindingIssues(fx.ctx(), copy!, "code").issues.map((each) => [each.issue, each.file])).toEqual([[issue!.issue, "lib/server.js"]]);

    // A different fingerprint in the same file is a new issue; the fixed one is gone.
    const fixed = commitFiles(repo, { "lib/server.js": "res.send(escape(req.query.code));\n" }, "fix");
    fx.code.set(fixed, [finding({ file: "lib/server.js", startLine: 1, endLine: 1, fingerprint: fp(9) })]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.issues).toHaveLength(1);
    expect(view.issues[0]!.issue).not.toBe(issue!.issue);
    expect(view.gone.map((each) => each.issue)).toEqual([issue!.issue]);
    expect(view.gone[0]).toMatchObject({ state: "gone", firstFile: "src/app.js" });
  });

  it("keep their issue when a rules upgrade renames the rule, recording the alias", async () => {
    const repo = fx.repo("acme/widget");
    const first = commitFiles(repo, { "src/app.js": CODE }, "code");
    fx.codeRules = { name: "gitlab-sast-rules", version: "v2.10.3", commit: null, count: 400 };
    fx.code.set(first, [finding({ rule: "javascript_eval_rule-old-name", ruleAliases: ["eslint.detect-eval-with-expression"] })]);
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const [issue] = copyFindingIssues(fx.ctx(), copy!, "code").issues;

    // Newer rules: the same rule under a new id, with the same stable id.
    const next = commitFiles(repo, { "README.md": "readme\n" }, "next");
    fx.codeRules = { name: "gitlab-sast-rules", version: "v2.11.0", commit: null, count: 401 };
    fx.code.set(next, [finding({ rule: EVAL, ruleAliases: ["eslint.detect-eval-with-expression"] })]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    expect(ruleAliases(fx.db)).toEqual([
      expect.objectContaining({ scanner: "opengrep", rule: EVAL, aliasOf: "javascript_eval_rule-old-name", actor: "job:scan", reason: expect.stringContaining("eslint.detect-eval-with-expression") }),
    ]);
    const view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.issues.map((each) => [each.issue, each.rule, each.rules])).toEqual([[issue!.issue, "javascript_eval_rule-old-name", [EVAL]]]);
    expect(scanRules(fx.db).map((rule) => [rule.rule, rule.rulesVersion])).toEqual([
      [EVAL, "gitlab-sast-rules v2.11.0"],
      ["javascript_eval_rule-old-name", "gitlab-sast-rules v2.10.3"],
    ]);
  });

  it("does not alias sibling rules of one rules version that share a stable id, and takes aliases you record", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { "src/app.js": CODE }, "code");
    fx.code.set(tip, [finding({ rule: "rule-a", ruleAliases: ["shared.id"] }), finding({ rule: "rule-b", ruleAliases: ["shared.id"], fingerprint: fp(3) })]);
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(ruleAliases(fx.db)).toEqual([]);
    expect(copyFindingIssues(fx.ctx(), copy!, "code").issues).toHaveLength(2);

    const actor = clientActor("cli");
    recordRuleAlias(fx.db, { scanner: "opengrep", rule: "rule-c", aliasOf: "rule-a", reason: "renamed upstream" }, { actor });
    expect(ruleAliases(fx.db)).toEqual([expect.objectContaining({ rule: "rule-c", aliasOf: "rule-a", actor: "user:cli", reason: "renamed upstream" })]);
    // A finding of rule-c sorted from now on takes rule-a's issue.
    const next = commitFiles(repo, { "README.md": "x\n" }, "next");
    fx.code.set(next, [finding({ rule: "rule-c", ruleAliases: [] }), finding({ rule: "rule-b", ruleAliases: ["shared.id"], fingerprint: fp(3) })]);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.issues.map((issue) => [issue.rule, issue.rules]).sort()).toEqual([
      ["rule-a", ["rule-c"]],
      ["rule-b", ["rule-b"]],
    ]);

    withdrawRuleAlias(fx.db, { scanner: "opengrep", rule: "rule-c", aliasOf: "rule-a" }, { actor });
    expect(ruleAliases(fx.db)).toEqual([]);
    expect(fx.rows(RULE_ALIASES.table).map((row) => row.retracted)).toEqual([0, 1]);
  });

  it("are triaged like every issue: suppressed with an OpenVEX statement, and never split by advisory", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { "src/app.js": CODE }, "code");
    fx.code.set(tip, [finding()]);
    const [copy] = await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    const [issue] = copyFindingIssues(fx.ctx(), copy!, "code").issues;

    const actor = clientActor("web");
    recordStatement(fx.db, issue!.issue, { status: "not_affected", justification: "vulnerable_code_not_in_execute_path", reason: "dead code" }, { actor });
    const view = copyFindingIssues(fx.ctx(), copy!, "code");
    expect(view.issues[0]).toMatchObject({ state: "suppressed", suppressed: true, statement: { status: "not_affected", reason: "dead code" } });
    expect(open(view.issues)).toEqual([]);
    expect(allIssuesOverview(fx.ctx()).kinds.find((kind) => kind.kind === "code")).toMatchObject({ total: 0, suppressed: 1 });
    expect(view.issues[0]!.history.map((event) => event.type)).toEqual(["first-seen", "statement"]);

    expect(() => splitIssue(fx.db, issue!.issue, "GHSA-xxxx", { actor })).toThrow("Only dependency issues are split by advisory");
    const detail = findingIssueDetail(fx.ctx(), resolveIssue(fx.db, issue!.handle));
    expect(detail.copies.map((entry) => entry.issue.state)).toEqual(["suppressed"]);
    expect(detail.statements).toHaveLength(1);
  });

  it("records a code scan that fails, and goes on with SBOMs when the runner cannot scan code", async () => {
    const repo = fx.repo("acme/widget");
    const tip = fx.git(repo, "rev-parse", "HEAD");
    fx.failingCode.set(tip, "opengrep failed: exit code 2");
    const [copy] = await fx.watch("acme/widget");
    const pass = await runScanPass(fx.scanCtx(), { trigger: "web" });
    expect(pass.copies[0]).toMatchObject({ status: "scanned", scanned: [{ commit: tip }], codeFailed: [{ commit: tip, failure: "job" }] });
    expect(copyScanResults(fx.ctx(), copy!)!.commits[0]!.code).toMatchObject({ observation: null, lastAttempt: expect.objectContaining({ outcome: "failed" }) });

    // A runner built before code scanning refuses the job type: the pass records it once and scans the rest.
    fx.failingCode.clear();
    const other = fx.repo("acme/other");
    fx.runner.scriptFor = ((original) => (request) => {
      if (request.type === "code") throw Object.assign(new Error("unused"), {});
      return original!(request);
    })(fx.runner.scriptFor);
    const refusing = fx.runner as unknown as { submit: (request: { type: string; jobId: string }) => Promise<unknown> };
    const submit = refusing.submit.bind(fx.runner);
    const { ScanRunnerRejectedError } = await import("../src/index.js");
    refusing.submit = async (request) => {
      if (request.type === "code") throw new ScanRunnerRejectedError(`The scan runner refused job ${request.jobId} (400): type must be one of sbom, match.`, true);
      return submit(request);
    };
    fx.commit(repo, "next");
    const [otherCopy] = await fx.watch("acme/other");
    const second = await runScanPass(fx.scanCtx(), { trigger: "web" });
    const failures = second.copies.flatMap((summary) => summary.codeFailed);
    expect(failures).toEqual([expect.objectContaining({ failure: "job", error: expect.stringContaining("cannot scan code") })]);
    expect(second.copies.map((summary) => summary.scanned.length)).toEqual([1, 1]);
    expect(otherCopy).toBeDefined();
    expect(other).toBeDefined();
  });

  it("sort into issues once: a sync with nothing new writes nothing", async () => {
    const repo = fx.repo("acme/widget");
    const tip = commitFiles(repo, { "src/app.js": CODE }, "code");
    fx.code.set(tip, [finding()]);
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(syncIssues(fx.db, { trigger: "cli" })).toMatchObject({ recordingId: null, linked: 0 });
  });
});

describe("rescans after a scanner or rules upgrade", () => {
  const NEW_RULES = { name: "gitlab-sast-rules", version: "v2.11.0", commit: "1".repeat(40), count: 401 };
  const upgrade = () => {
    fx.codeRules = NEW_RULES;
    fx.toolVersions = { syft: "1.58.0", trivy: "0.78.0" };
    fx.runner.healthAnswer = { ...HEALTH, tools: { ...HEALTH.tools, syft: "1.58.0", trivy: "0.78.0" }, rules: { ...HEALTH.rules!, code: NEW_RULES } };
  };
  const jobsOf = (from: number) => fx.runner.submitted.slice(from).map((request) => `${request.type} ${"commit" in request ? request.commit.slice(0, 7) : ""}`);

  it("rescan the default-branch tip on the next pass, leave tags alone unless asked, and say why", async () => {
    const repo = fx.repo("acme/widget");
    const tagged = commitFiles(repo, { "src/app.js": CODE }, "code");
    fx.git(repo, "tag", "v1.0");
    const tip = commitFiles(repo, { "README.md": "readme\n" }, "next");
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });

    // Nothing changed: an up-to-date pass submits nothing.
    let before = fx.runner.submitted.length;
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(jobsOf(before)).toEqual([]);

    upgrade();
    before = fx.runner.submitted.length;
    const events: unknown[] = [];
    await runScanPass(fx.scanCtx(), { trigger: "schedule", onEvent: (event) => events.push(event) });
    // The tip's SBOM (Syft changed), code (rules changed) and infrastructure (Trivy changed); not the tag's.
    expect(jobsOf(before).filter((job) => !job.startsWith("match"))).toEqual([`sbom ${tip.slice(0, 7)}`, `code ${tip.slice(0, 7)}`, `infrastructure ${tip.slice(0, 7)}`]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "rescan",
        commit: tip,
        reasons: ["syft 1.57.2 → 1.58.0", "gitlab-sast-rules v2.10.3 → gitlab-sast-rules v2.11.0", "trivy 0.77.0 → 0.78.0"],
      }),
    );
    const rescans = fx.db.listRuns({ kind: "scan" }).filter((run) => run.detail?.["rescan"] !== undefined);
    expect(rescans.map((run) => run.detail?.["rescan"]).sort()).toEqual(["gitlab-sast-rules v2.10.3 → gitlab-sast-rules v2.11.0", "syft 1.57.2 → 1.58.0", "trivy 0.77.0 → 0.78.0"]);

    // The tip is current now; the tag waits for --rescan.
    before = fx.runner.submitted.length;
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(jobsOf(before)).toEqual([]);
    await runScanPass(fx.scanCtx(), { trigger: "cli", rescanTags: true });
    expect(jobsOf(before).filter((job) => !job.startsWith("match"))).toEqual([`sbom ${tagged.slice(0, 7)}`, `code ${tagged.slice(0, 7)}`, `infrastructure ${tagged.slice(0, 7)}`]);
  });

  it("rescan a commit once for one reason, even when the runner's jobs report older versions than its health", async () => {
    fx.repo("acme/widget");
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    fx.runner.healthAnswer = { ...HEALTH, tools: { ...HEALTH.tools, syft: "1.58.0" } };
    let before = fx.runner.submitted.length;
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(jobsOf(before).filter((job) => job.startsWith("sbom"))).toHaveLength(1);
    before = fx.runner.submitted.length;
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(jobsOf(before)).toEqual([]);
  });

  it("rescan nothing when the runner does not say what it has", async () => {
    fx.repo("acme/widget");
    await fx.watch("acme/widget");
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    upgrade();
    fx.runner.healthAnswer = new Error("health is down");
    const before = fx.runner.submitted.length;
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(jobsOf(before)).toEqual([]);
  });

  it("compare tools and rules by name, version and commit", () => {
    const current = currentScanners(HEALTH);
    expect(sbomOutdated({ name: "syft", version: "1.57.2" }, current)).toBeNull();
    expect(sbomOutdated({ name: "syft", version: "1.56.0" }, current)).toBe("syft 1.56.0 → 1.57.2");
    const code = { tools: [{ name: "opengrep", version: "2.1.0" }], rules: [HEALTH.rules!.code!] };
    expect(findingsOutdated("code", code, current)).toBeNull();
    expect(findingsOutdated("code", { ...code, rules: [{ ...HEALTH.rules!.code!, commit: "2".repeat(40) }] }, current)).toBe("gitlab-sast-rules v2.10.3 changed");
    expect(findingsOutdated("infrastructure", { tools: [{ name: "trivy", version: "0.77.0" }], rules: [] }, current)).toBe("opengrep 2.1.0 added, gitlib-compose-rules 1 added");
    // A runner that cannot run a tool says null: never a reason to rescan.
    expect(findingsOutdated("code", { ...code, tools: [{ name: "opengrep", version: "2.0.0" }] }, currentScanners({ ...HEALTH, tools: { ...HEALTH.tools, opengrep: null } }))).toBeNull();
  });
});

describe("finding sets", () => {
  it("hash the same findings in any order to one set, and different ones to another", () => {
    const a = normaliseFindings("code", [
      { scanner: "opengrep", rule: "r1", file: "b.js", startLine: 1, endLine: 1, startColumn: 1, endColumn: 2, fingerprint: fp(1), resource: null, severity: "high", title: "t", detail: { ruleAliases: [], cwe: [], owasp: [], references: [] } },
      { scanner: "opengrep", rule: "r2", file: "a.js", startLine: 1, endLine: 1, startColumn: 1, endColumn: 2, fingerprint: fp(2), resource: null, severity: "low", title: "t", detail: { ruleAliases: [], cwe: ["CWE-2", "CWE-1"], owasp: [], references: [] } },
    ]);
    const b = normaliseFindings("code", [...a.findings].reverse());
    expect(b.sha256).toBe(a.sha256);
    expect(a.findings.map((item) => item.file)).toEqual(["a.js", "b.js"]);
    expect(a.findings[0]!.detail.cwe).toEqual(["CWE-1", "CWE-2"]);
    expect(normaliseFindings("infrastructure", a.findings).sha256).not.toBe(a.sha256);
    expect(normaliseFindings("code", a.findings.slice(1)).sha256).not.toBe(a.sha256);
  });
});
