// A stand-in for `syft`. The runner gives tools a scrubbed environment, so it takes its script from a JSON file
// named by `--fake-script <path>` (the tests put that in the command prefix) and records what it got in `seenFile`.
//
// Script: { exitCode?, stderr?, hangMs?, stdoutBytes?, notJson?, seenFile?, components?, extraComponents?, syftJson?, syftJsonText? }
// `components` replaces the CycloneDX components (by default one `file` component per file of the target, then
// `extraComponents`). Asked for
// `-o syft-json=<path>`, it writes `syftJson` (or the raw `syftJsonText`) there, and nothing when neither is given.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const argv = process.argv.slice(2);
const scriptPath = argv[argv.indexOf("--fake-script") + 1];
const args = argv.slice(argv.indexOf("--fake-script") + 2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

if (args[0] === "version") {
  process.stdout.write(JSON.stringify({ application: "syft", version: script.version ?? "1.57.2-fake" }));
  process.exit(0);
}

const target = args.find((arg) => arg.startsWith("dir:"))?.slice(4);
const files = [];
if (target) {
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = statSync(path, { throwIfNoEntry: false });
      if (info?.isDirectory()) walk(path);
      else files.push({ path: relative(target, path), content: info ? readFileSync(path, "utf8") : null });
    }
  };
  walk(target);
}
if (script.seenFile) {
  writeFileSync(script.seenFile, JSON.stringify({ args, env: process.env, cwd: process.cwd(), target, files }));
}
if (script.hangMs) await new Promise((resolve) => setTimeout(resolve, script.hangMs));
const syftJsonPath = args.find((arg) => arg.startsWith("syft-json="))?.slice("syft-json=".length);
if (syftJsonPath && (script.syftJson || script.syftJsonText)) {
  writeFileSync(syftJsonPath, script.syftJsonText ?? JSON.stringify(script.syftJson));
}
if (script.stderr) process.stderr.write(script.stderr);
if (script.stdoutBytes) {
  process.stdout.write("x".repeat(script.stdoutBytes));
} else if (script.notJson) {
  process.stdout.write("this is not json");
} else {
  const bom = {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: "urn:uuid:00000000-0000-4000-8000-00000000fa4e",
    metadata: { component: { name: args.find((a) => a.startsWith("--source-name="))?.slice(14) } },
    components: script.components ?? [...files.map((file) => ({ type: "file", name: `/${file.path}` })), ...(script.extraComponents ?? [])],
  };
  process.stdout.write(JSON.stringify(bom));
}
// Not process.exit(): on macOS a pipe is written asynchronously and would be cut short.
process.exitCode = script.exitCode ?? 0;
