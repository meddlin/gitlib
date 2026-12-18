// A stand-in for `opengrep`. Like the other fakes it takes its script from the JSON file named by
// `--fake-script <path>` and records what it got in `seenFile`.
//
// Script: { version?, exitCode?, stderr?, notJson?, seenFile?, results?, errors?, matchText? }
// `results` are Opengrep results without `extra.lines`, `extra.message` and `extra.metavars`, which the fake fills in
// the way Opengrep does (the matched code, a message quoting it), so a test can check that none of it leaves the runner.
// A result's `path` is relative to the scanned folder; the fake prefixes the folder, as Opengrep prints paths.
// With `matchText`, it instead finds every line of every file containing that text (rule "fake-rule"). Like Opengrep,
// a `.semgrepignore` at the top of the scanned folder decides what is skipped (here: path prefixes, one per line).
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const argv = process.argv.slice(2);
const scriptPath = argv[argv.indexOf("--fake-script") + 1];
const args = argv.slice(argv.indexOf("--fake-script") + 2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

// Like the real one: a config home that is not there is a fatal error.
if (process.env.XDG_CONFIG_HOME && !existsSync(process.env.XDG_CONFIG_HOME)) {
  process.stderr.write(`Fatal error: exception Sys_error("${process.env.XDG_CONFIG_HOME}: No such file or directory")\n`);
  process.exit(2);
}

if (args[0] === "--version") {
  process.stdout.write(`${script.version ?? "2.1.0"}\n`);
  process.exit(0);
}

const target = args[args.length - 1];
const config = args[args.indexOf("--config") + 1];
if (script.seenFile) writeFileSync(script.seenFile, JSON.stringify({ args, env: process.env, cwd: process.cwd(), target, config }));
if (script.stderr) process.stderr.write(script.stderr);

const textOf = (path) => {
  try {
    return readFileSync(join(target, path), "utf8");
  } catch {
    return "";
  }
};

let results = script.results ?? [];
if (script.matchText) {
  results = [];
  const ignoreFile = join(target, ".semgrepignore");
  const ignored = existsSync(ignoreFile) ? readFileSync(ignoreFile, "utf8").split("\n").map((line) => line.trim()).filter(Boolean) : [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (ignored.some((prefix) => relative(target, path).startsWith(prefix))) continue;
      if (statSync(path).isDirectory()) walk(path);
      else
        readFileSync(path, "utf8")
          .split("\n")
          .forEach((line, index) => {
            const col = line.indexOf(script.matchText);
            if (col !== -1) {
              results.push({
                check_id: `opt.scan-rules.code.fake.${script.rule ?? "fake-rule"}`,
                path: relative(target, path),
                start: { line: index + 1, col: col + 1, offset: 0 },
                end: { line: index + 1, col: col + 1 + script.matchText.length, offset: 0 },
                extra: { severity: "WARNING", metadata: { shortDescription: "Fake rule", cwe: "CWE-95" } },
              });
            }
          });
    }
  };
  walk(target);
}

const report = {
  version: script.version ?? "2.1.0",
  results: results.map((result) => {
    const lines = textOf(result.path).split("\n").slice(result.start.line - 1, result.end.line).join("\n");
    return {
      ...result,
      path: `${target}/${result.path}`,
      extra: {
        ...result.extra,
        lines,
        message: `Do not do this: ${lines}`,
        metavars: { $X: { abstract_content: lines }, ...(result.extra?.metavars ?? {}) },
        fingerprint: "f".repeat(128) + "_0",
        engine_kind: "OSS",
      },
    };
  }),
  errors: script.errors ?? [],
  paths: { scanned: [] },
  skipped_rules: [],
};
if (script.notJson) process.stdout.write("not json");
else process.stdout.write(JSON.stringify(report));
process.exitCode = script.exitCode ?? 0;
