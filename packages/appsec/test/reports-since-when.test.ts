import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearSinceWhenCache, gitManifestHistory, sinceWhen, type CommitInfo, type ManifestHistory, type ManifestPackage } from "../src/index.js";
import { IdentityFixture } from "./identities-fixture.js";

const lodash: ManifestPackage = { ecosystem: "npm", name: "lodash", version: "4.17.20" };
const lock = (version: string | null) =>
  JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, ...(version ? { "node_modules/lodash": { version } } : {}) } }, null, 2);

/**
 * A first-parent line in memory, newest first: each commit's manifest text (null: no manifest). Counts what it is asked,
 * so tests can see how much was read.
 */
class FakeHistory implements ManifestHistory {
  readonly reads: string[] = [];
  constructor(
    private readonly line: { commit: string; manifest: string | null }[],
    private readonly rootReached = true,
  ) {}
  firstParents(start: string, limit: number) {
    const from = this.line.findIndex((entry) => entry.commit === start);
    if (from === -1) return null;
    const commits = this.line.slice(from).map((entry) => entry.commit);
    return { commits: commits.slice(0, limit), complete: this.rootReached && commits.length <= limit };
  }
  blobsAt(commits: readonly string[]) {
    return commits.map((commit) => {
      const text = this.line.find((entry) => entry.commit === commit)?.manifest ?? null;
      return text === null ? null : `blob:${text}`;
    });
  }
  readBlob(blob: string) {
    this.reads.push(blob);
    return blob.slice("blob:".length);
  }
  commitInfo(commits: readonly string[]) {
    return new Map<string, CommitInfo>(commits.map((commit) => [commit, { commit, committedAt: `2026-01-0${commit.slice(-1)}T00:00:00.000Z`, subject: `commit ${commit}` }]));
  }
}

const sha = (n: number) => String(n).padStart(40, "0");

beforeEach(() => clearSinceWhenCache());

describe("since when, along the first-parent line", () => {
  it("is the commit the version arrived in: the start of the unbroken run that reaches the scanned commit", () => {
    // Newest first: 6..1. lodash 4.17.20 arrived in 4; 3 had 4.17.19; 2 had none; 1 had 4.17.20 (an earlier run).
    const history = new FakeHistory([
      { commit: sha(6), manifest: lock("4.17.20") },
      { commit: sha(5), manifest: lock("4.17.20") },
      { commit: sha(4), manifest: lock("4.17.20") },
      { commit: sha(3), manifest: lock("4.17.19") },
      { commit: sha(2), manifest: lock(null) },
      { commit: sha(1), manifest: lock("4.17.20") },
    ]);
    const result = sinceWhen(history, { from: sha(6), manifest: "/package-lock.json", pkg: lodash });
    expect(result).toEqual({
      ok: true,
      sinceWhen: {
        manifest: "package-lock.json",
        from: sha(6),
        commit: sha(4),
        committedAt: "2026-01-04T00:00:00.000Z",
        subject: `commit ${sha(4)}`,
        bound: "exact",
        commitsChecked: 3,
        versionsRead: 2,
      },
    });
    // Commits with the same manifest are one read; the walk stopped at the first commit without the version.
    expect(history.reads).toHaveLength(2);
  });

  it("says since the first commit when it was always there, and 'at or before' when the walk stopped at a limit", () => {
    const always = new FakeHistory([
      { commit: sha(3), manifest: lock("4.17.20") },
      { commit: sha(2), manifest: lock("4.17.20") },
      { commit: sha(1), manifest: lock("4.17.20") + " " },
    ]);
    expect(sinceWhen(always, { from: sha(3), manifest: "package-lock.json", pkg: lodash })).toMatchObject({ ok: true, sinceWhen: { commit: sha(1), bound: "root" } });

    const long = [5, 4, 3, 2, 1].map((n) => ({ commit: sha(n), manifest: lock("4.17.20") + " ".repeat(n) }));
    expect(sinceWhen(new FakeHistory(long), { from: sha(5), manifest: "package-lock.json", pkg: lodash }, { maxCommits: 3 })).toMatchObject({
      ok: true,
      sinceWhen: { commit: sha(3), bound: "limit", commitsChecked: 3 },
    });
    const capped = new FakeHistory(long);
    expect(sinceWhen(capped, { from: sha(5), manifest: "package-lock.json", pkg: lodash }, { maxVersions: 2 })).toMatchObject({
      ok: true,
      sinceWhen: { commit: sha(4), bound: "limit", versionsRead: 2 },
    });
    expect(capped.reads).toHaveLength(2);
    // A history that stops before the root (a cut-off clone) is never "since the first commit".
    expect(sinceWhen(new FakeHistory(long.slice(0, 2), false), { from: sha(5), manifest: "package-lock.json", pkg: lodash })).toMatchObject({
      ok: true,
      sinceWhen: { commit: sha(4), bound: "limit" },
    });
  });

  it("ends the run where the manifest did not exist yet", () => {
    const history = new FakeHistory([
      { commit: sha(2), manifest: lock("4.17.20") },
      { commit: sha(1), manifest: null },
    ]);
    expect(sinceWhen(history, { from: sha(2), manifest: "package-lock.json", pkg: lodash })).toMatchObject({ ok: true, sinceWhen: { commit: sha(2), bound: "exact" } });
  });

  it("says why when it can't tell: a manifest it can't read, or one that doesn't list the version at the scanned commit", () => {
    const history = new FakeHistory([{ commit: sha(1), manifest: lock("4.17.21") }]);
    expect(sinceWhen(history, { from: sha(1), manifest: "/pom.xml", pkg: lodash })).toMatchObject({ ok: false, problem: "no-reader", manifest: "pom.xml" });
    expect(sinceWhen(history, { from: sha(1), manifest: "/package-lock.json", pkg: lodash })).toMatchObject({ ok: false, problem: "not-at-start" });
    expect(sinceWhen(history, { from: sha(9), manifest: "/package-lock.json", pkg: lodash })).toMatchObject({ ok: false, problem: "unreadable" });
  });

  it("keeps an answer once worked out: history behind a commit never changes", () => {
    const history = new FakeHistory([
      { commit: sha(2), manifest: lock("4.17.20") },
      { commit: sha(1), manifest: lock(null) },
    ]);
    sinceWhen(history, { from: sha(2), manifest: "package-lock.json", pkg: lodash });
    sinceWhen(history, { from: sha(2), manifest: "/package-lock.json", pkg: lodash });
    expect(history.reads).toHaveLength(2);
  });
});

describe("since when, read from a clone's git history", () => {
  let fx: IdentityFixture;
  beforeEach(() => {
    fx = new IdentityFixture();
  });
  afterEach(() => fx.cleanup());

  function commitFile(repo: string, file: string, content: string, message: string): string {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
    fx.git(repo, "add", file);
    return fx.commit(repo, message);
  }

  it("follows first parents only, so a version merged in from a branch arrived with the merge, and never reads the working folder", () => {
    const repo = fx.repo("acme/widget");
    commitFile(repo, "package-lock.json", lock("4.17.19"), "lodash 4.17.19");
    fx.git(repo, "checkout", "--quiet", "-b", "upgrade");
    const onBranch = commitFile(repo, "package-lock.json", lock("4.17.20"), "lodash 4.17.20");
    fx.git(repo, "checkout", "--quiet", "main");
    commitFile(repo, "README.md", "hello", "docs");
    fx.git(repo, "merge", "--quiet", "--no-ff", "-m", "Merge upgrade", "upgrade");
    const merge = fx.git(repo, "rev-parse", "HEAD");
    const tip = commitFile(repo, "README.md", "hello again", "more docs");
    // What is in the working folder does not count: only the commits.
    fs.writeFileSync(path.join(repo, "package-lock.json"), lock(null));

    const result = sinceWhen(gitManifestHistory(repo), { from: tip, manifest: "/package-lock.json", pkg: lodash });
    expect(result).toMatchObject({ ok: true, sinceWhen: { commit: merge, subject: "Merge upgrade", bound: "exact", commitsChecked: 2 } });
    expect(result.ok && result.sinceWhen.committedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
    expect(merge).not.toBe(onBranch);

    // A manifest in a folder, there since the first commit it was added in.
    const nested = commitFile(repo, "apps/web/package-lock.json", lock("4.17.20"), "web app");
    expect(sinceWhen(gitManifestHistory(repo), { from: nested, manifest: "/apps/web/package-lock.json", pkg: lodash })).toMatchObject({
      ok: true,
      sinceWhen: { commit: nested, bound: "exact" },
    });
  });

  it("says since the first commit when the version has been there from the start", () => {
    const repo = fx.path("acme/gadget");
    fs.mkdirSync(repo, { recursive: true });
    fx.git(fx.gitRoot, "init", "--quiet", "--initial-branch=main", repo);
    const first = commitFile(repo, "yarn.lock", 'lodash@^4.17.0:\n  version "4.17.20"\n', "first");
    const tip = commitFile(repo, "README.md", "x", "second");
    expect(sinceWhen(gitManifestHistory(repo), { from: tip, manifest: "yarn.lock", pkg: lodash })).toMatchObject({ ok: true, sinceWhen: { commit: first, bound: "root" } });
  });
});
