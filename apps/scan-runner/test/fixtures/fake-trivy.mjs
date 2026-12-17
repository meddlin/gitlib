// A stand-in for `trivy`. Like the other fakes it takes its script from the JSON file named by `--fake-script <path>`
// and records what it got in `seenFile`.
//
// Script: { version?, exitCode?, stderr?, seenFile?, results?, noReport? }
// `trivy config ... --output <file> <dir>` writes `{ Results: results }` to <file>, as Trivy's JSON report has them
// (Target relative to the scanned folder). Each misconfiguration gets the fields Trivy adds that must never leave the
// runner: a Message quoting the file, and CauseMetadata.Code with its lines.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const scriptPath = argv[argv.indexOf("--fake-script") + 1];
const args = argv.slice(argv.indexOf("--fake-script") + 2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

if (args[0] === "--version") {
  process.stdout.write(`Version: ${script.version ?? "0.77.0"}\nCheck Bundle:\n  Digest: sha256:fake\n`);
  process.exit(0);
}

const output = args[args.indexOf("--output") + 1];
const target = args[args.length - 1];
if (script.seenFile) writeFileSync(script.seenFile, JSON.stringify({ args, env: process.env, cwd: process.cwd(), target }));
if (script.stderr) process.stderr.write(script.stderr);

const textOf = (path) => {
  try {
    return readFileSync(join(target, path), "utf8");
  } catch {
    return "";
  }
};

const results = (script.results ?? []).map((result) => ({
  Class: "config",
  ...result,
  Misconfigurations: (result.Misconfigurations ?? []).map((item) => {
    const cause = item.CauseMetadata ?? {};
    const lines = cause.StartLine ? textOf(result.Target).split("\n").slice(cause.StartLine - 1, cause.EndLine ?? cause.StartLine) : [];
    return {
      Status: "FAIL",
      Message: `Fix this: ${lines.join(" ")}`,
      ...item,
      CauseMetadata: { ...cause, Code: { Lines: lines.map((Content, i) => ({ Number: cause.StartLine + i, Content })) } },
    };
  }),
}));
if (!script.noReport) writeFileSync(output, JSON.stringify({ SchemaVersion: 2, Trivy: { Version: script.version ?? "0.77.0" }, Results: results }));
process.exitCode = script.exitCode ?? 0;
