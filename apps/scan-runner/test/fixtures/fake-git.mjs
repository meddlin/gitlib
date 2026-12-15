// A wrapper around the real `git` that records every call and can make `git archive` misbehave. Takes its script from
// `--fake-script <path>` (see fake-syft.mjs).
//
// Script: { log: path (one JSON line per call), archive?: "fail" | "hang" | "flood" }
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const scriptPath = argv[argv.indexOf("--fake-script") + 1];
const args = argv.slice(argv.indexOf("--fake-script") + 2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

const config = {};
for (let i = 0; i < Number(process.env.GIT_CONFIG_COUNT ?? 0); i++) {
  (config[process.env[`GIT_CONFIG_KEY_${i}`]] ??= []).push(process.env[`GIT_CONFIG_VALUE_${i}`]);
}
if (script.log) appendFileSync(script.log, `${JSON.stringify({ args, config, home: process.env.HOME })}\n`);

if (args.includes("archive") && script.archive) {
  if (script.archive === "fail") {
    // Half an archive, then an error, as when git dies part way.
    process.stdout.write(Buffer.alloc(1024));
    process.stderr.write("fatal: simulated archive failure\n");
    process.exit(128);
  }
  if (script.archive === "hang") {
    process.stdout.write(Buffer.alloc(512));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (script.archive === "flood") {
    const chunk = Buffer.alloc(64 * 1024);
    const write = () => {
      while (process.stdout.write(chunk));
      process.stdout.once("drain", write);
    };
    write();
    await new Promise(() => {});
  }
}

const result = spawnSync("git", args, { stdio: "inherit" });
process.exit(result.status ?? 1);
