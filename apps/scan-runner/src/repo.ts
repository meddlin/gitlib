// The clean copy of one commit that a scanner reads. Scanners never see the working folder: uncommitted files, build
// output and other branches are not in the copy, and nothing in the repository can change what the copy contains.
//
// How the copy is made:
// 1. The requested path is resolved on disk and must stay inside the repos folder, symbolic links included, and so
//    must the repository's git directory.
// 2. The repositories belong to another user (the host's), and the mount is read-only. git refuses to work in a
//    repository owned by someone else ("dubious ownership"); safe.directory is set to exactly the one repository
//    being read, on the command line, never to "*" and never in a config file.
// 3. The commit is read through a scratch bare repository of the runner's own that borrows the objects
//    (objects/info/alternates) and has no config from the repository. `git archive` runs there, so filter drivers in
//    the repository's config never run, and its own info/attributes switches off export-ignore, export-subst, filters
//    and end-of-line conversion: the copy has exactly the bytes of the commit, and a .gitattributes in the commit cannot
//    hide files from the scanner.
//    Secret scanning reads history the same way (`prepareHistory`): Gitleaks runs `git log -p` in such a scratch
//    repository, so no diff driver, textconv or external diff from the repository's config can run.
// 4. tar unpacks the archive into the job's directory. Symbolic links that point outside the copy are removed, so a
//    scanner following links stays inside it.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readlink, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Readable } from "node:stream";
import { Transform, Writable, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { formatBytes, groupStopper, runTool, Stopped, tail, toolEnv, type Env } from "./exec.js";

/** The request named something that cannot be scanned: a bad path, not a repository, an unknown commit. */
export class RepoError extends Error {}

export class CopyTooLarge extends Error {
  constructor(limit: number) {
    super(`The commit unpacks to more than ${formatBytes(limit)}; raise GITLIB_SCAN_MAX_COPY_MB if that is expected`);
  }
}

export interface RepoRef {
  /** As the request gave it, relative to the repos folder. */
  path: string;
  /** The repository's resolved path: its work tree, or the bare repository itself. */
  root: string;
  /** The resolved git directory that holds the objects (the main one, for a linked worktree). */
  commonDir: string;
  objectFormat: "sha1" | "sha256";
}

/** A repository's history, ready for a scanner that reads it with git. */
export interface HistoryRepo {
  /** The scratch bare repository that borrows the objects; the scanner runs git there. */
  gitDir: string;
  include: string[];
  /** The excluded commits the repository has. */
  exclude: string[];
  /** Excluded commits it does not have. */
  missingExclude: string[];
  /** Commits reachable from `include` and not from `exclude`. */
  commits: number;
  /**
   * The environment git runs with here (no system or global config, no hooks, no transports, no lazy fetching): a
   * scanner that starts git itself must pass it on.
   */
  env: Env;
}

export interface CopyResult {
  /** The unpacked commit. */
  dir: string;
  /** Size of the tar stream git produced. */
  bytes: number;
  skippedSymlinks: number;
}

export interface GitOptions {
  /** argv prefix for git (tests put a wrapper here). Default ["git"]. */
  command?: string[];
  /** argv prefix for tar. Default ["tar"]. */
  tar?: string[];
  /** Where PATH, locale and TZ come from. */
  baseEnv?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}

/** Attributes of the scratch repository: they take precedence over any .gitattributes in the commit. */
export const SCRATCH_ATTRIBUTES = "* -export-ignore -export-subst -filter -ident -text -eol -working-tree-encoding\n";

const COMMAND_OUTPUT_LIMIT = 1024 * 1024;

export class Git {
  private readonly command: string[];
  private readonly tar: string[];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly killGraceMs: number;
  private homeDir: Promise<string> | undefined;

  constructor(options: GitOptions = {}) {
    this.command = options.command ?? ["git"];
    this.tar = options.tar ?? ["tar"];
    this.baseEnv = options.baseEnv ?? process.env;
    this.killGraceMs = options.killGraceMs ?? 5_000;
  }

  /** "2.39.5" from "git version 2.39.5". */
  async version(signal: AbortSignal): Promise<string> {
    const out = await this.git(["--version"], { signal, cwd: tmpdir() });
    return out.trim().replace(/^git version\s+/, "");
  }

  /**
   * Finds the repository at `relPath` under `reposDir`. Throws RepoError if the path leaves the repos folder (through
   * ".." or a symbolic link), is not the top of a git repository, or keeps its git directory outside the repos folder.
   */
  async open(reposDir: string, relPath: string, signal: AbortSignal): Promise<RepoRef> {
    const mount = await realpath(reposDir).catch(() => {
      throw new Error(`The repos folder ${reposDir} is not there; check the scan-runner's volumes`);
    });
    const root = await realpath(join(mount, relPath)).catch(() => {
      throw new RepoError(`${relPath} does not exist in the repos folder`);
    });
    if (!isInside(mount, root)) throw new RepoError(`${relPath} leads outside the repos folder`);
    if (!(await stat(root)).isDirectory()) throw new RepoError(`${relPath} is not a directory`);

    const config: [string, string][] = [["safe.directory", root]];
    const env = { GIT_CEILING_DIRECTORIES: mount };
    let out: string;
    try {
      out = await this.git(
        [
          "-C",
          root,
          "rev-parse",
          "--is-bare-repository",
          "--path-format=absolute",
          "--absolute-git-dir",
          "--git-common-dir",
          "--show-object-format",
        ],
        { signal, cwd: root, config, env },
      );
    } catch (error) {
      if (error instanceof Stopped) throw error;
      throw new RepoError(`${relPath} is not a git repository (${(error as Error).message})`);
    }
    const [bare, gitDir, commonDir, format] = out.trim().split("\n").map((line) => line.trim());
    if (!gitDir || !commonDir || (format !== "sha1" && format !== "sha256")) {
      throw new Error(`git rev-parse printed something unexpected: ${out.slice(0, 300)}`);
    }

    let top: string;
    if (bare === "true") top = gitDir;
    else top = (await this.git(["-C", root, "rev-parse", "--show-toplevel"], { signal, cwd: root, config, env })).trim();
    if ((await realpath(top)) !== root) {
      throw new RepoError(`${relPath} is inside a git repository but is not its top folder`);
    }
    const realCommon = await realpath(commonDir);
    if (!isInside(mount, realCommon)) {
      throw new RepoError(`${relPath} keeps its git directory outside the repos folder`);
    }
    return { path: relPath, root, commonDir: realCommon, objectFormat: format };
  }

  /**
   * Unpacks `commit` of `repo` into `<workDir>/src` (see the top of this file). Throws RepoError if the commit is not
   * in the repository, CopyTooLarge past `maxBytes`, Stopped on abort. Whatever it created stays under `workDir`,
   * which the caller deletes.
   */
  async copyCommit(
    repo: RepoRef,
    commit: string,
    workDir: string,
    opts: { signal: AbortSignal; maxBytes: number },
  ): Promise<CopyResult> {
    const { signal } = opts;
    const gitDir = await this.scratchRepo(repo, workDir, signal);
    const dest = join(workDir, "src");

    let kind = "";
    try {
      kind = (await this.git([`--git-dir=${gitDir}`, "cat-file", "-t", commit], { signal, cwd: workDir })).trim();
    } catch (error) {
      if (error instanceof Stopped) throw error;
    }
    if (kind !== "commit") throw new RepoError(`Commit ${commit} is not in ${repo.path}`);

    await mkdir(dest, { mode: 0o700 });
    const bytes = await this.archiveInto(gitDir, commit, dest, workDir, opts);
    await rm(gitDir, { recursive: true, force: true });
    const skippedSymlinks = await removeEscapingLinks(dest);
    return { dir: dest, bytes, skippedSymlinks };
  }

  /**
   * The files renamed between `base` and `commit` (git's rename detection, as `git diff -M` does it), read through a
   * scratch repository of the runner's own under `workDir` like `copyCommit`'s, so no config of the repository applies.
   * Null when the repository does not have `base` (its history was rewritten, say). Throws RepoError when it does not
   * have `commit`.
   */
  async renames(repo: RepoRef, base: string, commit: string, workDir: string, signal: AbortSignal): Promise<{ from: string; to: string }[] | null> {
    const gitDir = join(workDir, "git-renames");
    try {
      await this.scratchRepo(repo, workDir, signal, "git-renames");
      if (!(await this.hasCommit(gitDir, commit, workDir, signal))) throw new RepoError(`Commit ${commit} is not in ${repo.path}`);
      if (!(await this.hasCommit(gitDir, base, workDir, signal))) return null;
      // Plumbing: no external diff drivers or text conversion run, whatever the commits' attributes say.
      const out = await this.git([`--git-dir=${gitDir}`, "diff-tree", "-r", "-z", "--find-renames", "--name-status", "--no-ext-diff", "--no-textconv", base, commit], {
        signal,
        cwd: workDir,
      });
      return parseRenames(out);
    } finally {
      await rm(gitDir, { recursive: true, force: true });
    }
  }

  private async hasCommit(gitDir: string, commit: string, cwd: string, signal: AbortSignal): Promise<boolean> {
    try {
      return (await this.git([`--git-dir=${gitDir}`, "cat-file", "-t", commit], { signal, cwd })).trim() === "commit";
    } catch (error) {
      if (error instanceof Stopped) throw error;
      return false;
    }
  }

  /**
   * Gets the history of `repo` ready for a scanner that reads it through git (Gitleaks): a scratch bare repository under
   * `workDir` that borrows the objects and has no config, hooks or attributes of the repository's, and checks the
   * commits asked for. Throws RepoError when one of `include` is not a commit of the repository; excluded commits it
   * does not have are only reported, since their history is scanned instead. Nothing in the repository is written.
   */
  async prepareHistory(
    repo: RepoRef,
    workDir: string,
    opts: { include: readonly string[]; exclude: readonly string[]; signal: AbortSignal },
  ): Promise<HistoryRepo> {
    const { signal } = opts;
    const gitDir = await this.scratchRepo(repo, workDir, signal);
    const wanted = [...new Set([...opts.include, ...opts.exclude])];
    const out = await this.git([`--git-dir=${gitDir}`, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      signal,
      cwd: workDir,
      stdin: wanted.map((commit) => `${commit}\n`).join(""),
    });
    const commits = new Set(
      out
        .split("\n")
        .map((line) => line.trim().split(" "))
        .filter((parts) => parts[1] === "commit")
        .map((parts) => parts[0]!),
    );
    const absent = opts.include.find((commit) => !commits.has(commit));
    if (absent !== undefined) throw new RepoError(`Commit ${absent} is not in ${repo.path}`);
    const exclude = opts.exclude.filter((commit) => commits.has(commit));
    const missingExclude = opts.exclude.filter((commit) => !commits.has(commit));
    const count = await this.git([`--git-dir=${gitDir}`, "rev-list", "--count", ...opts.include, ...exclude.map((commit) => `^${commit}`)], {
      signal,
      cwd: workDir,
    });
    return { gitDir, include: [...opts.include], exclude, missingExclude, commits: Number(count.trim()) || 0, env: await this.env() };
  }

  /**
   * A bare repository of the runner's own under `workDir` that borrows the objects of `repo` (objects/info/alternates)
   * and has none of its config. Its own info/attributes switch off everything the repository's attributes could do.
   */
  private async scratchRepo(repo: RepoRef, workDir: string, signal: AbortSignal, name = "git"): Promise<string> {
    const gitDir = join(workDir, name);
    await this.git(["init", "--quiet", "--bare", `--object-format=${repo.objectFormat}`, gitDir], { signal, cwd: workDir });
    await writeFile(join(gitDir, "objects", "info", "alternates"), `${join(repo.commonDir, "objects")}\n`);
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info", "attributes"), SCRATCH_ATTRIBUTES);
    return gitDir;
  }

  /** `git archive --format=tar <commit> | tar -x -C <dest>`, counting the bytes in between. */
  private async archiveInto(
    gitDir: string,
    commit: string,
    dest: string,
    cwd: string,
    { signal, maxBytes }: { signal: AbortSignal; maxBytes: number },
  ): Promise<number> {
    if (signal.aborted) throw new Stopped();
    const [gitBin, ...gitPrefix] = this.command;
    const [tarBin, ...tarPrefix] = this.tar;
    const git = spawn(gitBin!, [...gitPrefix, `--git-dir=${gitDir}`, "archive", "--format=tar", commit], {
      cwd,
      env: await this.env(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const tar = spawn(tarBin!, [...tarPrefix, "-x", "-f", "-", "-C", dest, "--no-same-owner", "--no-same-permissions"], {
      cwd,
      env: toolEnv(this.baseEnv),
      stdio: ["pipe", "ignore", "pipe"],
      detached: true,
    });
    const stoppers = [groupStopper(git, this.killGraceMs), groupStopper(tar, this.killGraceMs)];
    const stopAll = () => stoppers.forEach((s) => s.stop());
    signal.addEventListener("abort", stopAll, { once: true });
    // A tar that failed has no use for the rest of the archive. One that exited cleanly may only have stopped reading
    // at the end-of-archive marker, and git is left to finish (see TarInput).
    tar.once("error", stopAll);
    tar.once("exit", (code) => {
      if (code !== 0) stopAll();
    });
    const gitErr = stderrTail(git.stderr!);
    const tarErr = stderrTail(tar.stderr!);

    const limit = new ByteLimit(maxBytes);
    let pipeError: unknown;
    const piping = pipeline(git.stdout!, limit, new TarInput(tar.stdin!)).catch((error: unknown) => {
      pipeError = error;
      stopAll();
    });
    const [gitExit, tarExit] = await Promise.all([exitOf(git), exitOf(tar)]);
    await piping;
    signal.removeEventListener("abort", stopAll);
    stoppers.forEach((s) => s.done());

    if (signal.aborted) throw new Stopped();
    if (pipeError instanceof CopyTooLarge) throw pipeError;
    if (gitExit.error) throw new Error(`git could not be started: ${gitExit.error.message}`);
    if (tarExit.error) throw new Error(`tar could not be started: ${tarExit.error.message}`);
    if (gitExit.code !== null && gitExit.code !== 0) {
      throw new Error(`git archive failed: ${tail(gitErr()) || `exit code ${gitExit.code}`}`);
    }
    if (tarExit.code !== 0) throw new Error(`tar failed: ${tail(tarErr()) || `exit code ${tarExit.code}`}`);
    if (gitExit.code !== 0) throw new Error(`git archive was stopped by ${gitExit.signal}`);
    // TarInput never fails, so this is reading git's output going wrong.
    if (pipeError) throw new Error(`Reading git archive's output failed: ${(pipeError as Error).message}`);
    return limit.bytes;
  }

  private async git(
    args: string[],
    opts: { signal: AbortSignal; cwd: string; config?: [string, string][]; env?: Env; stdin?: string },
  ): Promise<string> {
    const run = await runTool(this.command, args, {
      name: "git",
      cwd: opts.cwd,
      env: { ...(await this.env(opts.config)), ...opts.env },
      signal: opts.signal,
      maxOutputBytes: COMMAND_OUTPUT_LIMIT,
      killGraceMs: this.killGraceMs,
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
    });
    if (run.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith("-") && !a.startsWith("/")) ?? ""} failed: ${tail(run.stderr) || `exit code ${run.code}`}`);
    return run.stdout.toString("utf8");
  }

  /**
   * PATH and locale from the runner, an empty HOME, no system or global config and no system attributes, no hooks,
   * no transports, no lazy fetching, no replace refs. `config` is added on git's command line (GIT_CONFIG_COUNT).
   */
  private async env(config: [string, string][] = []): Promise<Env> {
    const home = await this.home();
    const env = toolEnv(this.baseEnv, {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config-unused"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      GIT_PAGER: "cat",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
    });
    const all: [string, string][] = [
      ["core.hooksPath", "/dev/null"],
      ["core.fsmonitor", "false"],
      ["protocol.allow", "never"],
      ...config,
    ];
    all.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    env.GIT_CONFIG_COUNT = String(all.length);
    return env;
  }

  private home(): Promise<string> {
    this.homeDir ??= mkdtemp(join(tmpdir(), "scan-runner-git-home-"));
    return this.homeDir;
  }
}

/** The renames in `git diff-tree -z --name-status` output: `R<score>\0<from>\0<to>\0`, other entries skipped. */
export function parseRenames(out: string): { from: string; to: string }[] {
  const fields = out.split("\0");
  const renames: { from: string; to: string }[] = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i] ?? "";
    if (status === "") {
      i++;
      continue;
    }
    // Renames and copies name two paths; every other status names one.
    const paths = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    if (status.startsWith("R") && fields[i + 1] && fields[i + 2]) renames.push({ from: fields[i + 1]!, to: fields[i + 2]! });
    i += 1 + paths;
  }
  return renames;
}

export function isInside(parent: string, child: string): boolean {
  return child !== parent && child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Deletes every symbolic link under `dir` whose target is absolute or contains "..". What is left can only point
 * further down, so no chain of links leads out of `dir`. Returns how many were deleted.
 */
export async function removeEscapingLinks(dir: string): Promise<number> {
  let removed = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await readlink(path);
        if (isAbsolute(target) || target.split(/[/\\]/).includes("..")) {
          await unlink(path);
          removed++;
        }
      } else if (entry.isDirectory()) {
        stack.push(path);
      }
    }
  }
  return removed;
}

/**
 * A repository's own Opengrep (Semgrep) ignore files. One replaces Opengrep's default skip list (tests, dependencies,
 * build output, vendored and minified files) with whatever it says, so a committed one could hide any file from code
 * scanning. The runner deletes them from its copy before Opengrep runs, as it ignores a committed `.gitleaks.toml`.
 */
export const REPO_IGNORE_FILES: ReadonlySet<string> = new Set([".semgrepignore"]);

/**
 * Deletes every entry under `dir` whose name is in `names` (files, links or folders, never followed), and returns
 * their paths relative to `dir`, sorted.
 */
export async function removeNamed(dir: string, names: ReadonlySet<string>): Promise<string[]> {
  const removed: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (names.has(entry.name)) {
        await rm(path, { recursive: true, force: true });
        removed.push(relative(dir, path));
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(path);
      }
    }
  }
  return removed.sort();
}

class ByteLimit extends Transform {
  bytes = 0;
  constructor(private readonly max: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.max) callback(new CopyTooLarge(this.max));
    else callback(null, chunk);
  }
}

/**
 * The end of the pipe from git into tar's stdin. tar may stop reading and exit as soon as it has read the end-of-archive
 * marker, before git has written the padding after it or exited: bsdtar (macOS, libarchive) does, GNU tar reads on to
 * the end. That is not an error, and git must not pay for it. Once tar's stdin is closed, what git still writes is read
 * and dropped (ByteLimit still counts it), so git finishes on its own and its exit code is what says how it went.
 * Closing git's stdout instead would kill git with SIGPIPE mid-write, and stopping git would kill it with SIGTERM if it
 * had not exited yet: a complete copy reported as "git archive was stopped".
 */
class TarInput extends Writable {
  constructor(private readonly stdin: Writable) {
    super();
    // EPIPE once tar has exited. The stream is destroyed with it, which is all that _write needs to know.
    stdin.on("error", () => {});
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    // `writable` turns false when tar's stdin is closed: tar has exited (Node destroys the stream) or the pipe broke.
    if (!this.stdin.writable || this.stdin.write(chunk)) {
      callback();
      return;
    }
    const resume = () => {
      this.stdin.off("drain", resume);
      this.stdin.off("close", resume);
      callback();
    };
    this.stdin.on("drain", resume);
    this.stdin.on("close", resume);
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.stdin.writable) this.stdin.end();
    callback();
  }
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }> {
  return new Promise((resolve) => {
    let error: Error | undefined;
    child.on("error", (e) => (error = e));
    child.on("close", (code, signal) => resolve(error ? { code, signal, error } : { code, signal }));
  });
}

function stderrTail(stream: Readable): () => string {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => (text = (text + chunk).slice(-16 * 1024)));
  return () => text;
}
