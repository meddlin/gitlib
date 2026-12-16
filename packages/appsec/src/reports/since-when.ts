// "Since when" (E5 step 6, question 1): the earliest commit on the default branch whose manifest has the affected
// version, for one package of one manifest, found by walking back from a scanned commit.
//
// Scans cover only default-branch tips and tags, so the commits between them have no SBOM: this reads git history
// instead, from the clone's object store (`git rev-list`, `git cat-file`), never its working folder. It walks the
// first-parent line from the scanned commit (the default branch's own line, as the lineage root does), reads the
// manifest the SBOM component was found in at each commit, and stops at the first commit, going back, whose manifest
// does not list the package at that version or does not exist. "Since when" is the commit after it: the start of the
// unbroken run that reaches the scanned commit. An earlier run (added, removed, added again) is not this exposure.
//
// It is derived, not recorded: history behind a commit never changes, so the answer for (commit, manifest, package,
// version) is the same whenever it is worked out, and it is kept in memory for the process. Nothing is written.

import { spawnSync } from "node:child_process";
import { isoTime } from "../db/time.js";
import { manifestHasPackage, manifestKind, type ManifestPackage } from "./manifests.js";

/** How far back "since when" looks: at most this many first-parent commits... */
export const SINCE_WHEN_MAX_COMMITS = 20_000;
/** ...and at most this many different versions of the manifest (each one is read and checked). */
export const SINCE_WHEN_MAX_VERSIONS = 300;
/** A manifest bigger than this is not read. */
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

export interface CommitInfo {
  commit: string;
  /** The committer date, in appsec's stored form. Shown only: commit dates can be set by anyone. */
  committedAt: string | null;
  subject: string;
}

/** Reads a clone's history from its object store. `null` from any of these means git could not answer. */
export interface ManifestHistory {
  /** The first-parent line from `start`, newest first, at most `limit` commits; `complete` when it reached the root. */
  firstParents(start: string, limit: number): { commits: string[]; complete: boolean } | null;
  /** The blob id of `path` at each commit, in order; null where the path is absent (or is not a file). */
  blobsAt(commits: readonly string[], path: string): (string | null)[] | null;
  /** A blob's text, or null when it cannot be read or is bigger than `MAX_MANIFEST_BYTES`. */
  readBlob(blob: string): string | null;
  /** Dates and subjects of commits. */
  commitInfo(commits: readonly string[]): Map<string, CommitInfo>;
}

const GIT_ENV = {
  ...process.env,
  // A partial clone would fetch missing blobs from its remote: reading history must never reach the network.
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

function git(repoPath: string, args: readonly string[], options: { input?: string; maxBuffer?: number } = {}): string | null {
  try {
    const result = spawnSync("git", ["-C", repoPath, "--no-pager", ...args], {
      encoding: "utf-8",
      env: GIT_ENV,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      ...(options.input === undefined ? {} : { input: options.input }),
    });
    if (result.error || result.status !== 0) return null;
    return result.stdout;
  } catch {
    return null;
  }
}

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The history of the clone at `repoPath`, read with git. */
export function gitManifestHistory(repoPath: string): ManifestHistory {
  return {
    firstParents(start, limit) {
      if (!COMMIT.test(start)) return null;
      const out = git(repoPath, ["rev-list", "--first-parent", `--max-count=${limit + 1}`, start, "--"]);
      if (out === null) return null;
      const commits = out.split("\n").filter((line) => COMMIT.test(line));
      return { commits: commits.slice(0, limit), complete: commits.length <= limit };
    },
    blobsAt(commits, path) {
      if (commits.length === 0) return [];
      if (path.includes("\n")) return null;
      const out = git(repoPath, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: commits.map((commit) => `${commit}:${path}\n`).join("") });
      if (out === null) return null;
      const lines = out.split("\n");
      return commits.map((_commit, index) => {
        const [oid, type] = (lines[index] ?? "").split(" ");
        return type === "blob" && oid !== undefined && COMMIT.test(oid) ? oid : null;
      });
    },
    readBlob(blob) {
      if (!COMMIT.test(blob)) return null;
      return git(repoPath, ["cat-file", "blob", blob], { maxBuffer: MAX_MANIFEST_BYTES });
    },
    commitInfo(commits) {
      const info = new Map<string, CommitInfo>();
      const wanted = commits.filter((commit) => COMMIT.test(commit));
      if (wanted.length === 0) return info;
      const out = git(repoPath, ["log", "--no-walk=unsorted", "--no-notes", "--format=%H%x1f%cI%x1f%s", ...wanted, "--"]);
      for (const line of (out ?? "").split("\n")) {
        const [commit, date, subject] = line.split("\x1f");
        if (!commit || !COMMIT.test(commit)) continue;
        let committedAt: string | null = null;
        try {
          committedAt = date ? isoTime(date) : null;
        } catch {
          committedAt = null;
        }
        info.set(commit, { commit, committedAt, subject: subject ?? "" });
      }
      return info;
    },
  };
}

/**
 * How sure the answer is:
 * - `exact`: the commit before it on the first-parent line did not list the version (or had no such manifest);
 * - `root`: it has been there since the branch's first commit;
 * - `limit`: still there at the oldest commit gitlib looked at, so it arrived at that commit or earlier.
 */
export type SinceWhenBound = "exact" | "root" | "limit";

export interface SinceWhen {
  /** The manifest, as a path in the repository (no leading slash). */
  manifest: string;
  /** The scanned commit gitlib walked back from. */
  from: string;
  /** The commit the version arrived in (or the oldest one looked at, for `limit`). */
  commit: string;
  committedAt: string | null;
  subject: string | null;
  bound: SinceWhenBound;
  /** First-parent commits looked at, and different versions of the manifest read. */
  commitsChecked: number;
  versionsRead: number;
}

/**
 * Why there is no answer:
 * - `no-reader`: gitlib cannot read this kind of manifest (pom.xml, a binary);
 * - `not-at-start`: the manifest at the scanned commit does not list the version as gitlib reads it;
 * - `unreadable`: the manifest is too big, or git could not read it or the history;
 * - `no-clone`: the clone was not found where gitlib last saw it.
 */
export type SinceWhenProblem = "no-reader" | "not-at-start" | "unreadable" | "no-clone";

export type SinceWhenResult =
  | { ok: true; sinceWhen: SinceWhen }
  | { ok: false; problem: SinceWhenProblem; message: string; manifest: string; from: string };

export interface SinceWhenInput {
  /** The scanned commit to walk back from. */
  from: string;
  /** The manifest path as Syft gave it (`/package-lock.json`) or as a repository path. */
  manifest: string;
  pkg: ManifestPackage;
}

export interface SinceWhenLimits {
  maxCommits?: number;
  maxVersions?: number;
}

/** Derived answers by (commit, manifest, package, version): history behind a commit never changes. */
const cache = new Map<string, SinceWhenResult>();
const CACHE_SIZE = 2_000;

/** Forgets the answers kept in memory (tests). */
export function clearSinceWhenCache(): void {
  cache.clear();
}

const failure = (problem: SinceWhenProblem, message: string, manifest: string, from: string): SinceWhenResult => ({ ok: false, problem, message, manifest, from });

/**
 * When `input.pkg` at its version arrived in `input.manifest`, walking back the first-parent line from `input.from`.
 * Kept in memory once worked out, except when git could not answer (it may next time).
 */
export function sinceWhen(history: ManifestHistory, input: SinceWhenInput, limits: SinceWhenLimits = {}): SinceWhenResult {
  const manifest = input.manifest.replace(/^\/+/, "");
  const maxCommits = limits.maxCommits ?? SINCE_WHEN_MAX_COMMITS;
  const maxVersions = limits.maxVersions ?? SINCE_WHEN_MAX_VERSIONS;
  const key = [input.from, manifest, input.pkg.ecosystem ?? "", input.pkg.name, input.pkg.version, maxCommits, maxVersions].join("\u0000");
  const kept = cache.get(key);
  if (kept) return kept;
  const result = walk(history, input.from, manifest, input.pkg, maxCommits, maxVersions);
  if (result.ok || result.problem === "no-reader" || result.problem === "not-at-start") {
    if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
    cache.set(key, result);
  }
  return result;
}

function walk(history: ManifestHistory, from: string, manifest: string, pkg: ManifestPackage, maxCommits: number, maxVersions: number): SinceWhenResult {
  if (manifestKind(manifest) === null) {
    return failure("no-reader", `gitlib can't read ${manifest} to tell when ${pkg.name} ${pkg.version} arrived`, manifest, from);
  }
  const line = history.firstParents(from, maxCommits);
  if (line === null || line.commits[0] !== from) return failure("unreadable", "git could not read the default branch's history", manifest, from);
  const blobs = history.blobsAt(line.commits, manifest);
  if (blobs === null) return failure("unreadable", `git could not read ${manifest} in the history`, manifest, from);

  // Commits in a row with the same manifest blob have the same manifest: read each version once.
  const runs: { blob: string | null; oldest: number }[] = [];
  blobs.forEach((blob, index) => {
    const last = runs[runs.length - 1];
    if (last && last.blob === blob) last.oldest = index;
    else runs.push({ blob, oldest: index });
  });

  const listed = new Map<string, boolean>();
  let versionsRead = 0;
  const lists = (blob: string): boolean | "unreadable" => {
    const known = listed.get(blob);
    if (known !== undefined) return known;
    const text = history.readBlob(blob);
    versionsRead++;
    if (text === null) return "unreadable";
    const has = manifestHasPackage(manifest, text, pkg) === true;
    listed.set(blob, has);
    return has;
  };

  let present = -1;
  let bound: SinceWhenBound | null = null;
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    if (run.blob !== null && !listed.has(run.blob) && listed.size >= maxVersions) {
      bound = "limit";
      break;
    }
    const has = run.blob === null ? false : lists(run.blob);
    if (has === "unreadable") {
      if (index === 0) return failure("unreadable", `${manifest} at ${from.slice(0, 12)} is too big or could not be read`, manifest, from);
      // An old version that can't be read: say how far back the answer is sure.
      bound = "limit";
      break;
    }
    if (!has) {
      if (index === 0) {
        return failure("not-at-start", `${manifest} at ${from.slice(0, 12)} does not list ${pkg.name} ${pkg.version} the way gitlib reads it`, manifest, from);
      }
      bound = "exact";
      break;
    }
    present = index;
  }
  bound ??= line.complete ? "root" : "limit";
  const commit = line.commits[runs[present]!.oldest]!;
  const info = history.commitInfo([commit]).get(commit);
  return {
    ok: true,
    sinceWhen: {
      manifest,
      from,
      commit,
      committedAt: info?.committedAt ?? null,
      subject: info?.subject ?? null,
      bound,
      commitsChecked: runs[present]!.oldest + 1,
      versionsRead,
    },
  };
}
