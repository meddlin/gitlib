import type { SystemDeps } from "@gitlib/core";
import { COMMIT_SHA } from "./keys.js";

type RunCommand = SystemDeps["runCommand"];

const run = (runCommand: RunCommand, repoPath: string, args: readonly string[]): string | null => {
  try {
    const result = runCommand(["git", "-C", repoPath, ...args]);
    return result.status === 0 ? result.stdout : null;
  } catch {
    return null;
  }
};

/** A tag as git has it now: the commit it names, and the date gitlib takes as its approximate ship time. */
export interface TagRead {
  commit: string;
  /**
   * The annotated tag's tagger date, else the tagged commit's committer date, as written in the repo (ISO 8601 with
   * the writer's offset); null when git gives neither. It is what the tag says of itself, set by whoever made it.
   */
  date: string | null;
}

/**
 * Every tag in the repo, the commit it names and its date (`refs/tags/v1.0` → commit and date), reading the refs
 * only. An annotated tag is followed to its commit; a tag of a tree or a blob is left out, since there is no commit
 * to scan. Null when git cannot read the repo. Ref names and strict ISO dates cannot hold spaces, so the fields are
 * split on them; a field git leaves empty stays in its place.
 */
export function readTags(repoPath: string, runCommand: RunCommand): Map<string, TagRead> | null {
  const output = run(runCommand, repoPath, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(objecttype) %(*objectname) %(*objecttype) %(taggerdate:iso-strict) %(committerdate:iso-strict) %(*committerdate:iso-strict)",
    "refs/tags",
  ]);
  if (output === null) return null;
  const tags = new Map<string, TagRead>();
  for (const line of output.split("\n")) {
    const [ref, object, type, target, targetType, taggerDate, committerDate, targetCommitterDate] = line.trim().split(" ");
    if (!ref || !object) continue;
    let commit: string | null = null;
    if (type === "commit") commit = object;
    else if (type === "tag" && targetType === "commit") commit = target ?? null;
    else if (type === "tag" && targetType === "tag") {
      // A tag of a tag, from a git that peels one level only: let git peel it the whole way.
      commit = run(runCommand, repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() ?? null;
    }
    // A lightweight tag's own object is the commit; an annotated tag has a tagger date and its target the commit's.
    const date = (type === "commit" ? committerDate : taggerDate || targetCommitterDate) || null;
    if (commit && COMMIT_SHA.test(commit)) tags.set(ref, { commit, date });
  }
  return tags;
}
