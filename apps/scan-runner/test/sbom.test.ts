import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SbomJobRequest } from "../src/contract.js";
import { Git } from "../src/repo.js";
import { runSbomJob, type SbomDeps } from "../src/sbom.js";
import { ToolVersions } from "../src/tools.js";
import { BASE_ENV, cleanTemps, context, fake, FAKE_OSV, FAKE_SYFT, git, tempDir } from "./helpers.js";

let mount: string;
let repo: string;
let commit: string;
let jobDir: string;
let scripts: string;

beforeEach(async () => {
  mount = await tempDir("repos");
  repo = join(mount, "octo", "demo");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  await writeFile(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  commit = git(repo, "rev-parse", "HEAD");
  // Not committed: must not reach the scanner.
  await writeFile(join(repo, "local-only.txt"), "uncommitted");
  jobDir = join(await tempDir("job"), "job-1");
  await mkdir(jobDir);
  scripts = await tempDir("scripts");
});
afterEach(cleanTemps);

const request = (overrides: Partial<SbomJobRequest> = {}): SbomJobRequest => ({
  jobId: "job-1",
  type: "sbom",
  repo: { path: "octo/demo" },
  commit,
  ...overrides,
});

async function deps(script: Record<string, unknown>, overrides: Partial<SbomDeps> = {}): Promise<SbomDeps> {
  const syft = await fake(FAKE_SYFT, scripts, script);
  const osv = await fake(FAKE_OSV, scripts, {});
  const g = new Git({ baseEnv: BASE_ENV, killGraceMs: 200 });
  return {
    git: g,
    syft,
    versions: new ToolVersions({ syft, osvScanner: osv }, g, BASE_ENV),
    reposDir: mount,
    maxOutputBytes: 1024 * 1024,
    maxCopyBytes: 10 * 1024 * 1024,
    baseEnv: BASE_ENV,
    killGraceMs: 200,
    now: () => new Date("2026-12-14T12:00:00.000Z"),
    ...overrides,
  };
}

describe("runSbomJob", () => {
  it("runs syft over a clean copy of the commit and returns CycloneDX with syft's version", async () => {
    const seenFile = join(scripts, "seen.json");
    const ctx = context(jobDir);
    const result = await runSbomJob(request(), ctx, await deps({ seenFile, version: "1.57.2" }));

    expect(result).toMatchObject({
      jobId: "job-1",
      type: "sbom",
      repo: { path: "octo/demo" },
      commit,
      tool: { name: "syft", version: "1.57.2" },
      format: "cyclonedx-json",
      skippedSymlinks: 0,
      startedAt: "2026-12-14T12:00:00.000Z",
      finishedAt: "2026-12-14T12:00:00.000Z",
    });
    expect(result.sbom.bomFormat).toBe("CycloneDX");
    expect(result.sbom.components).toEqual([{ type: "file", name: "/package-lock.json" }]);

    const seen = JSON.parse(await readFile(seenFile, "utf8")) as {
      args: string[];
      env: Record<string, string>;
      cwd: string;
      target: string;
      files: { path: string }[];
    };
    expect(seen.args).toEqual([
      `dir:${join(jobDir, "src")}`,
      "-o",
      "cyclonedx-json",
      "--quiet",
      "--source-name=octo/demo",
      `--source-version=${commit}`,
    ]);
    expect(seen.files.map((f) => f.path)).toEqual(["package-lock.json"]);
    // Not run inside the copy (a .syft.yaml in the commit must not be read), with a scrubbed environment.
    expect(seen.cwd.startsWith(join(jobDir, "src"))).toBe(false);
    expect(seen.env.SYFT_CHECK_FOR_APP_UPDATE).toBe("false");
    expect(seen.env).not.toHaveProperty("SECRET_TOKEN");
    expect(seen.env.HOME?.startsWith(jobDir)).toBe(true);

    // The copy is gone once the job returns.
    expect(await readdir(jobDir)).toEqual([]);
  });

  it.each([
    ["syft fails", { exitCode: 1, stderr: "failed to catalog\n" }, /syft failed: failed to catalog/],
    ["syft prints something other than JSON", { notJson: true }, /syft did not print JSON/],
    ["syft prints too much", { stdoutBytes: 2 * 1024 * 1024 }, /printed more than 1 MiB/],
  ])("fails when %s, and still deletes the copy", async (_name, script, error) => {
    await expect(runSbomJob(request(), context(jobDir), await deps(script))).rejects.toThrow(error);
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("fails on a path outside the repos folder before copying anything", async () => {
    const outside = await tempDir("outside");
    git(outside, "init", "-q");
    await symlink(outside, join(mount, "escape"));
    await expect(runSbomJob(request({ repo: { path: "escape" } }), context(jobDir), await deps({}))).rejects.toThrow(
      /outside the repos folder/,
    );
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("fails on an unknown commit and leaves nothing behind", async () => {
    await expect(runSbomJob(request({ commit: "c".repeat(40) }), context(jobDir), await deps({}))).rejects.toThrow(/is not in/);
    expect(await readdir(jobDir)).toEqual([]);
  });

  it("stops syft when the job is stopped, and deletes the copy", async () => {
    const controller = new AbortController();
    const ctx = context(jobDir, controller.signal);
    const running = runSbomJob(request(), ctx, await deps({ hangMs: 60_000 }));
    setTimeout(() => controller.abort(), 500);
    await expect(running).rejects.toThrow("Stopped");
    expect(await readdir(jobDir)).toEqual([]);
  });
});
