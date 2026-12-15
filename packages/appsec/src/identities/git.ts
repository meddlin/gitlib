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

/**
 * Every tag in the repo and the commit it names (`refs/tags/v1.0` → sha), reading the refs only. An annotated tag
 * is followed to its commit; a tag of a tree or a blob is left out, since there is no commit to scan. Null when git
 * cannot read the repo. Ref names cannot hold spaces, so the fields are split on them.
 */
export function readTags(repoPath: string, runCommand: RunCommand): Map<string, string> | null {
  const output = run(runCommand, repoPath, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(objecttype) %(*objectname) %(*objecttype)",
    "refs/tags",
  ]);
  if (output === null) return null;
  const tags = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [ref, object, type, target, targetType] = line.trim().split(" ");
    if (!ref || !object) continue;
    let commit: string | null = null;
    if (type === "commit") commit = object;
    else if (type === "tag" && targetType === "commit") commit = target ?? null;
    else if (type === "tag" && targetType === "tag") {
      // A tag of a tag: let git peel it the whole way.
      commit = run(runCommand, repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() ?? null;
    }
    if (commit && COMMIT_SHA.test(commit)) tags.set(ref, commit);
  }
  return tags;
}
