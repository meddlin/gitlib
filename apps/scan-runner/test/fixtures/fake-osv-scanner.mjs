// A stand-in for `osv-scanner`. Takes its script from `--fake-script <path>` (see fake-syft.mjs). It reports the
// SHA-256 of every `osv-scalibr/<ecosystem>/all.zip` it can read under OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY, read
// after `waitFor` exists, so a test can change the snapshots while a run is going and see what the run saw.
//
// Script: { exitCode?, stdout? (raw), results?, stderr?, missing?: [ecosystem], waitFor?, hangMs?, seenFile? }
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const scriptPath = argv[argv.indexOf("--fake-script") + 1];
const args = argv.slice(argv.indexOf("--fake-script") + 2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

if (args[0] === "--version") {
  process.stdout.write(`osv-scanner version: ${script.version ?? "2.7.1-fake"}\nosv-scalibr version: 0.5.3\n`);
  process.exit(0);
}

const sbomPath = args[args.indexOf("-L") + 1];
const sbom = JSON.parse(readFileSync(sbomPath, "utf8"));
if (script.waitFor) {
  while (!existsSync(script.waitFor)) await new Promise((resolve) => setTimeout(resolve, 20));
}
const cache = process.env.OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY;
const seenDatabases = {};
const base = join(cache ?? "/nonexistent", "osv-scalibr");
if (existsSync(base)) {
  for (const ecosystem of readdirSync(base)) {
    const zip = join(base, ecosystem, "all.zip");
    if (existsSync(zip)) seenDatabases[ecosystem] = createHash("sha256").update(readFileSync(zip)).digest("hex");
  }
}
if (script.seenFile) {
  writeFileSync(script.seenFile, JSON.stringify({ args, env: process.env, cwd: process.cwd(), sbomPath, sbom, seenDatabases }));
}
if (script.hangMs) await new Promise((resolve) => setTimeout(resolve, script.hangMs));
for (const ecosystem of script.missing ?? []) {
  process.stderr.write(
    `could not load db for ${ecosystem} ecosystem: unable to fetch OSV database: no offline version of the OSV database is available\n`,
  );
}
if (script.stderr) process.stderr.write(script.stderr);
if (script.stdout !== undefined) process.stdout.write(script.stdout);
else process.stdout.write(JSON.stringify({ results: script.results ?? [], seenDatabases }));
// Not process.exit(): on macOS a pipe is written asynchronously and would be cut short.
process.exitCode = script.exitCode ?? 0;
