// A stand-in for `gitleaks git`. Like fake-syft.mjs it takes its script from `--fake-script <path>`, because the runner
// gives tools a scrubbed environment. It reads history the way Gitleaks does, with `git -C <repo> log -p -U0 <log-opts>`
// (so the runner's scratch repository, alternates and git environment are really used), finds GitHub tokens
// (ghp_ + 36 letters and digits) on added lines, and prints a report shaped like Gitleaks' JSON, with everything a real
// report carries that must never leave the runner: Secret, Match, the whole Line, the author, the commit message, and a
// Fragment holding the diff's raw text.
//
// Script: { version?, exitCode?, stderr?, seenFile?, notJson?, ignoreFindings? }
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const scriptPath = argv[argv.indexOf("--fake-script") + 1];
const args = argv.slice(argv.indexOf("--fake-script") + 2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

if (args[0] === "version") {
  process.stdout.write(`${script.version ?? "v8.30.1"}\n`);
  process.exit(0);
}

const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const source = args[1];
const logOpts = flag("--log-opts") ?? "";
const ignoreAllow = args.includes("--ignore-gitleaks-allow");
if (script.seenFile) writeFileSync(script.seenFile, JSON.stringify({ args, env: process.env, cwd: process.cwd() }));

let log = "";
try {
  log = execFileSync("git", ["-C", source, "log", "-p", "-U0", ...logOpts.split(" ").filter(Boolean)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
} catch (error) {
  // As Gitleaks does: git's complaint is logged, and the run still exits 0 with an empty report.
  process.stderr.write(`9:08PM ERR [git] ${String(error.stderr ?? error.message).trim().split("\n")[0]}\n9:08PM ERR error="stderr is not empty"\n`);
  process.stdout.write("[]");
  process.exit(0);
}

const findings = [];
let commit = "";
let subject = "";
let file = "";
let line = 0;
let raw = "";
for (const text of log.split("\n")) {
  const start = /^commit ([0-9a-f]{40,64})/.exec(text);
  if (start) {
    commit = start[1];
    subject = "";
    continue;
  }
  if (/^ {4}\S/.test(text) && subject === "") subject = text.trim();
  const target = /^\+\+\+ b\/(.*)$/.exec(text);
  if (target) {
    file = target[1];
    raw = "";
    continue;
  }
  const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
  if (hunk) {
    line = Number(hunk[1]);
    continue;
  }
  if (text.startsWith("+") && !text.startsWith("+++")) {
    const added = text.slice(1);
    raw += `${added}\n`;
    for (const match of added.matchAll(/ghp_[A-Za-z0-9]{36}/g)) {
      if (!ignoreAllow && added.includes("gitleaks:allow")) continue;
      findings.push({
        RuleID: "github-pat",
        Description: "Uncovered a GitHub Personal Access Token, potentially leading to unauthorized repository access and sensitive content exposure.",
        StartLine: line,
        EndLine: line,
        StartColumn: match.index + 1,
        EndColumn: match.index + match[0].length,
        Line: added,
        Match: added.trim(),
        Secret: match[0],
        File: file,
        SymlinkFile: "",
        Commit: commit,
        Entropy: 4.9,
        Author: "Tess Tester",
        Email: "tess@example.com",
        Date: "2026-12-14T11:00:00Z",
        Message: subject,
        Tags: [],
        Fingerprint: `${commit}:${file}:github-pat:${line}`,
        Fragment: { Raw: raw, FilePath: file, CommitSHA: commit },
      });
    }
    line++;
  }
}

if (script.stderr) process.stderr.write(script.stderr);
const shown = script.ignoreFindings ? [] : findings;
process.stdout.write(script.notJson ? "this is not json" : JSON.stringify(shown, null, 1));
process.exitCode = script.exitCode ?? (shown.length > 0 ? Number(flag("--exit-code") ?? 1) : 0);
