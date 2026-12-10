// A stand-in for the `codex` CLI. It cannot read test settings from the environment (the runner scrubs it), so it
// takes its script from `script.json` in the directory given with --cd, and records what it got next to it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "status") {
  process.exit(process.env.HOME?.includes("logged-in") ? 0 : 1);
}

const cd = args[args.indexOf("--cd") + 1];
const script = JSON.parse(readFileSync(join(cd, "script.json"), "utf8"));
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", async () => {
  writeFileSync(join(cd, "seen.json"), JSON.stringify({ args, env: process.env, stdin }));
  for (const line of script.lines ?? []) {
    process.stdout.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
    await new Promise((r) => setTimeout(r, script.lineDelayMs ?? 0));
  }
  if (script.hangMs) await new Promise((r) => setTimeout(r, script.hangMs));
  if (script.stderr) process.stderr.write(script.stderr);
  process.exit(script.exitCode ?? 0);
});
