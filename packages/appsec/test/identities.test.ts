import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPSEC_MIGRATIONS,
  AppsecDisabledError,
  AppsecWatchError,
  clientActor,
  COPY_LINEAGES,
  forgeCopyKey,
  isLocalCopyKey,
  lastIdentitySync,
  listReleases,
  releaseRemotes,
  listWatched,
  newLocalCopyKey,
  openAppsecDatabase,
  parseGitHubReleases,
  parseGitHubRepository,
  parseGitLabProject,
  parseGitLabReleases,
  relinkCopy,
  setShipTime,
  syncIdentities,
  tipBehindWarning,
  unwatchRepos,
  watchRepos,
  type LocalCopyKey,
} from "../src/index.js";
import { FakeForge, IdentityFixture } from "./identities-fixture.js";

let fx: IdentityFixture;
beforeEach(() => {
  fx = new IdentityFixture();
});
afterEach(() => fx.cleanup());

const cli = { actor: clientActor("cli") };

async function watchOne(selector: string, forge: FakeForge | null = null): Promise<LocalCopyKey> {
  fx.app.refresh();
  const result = await watchRepos(fx.ctx(forge), [selector], cli);
  expect(result.added).toHaveLength(1);
  return result.added[0]!.copy;
}

describe("the watched list", () => {
  it("adds repos as recorded facts, with a gitlib-assigned copy key, and removes them the same way", async () => {
    fx.repo("alpha");
    fx.repo("beta");
    fx.app.refresh();

    const added = await watchRepos(fx.ctx(), ["alpha", "beta"], cli);
    expect(added.added.map((entry) => entry.path)).toEqual(["alpha", "beta"]);
    expect(added.added.every((entry) => isLocalCopyKey(entry.copy))).toBe(true);
    expect(added.sync?.outcome).toBe("ok");

    // Adding again changes nothing.
    const again = await watchRepos(fx.ctx(), ["alpha"], cli);
    expect(again).toEqual({ added: [], alreadyWatched: ["alpha"], sync: null });
    expect(listWatched(fx.ctx()).map((repo) => repo.path)).toEqual(["alpha", "beta"]);

    const alpha = added.added[0]!.copy;
    expect(unwatchRepos(fx.ctx(), ["alpha"], cli).removed).toEqual([{ copy: alpha, path: "alpha" }]);
    expect(listWatched(fx.ctx()).map((repo) => repo.path)).toEqual(["beta"]);
    expect(() => unwatchRepos(fx.ctx(), ["alpha"], cli)).toThrow(AppsecWatchError);

    // Watching it again picks up the same copy and its facts.
    const back = await watchRepos(fx.ctx(), ["alpha"], cli);
    expect(back.added).toEqual([{ copy: alpha, path: "alpha" }]);
    expect(fx.rows("watched_copies").filter((row) => row["copy"] === alpha).map((row) => row["removed"])).toEqual([0, 1, 0]);

    // Who did it is on the recordings.
    expect(fx.db.listRuns({ kind: "user" }).every((run) => run.actor === "user:cli")).toBe(true);
  });

  it("refuses repos gitlib has not scanned and linked worktrees", async () => {
    fx.repo("alpha");
    fx.git(fx.path("alpha"), "worktree", "add", "--quiet", "-b", "wt", fx.path("alpha-wt"));
    fx.app.refresh();

    await expect(watchRepos(fx.ctx(), ["nope"], cli)).rejects.toThrow(/nope/);
    await expect(watchRepos(fx.ctx(), ["alpha-wt"], cli)).rejects.toThrow(/linked worktree/);
    expect(fx.rows("watched_copies")).toEqual([]);
  });

  it("records each watched repo's lineage, default-branch tip and tags, and a release per tag", async () => {
    const repo = fx.repo("alpha");
    const first = fx.git(repo, "rev-parse", "HEAD");
    fx.git(repo, "tag", "v1.0");
    const second = fx.commit(repo, "second");
    fx.git(repo, "tag", "-a", "v1.1", "-m", "annotated");

    fx.clock.set("2026-12-02T10:00:00.000Z");
    const copy = await watchOne("alpha");

    const [watched] = listWatched(fx.ctx());
    expect(watched).toMatchObject({
      copy,
      path: "alpha",
      found: true,
      canScan: true,
      problem: null,
      lineage: { root: first, defaultBranch: "refs/heads/main" },
      defaultTip: { ref: "refs/heads/main", commit: second },
      tags: 2,
      releases: 2,
    });
    expect(fx.rows("ref_observations")).toEqual([
      { copy, ref: "refs/tags/v1.0", commit_sha: first, gone: 0 },
      { copy, ref: "refs/tags/v1.1", commit_sha: second, gone: 0 },
      { copy, ref: "refs/heads/main", commit_sha: second, gone: 0 },
    ]);
    // Never seen before, so shipped "when gitlib first saw the tag", marked approximate.
    expect(listReleases(fx.db, copy)).toEqual([
      { tag: "v1.0", commit: first, shippedAt: expect.stringMatching(/^2026-12-02T10:00/), source: "tag_seen", approximate: true, forgeReleaseId: null },
      { tag: "v1.1", commit: second, shippedAt: expect.stringMatching(/^2026-12-02T10:00/), source: "tag_seen", approximate: true, forgeReleaseId: null },
    ]);
  });

  it("records only what changed on later syncs, and when a ref goes", async () => {
    const repo = fx.repo("alpha");
    fx.git(repo, "tag", "v1.0");
    const copy = await watchOne("alpha");
    const before = { refs: fx.rows("ref_observations").length, lineages: fx.rows("copy_lineages").length };

    await syncIdentities(fx.ctx(), { trigger: "cli" });
    expect(fx.rows("ref_observations")).toHaveLength(before.refs);
    expect(fx.rows("copy_lineages")).toHaveLength(before.lineages);

    const tip = fx.commit(repo, "second");
    fx.git(repo, "tag", "-d", "v1.0");
    fx.git(repo, "tag", "v2.0");
    fx.clock.set("2026-12-03T00:00:00.000Z");
    await syncIdentities(fx.ctx(), { trigger: "cli" });

    expect(fx.rows("ref_observations").slice(before.refs)).toEqual([
      { copy, ref: "refs/tags/v2.0", commit_sha: tip, gone: 0 },
      { copy, ref: "refs/heads/main", commit_sha: tip, gone: 0 },
      { copy, ref: "refs/tags/v1.0", commit_sha: expect.any(String), gone: 1 },
    ]);
    // The lineage did not change, so it was not recorded again; a deleted tag's release still shipped.
    expect(fx.rows("copy_lineages")).toHaveLength(before.lineages);
    expect(listReleases(fx.db, copy).map((release) => [release.tag, release.commit])).toEqual([
      ["v2.0", tip],
      ["v1.0", null],
    ]);
    expect(listWatched(fx.ctx())[0]).toMatchObject({ tags: 1, releases: 2 });
  });

  it("follows the newest remote's default branch, and warns when the scanned tip is behind another branch", async () => {
    // origin is a mirror that lags; gitlab is where work is pushed (as after a switch to GitLab).
    const upstream = fx.repo("upstream");
    const root = fx.git(upstream, "rev-parse", "HEAD");
    const clone = fx.clone(upstream, "widget");
    const primary = fx.path("primary.git");
    fx.git(fx.gitRoot, "clone", "--quiet", "--bare", `file://${upstream}`, primary);
    fx.git(clone, "remote", "add", "gitlab", `file://${primary}`);
    const work = fx.clone(primary, "work");
    const pushed = fx.commit(work, "pushed to gitlab only");
    fx.git(work, "push", "--quiet", "origin", "main");
    fx.git(clone, "fetch", "--quiet", "gitlab");
    fx.git(clone, "remote", "set-head", "gitlab", "main");

    const copy = await watchOne("widget");
    const watched = () => listWatched(fx.ctx()).find((repo) => repo.copy === copy)!;
    expect(watched()).toMatchObject({ lineage: { root, defaultBranch: "refs/remotes/gitlab/main" }, defaultTip: { ref: "refs/remotes/gitlab/main", commit: pushed }, tipBehind: [] });
    expect(tipBehindWarning(watched())).toBeNull();

    // The mirror catches up: a tie, so the branch followed before stays followed (no new lineage row).
    fx.git(upstream, "pull", "--quiet", `file://${primary}`, "main");
    fx.git(clone, "fetch", "--quiet", "origin");
    const lineages = fx.rows("copy_lineages").length;
    await syncIdentities(fx.ctx(), { trigger: "cli" });
    expect(fx.rows("copy_lineages")).toHaveLength(lineages);
    expect(watched().defaultTip).toEqual({ ref: "refs/remotes/gitlab/main", commit: pushed });

    // A commit on local main that no remote has yet: the scanned tip is behind it, and the warning says so.
    fx.git(clone, "merge", "--quiet", "--ff-only", "gitlab/main");
    fx.commit(clone, "not pushed yet");
    expect(watched().tipBehind).toEqual([{ branch: "refs/heads/main", tip: expect.any(String), commits: 1 }]);
    expect(tipBehindWarning(watched())).toBe(`The scanned tip, gitlab/main @ ${pushed.slice(0, 7)}, is behind: local main has 1 commit it lacks.`);
  });

  it("shows a watched repo without a lineage as one that can't be scanned, and records no lineage for it", async () => {
    const trunk = fx.repo("trunk-only");
    fx.git(trunk, "branch", "-m", "main", "trunk");
    fx.git(trunk, "tag", "v0.1");
    const upstream = fx.repo("upstream");
    fx.commit(upstream, "second");
    fx.clone(upstream, "shallow", undefined, "--depth", "1");
    const empty = fx.path("empty");
    fs.mkdirSync(empty);
    fx.git(empty, "init", "--quiet");
    fx.app.refresh();

    const result = await watchRepos(fx.ctx(), ["trunk-only", "shallow", "empty"], cli);
    expect(result.sync?.copies.map((copy) => [copy.path, copy.problem])).toEqual([
      ["empty", "no-commits"],
      ["shallow", "shallow"],
      ["trunk-only", "no-default-branch"],
    ]);

    const watched = listWatched(fx.ctx());
    expect(watched.map((repo) => [repo.path, repo.canScan, repo.lineageProblem])).toEqual([
      ["empty", false, "no-commits"],
      ["shallow", false, "shallow"],
      ["trunk-only", false, "no-default-branch"],
    ]);
    expect(watched.find((repo) => repo.path === "trunk-only")?.problem).toMatch(/^can't be scanned: it has no default branch: no remote names one, and there is no main or master/);
    expect(watched.find((repo) => repo.path === "shallow")?.problem).toMatch(/git fetch --unshallow/);
    expect(fx.rows("copy_lineages")).toEqual([]);
    // Refs have stable keys of their own, so the tags are still recorded.
    expect(watched.find((repo) => repo.path === "trunk-only")?.tags).toBe(1);
  });

  it("does nothing while appsec is off", async () => {
    fx.repo("alpha");
    fx.app.refresh();
    fx.app.config.appsec = { enabled: false, source: "settings", enabledFromEnv: false };
    await expect(watchRepos(fx.ctx(), ["alpha"], cli)).rejects.toThrow(AppsecDisabledError);
    expect(() => listWatched(fx.ctx())).toThrow(AppsecDisabledError);
    await expect(syncIdentities(fx.ctx(), { trigger: "cli" })).rejects.toThrow(AppsecDisabledError);
  });
});

describe("following local copies across moves", () => {
  it("keeps the copy key, lineage, refs and releases when a watched clone moves", async () => {
    const repo = fx.repo("alpha");
    fx.git(repo, "tag", "v1.0");
    const copy = await watchOne("alpha");
    const releases = listReleases(fx.db, copy);

    fx.move("alpha", "archive/alpha");
    fx.app.refresh();
    const result = await syncIdentities(fx.ctx(), { trigger: "rescan" });

    expect(result.copies).toEqual([{ copy, path: "archive/alpha", movedFrom: "alpha", found: true, problem: null, errors: [] }]);
    expect(listWatched(fx.ctx())).toMatchObject([{ copy, path: "archive/alpha", found: true, canScan: true }]);
    expect(fx.rows("local_copies")).toEqual([
      { copy, path: "alpha" },
      { copy, path: "archive/alpha" },
    ]);
    expect(listReleases(fx.db, copy)).toEqual(releases);
    // Nothing about the clone changed, so nothing but its place was recorded again.
    expect(fx.rows("ref_observations")).toHaveLength(2);
  });

  it("follows a move before adding, so a moved clone is not watched twice", async () => {
    fx.repo("alpha");
    const copy = await watchOne("alpha");
    fx.move("alpha", "moved");
    fx.app.refresh();

    const result = await watchRepos(fx.ctx(), ["moved"], cli);
    expect(result).toMatchObject({ added: [], alreadyWatched: ["moved"] });
    expect(listWatched(fx.ctx()).map((repo) => [repo.copy, repo.path])).toEqual([[copy, "moved"]]);
  });

  it("asks rather than guesses when two clones could be the one that moved, and relinks by hand", async () => {
    const original = fx.repo("alpha");
    const copy = await watchOne("alpha");
    fs.cpSync(original, fx.path("copy-one"), { recursive: true });
    fx.move("alpha", "copy-two");
    fx.app.refresh();

    const result = await syncIdentities(fx.ctx(), { trigger: "rescan" });
    expect(result.copies).toMatchObject([{ copy, path: "alpha", found: false }]);
    const [lost] = listWatched(fx.ctx());
    expect(lost).toMatchObject({ found: false, canScan: false });
    expect(lost?.problem).toMatch(/not found at alpha.*gitlib appsec watch relink alpha <new path>/);

    await relinkCopy(fx.ctx(), "alpha", "copy-two", cli);
    expect(listWatched(fx.ctx())).toMatchObject([{ copy, path: "copy-two", found: true, canScan: true }]);
    // The other clone is free to be watched as a copy of its own.
    const other = await watchRepos(fx.ctx(), ["copy-one"], cli);
    expect(other.added[0]?.copy).not.toBe(copy);
    await expect(relinkCopy(fx.ctx(), "copy-two", "copy-one", cli)).rejects.toThrow(/already another copy/);
  });

  it("uses planning's matching, so planning and appsec follow the same move", async () => {
    fx.repo("alpha");
    const copy = await watchOne("alpha");
    const issue = fx.app.createLocalIssue("alpha", { title: "Follow me" });

    fx.move("alpha", "renamed");
    fx.app.refresh();
    await syncIdentities(fx.ctx(), { trigger: "rescan" });

    expect(fx.app.getLocalIssue(issue.id).repoPath).toBe("renamed");
    expect(listWatched(fx.ctx())[0]).toMatchObject({ copy, path: "renamed" });
  });
});

describe("forge copies", () => {
  function githubClone(forge: FakeForge, slug = "acme/widget", url = `https://github.com/${slug}.git`) {
    const upstream = fx.repo("upstream");
    fx.git(upstream, "tag", "v1.0");
    const root = fx.git(upstream, "rev-parse", "HEAD");
    const clone = fx.clone(upstream, "widget", url);
    const repo = forge.put({ provider: "github", host: "github.com", repoId: 1296269, slug });
    return { upstream, clone, root, repo };
  }

  it("keys a forge repository by provider, host and numeric ID, keeps the slug as data, and links it through origin", async () => {
    const forge = new FakeForge();
    const { root } = githubClone(forge);
    const copy = await watchOne("widget", forge);
    const key = forgeCopyKey("github", "github.com", 1296269);

    expect(listWatched(fx.ctx())[0]?.forgeCopies).toEqual([
      { remote: "origin", copy: key, provider: "github", host: "github.com", repoId: 1296269, slug: "acme/widget", webUrl: "https://github.com/acme/widget" },
    ]);
    expect(fx.rows("copy_remotes")).toEqual([{ copy, remote: "origin", forge_copy: key, unlinked: 0 }]);
    // The forge repository shares the clone's lineage: the clone's default branch is origin's, and the forge agrees.
    expect(fx.db.readAsOf(COPY_LINEAGES).map((row) => [row["copy"], row["lineage_root"], row["default_branch"]])).toEqual([
      [key, root, "refs/heads/main"],
      [copy, root, "refs/remotes/origin/main"],
    ]);
  });

  it("follows a rename on the forge as the same forge copy", async () => {
    const forge = new FakeForge();
    githubClone(forge);
    await watchOne("widget", forge);

    forge.put({ provider: "github", host: "github.com", repoId: 1296269, slug: "acme/gadget" }, "acme/widget");
    await syncIdentities(fx.ctx(forge), { trigger: "web" });

    expect(fx.rows("forge_copies").map((row) => [row["copy"], row["slug"]])).toEqual([
      ["github:github.com:1296269", "acme/widget"],
      ["github:github.com:1296269", "acme/gadget"],
    ]);
    expect(fx.rows("copy_remotes")).toHaveLength(1);
    expect(listWatched(fx.ctx())[0]?.forgeCopies[0]?.slug).toBe("acme/gadget");
  });

  it("leaves links alone when the forge cannot answer or there is no forge client, and unlinks when told", async () => {
    const forge = new FakeForge();
    const { clone } = githubClone(forge);
    await watchOne("widget", forge);

    forge.failing = "GitHub rate limit reached. Try again later.";
    const failed = await syncIdentities(fx.ctx(forge), { trigger: "web" });
    expect(failed.outcome).toBe("partial");
    expect(failed.copies[0]?.errors).toEqual(["github acme/widget: GitHub rate limit reached. Try again later."]);
    expect(lastIdentitySync(fx.ctx())).toMatchObject({ outcome: "partial" });
    await syncIdentities(fx.ctx(null), { trigger: "cli" });
    expect(fx.rows("copy_remotes")).toHaveLength(1);

    // The forge says the repository is gone: the link is retracted.
    forge.failing = null;
    forge.remove("github.com", "acme/widget");
    await syncIdentities(fx.ctx(forge), { trigger: "web" });
    expect(listWatched(fx.ctx())[0]?.forgeCopies).toEqual([]);

    // A remote that names a host the client does not talk to is not a forge copy.
    fx.git(clone, "remote", "add", "mirror", "https://git.example.org/acme/widget.git");
    await syncIdentities(fx.ctx(forge), { trigger: "web" });
    expect(forge.asked.some((call) => call.includes("git.example.org"))).toBe(false);
  });

  it("never stores a remote's credentials", async () => {
    const forge = new FakeForge();
    githubClone(forge, "acme/widget", "https://x-access-token:s3cr3t-T0KEN@github.com/acme/widget.git");
    await watchOne("widget", forge);

    expect(listWatched(fx.ctx())[0]?.forgeCopies).toHaveLength(1);
    const stored = fx.allText();
    expect(stored).not.toContain("s3cr3t");
    expect(stored).not.toContain("x-access-token");
  });
});

describe("releases and ship times", () => {
  it("takes the ship time from a hand-set time, then the forge's release, then when gitlib saw the tag", async () => {
    const forge = new FakeForge();
    const upstream = fx.repo("upstream");
    fx.git(upstream, "tag", "v1.0");
    fx.git(upstream, "tag", "v2.0");
    fx.clone(upstream, "widget", "https://github.com/acme/widget.git");
    const repo = forge.put({ provider: "github", host: "github.com", repoId: 7, slug: "acme/widget" });

    fx.clock.set("2026-12-05T12:00:00.000Z");
    const copy = await watchOne("widget", null);
    const seenAt = listReleases(fx.db, copy)[0]!.shippedAt;
    expect(listReleases(fx.db, copy).map((r) => [r.tag, r.source, r.approximate])).toEqual([
      ["v1.0", "tag_seen", true],
      ["v2.0", "tag_seen", true],
    ]);

    // Forge data that arrives after the tag was seen still wins: precedence is by source, not by the newest row.
    forge.setReleases(repo, { releases: [{ tag: "v1.0", shippedAt: "2026-11-01T09:00:00.000Z", releaseId: 501 }], complete: true });
    fx.clock.set("2026-12-06T12:00:00.000Z");
    await syncIdentities(fx.ctx(forge), { trigger: "web" });
    // The facts are recorded with the job's outcome row, a moment after it started.
    const afterForge = "2026-12-06T13:00:00.000Z";
    expect(listReleases(fx.db, copy)).toEqual([
      { tag: "v2.0", commit: expect.any(String), shippedAt: seenAt, source: "tag_seen", approximate: true, forgeReleaseId: null },
      { tag: "v1.0", commit: expect.any(String), shippedAt: "2026-11-01T09:00:00.000Z", source: "forge", approximate: false, forgeReleaseId: 501 },
    ]);

    // A hand-set time beats both; clearing it falls back to the forge's.
    fx.clock.set("2026-12-07T12:00:00.000Z");
    expect(setShipTime(fx.ctx(), "widget", "v1.0", "2026-10-31T23:00:00Z", cli)).toMatchObject({ source: "manual", shippedAt: "2026-10-31T23:00:00.000Z" });
    expect(setShipTime(fx.ctx(), "widget", "v1.0", null, cli)).toMatchObject({ source: "forge", shippedAt: "2026-11-01T09:00:00.000Z" });
    expect(() => setShipTime(fx.ctx(), "widget", "v9.9", "2026-12-01", cli)).toThrow(/has not seen tag v9.9/);

    // As of before the forge sync, gitlib only knew when it saw the tag.
    expect(listReleases(fx.db, copy, { asOf: "2026-12-05T23:00:00Z" }).find((r) => r.tag === "v1.0")).toMatchObject({ source: "tag_seen", shippedAt: seenAt });
    expect(listReleases(fx.db, copy, { asOf: afterForge }).find((r) => r.tag === "v1.0")).toMatchObject({ source: "forge" });

    // A release deleted on the forge is retracted, but only when the forge's list was complete.
    forge.setReleases(repo, { releases: [], complete: false });
    await syncIdentities(fx.ctx(forge), { trigger: "web" });
    expect(listReleases(fx.db, copy).find((r) => r.tag === "v1.0")?.source).toBe("forge");
    forge.setReleases(repo, { releases: [], complete: true });
    await syncIdentities(fx.ctx(forge), { trigger: "web" });
    expect(listReleases(fx.db, copy).find((r) => r.tag === "v1.0")?.source).toBe("tag_seen");
  });
  it("takes forge ship times from the remote whose default branch is scanned, then origin's, tag by tag", async () => {
    const forge = new FakeForge();
    const upstream = fx.repo("upstream");
    fx.git(upstream, "tag", "v1.0");
    fx.git(upstream, "tag", "v2.0");
    const clone = fx.clone(upstream, "widget", "https://github.com/acme/widget.git");
    // GitLab is the primary: its main has a commit the GitHub mirror's lacks, so appsec follows gitlab/main.
    fx.git(clone, "remote", "add", "gitlab", "https://gitlab.example.com/acme/widget.git");
    const ahead = fx.git(clone, "commit-tree", "-p", "HEAD", "-m", "pushed to gitlab only", `${fx.git(clone, "rev-parse", "HEAD")}^{tree}`);
    fx.git(clone, "update-ref", "refs/remotes/gitlab/main", ahead);
    fx.git(clone, "symbolic-ref", "refs/remotes/gitlab/HEAD", "refs/remotes/gitlab/main");
    const github = forge.put({ provider: "github", host: "github.com", repoId: 7, slug: "acme/widget" });
    const gitlab = forge.put({ provider: "gitlab", host: "gitlab.example.com", repoId: 42, slug: "acme/widget" });
    forge.setReleases(github, {
      releases: [
        { tag: "v1.0", shippedAt: "2026-11-01T09:00:00.000Z", releaseId: 501 },
        { tag: "v2.0", shippedAt: "2026-11-20T09:00:00.000Z", releaseId: 502 },
      ],
      complete: true,
    });
    forge.setReleases(gitlab, { releases: [{ tag: "v2.0", shippedAt: "2026-11-21T10:00:00.000Z", releaseId: null }], complete: true });

    const copy = await watchOne("widget", forge);

    expect(listWatched(fx.ctx())[0]?.lineage?.defaultBranch).toBe("refs/remotes/gitlab/main");
    expect(forge.asked.filter((call) => call.startsWith("releases"))).toEqual(["releases gitlab.example.com 42", "releases github.com 7"]);
    // v2.0 has a GitLab release, so GitLab's time; v1.0 has none there, so the GitHub mirror's.
    expect(listReleases(fx.db, copy).map((release) => [release.tag, release.source, release.shippedAt, release.forgeReleaseId])).toEqual([
      ["v2.0", "forge", "2026-11-21T10:00:00.000Z", null],
      ["v1.0", "forge", "2026-11-01T09:00:00.000Z", 501],
    ]);
    expect(releaseRemotes("refs/remotes/gitlab/main")).toEqual(["gitlab", "origin"]);
    expect(releaseRemotes("refs/remotes/origin/main")).toEqual(["origin"]);
    expect(releaseRemotes("refs/heads/main")).toEqual(["origin"]);
  });
});

describe("tag dates for tags there before watching", () => {
  it("dates a tag already there at the first sync by its tagger date, else its commit's, and a tag seen later by when gitlib saw it", async () => {
    const repo = fx.repo("alpha");
    // A lightweight tag carries its commit's date: 1 June, written with a +02:00 offset.
    fx.gitDate = "2026-06-01T12:00:00+02:00";
    const first = fx.commit(repo, "first release");
    fx.git(repo, "tag", "v1.0");
    // An annotated tag carries its own tagger date, two weeks after its commit's.
    fx.gitDate = "2026-07-01T00:00:00Z";
    const second = fx.commit(repo, "second release");
    fx.gitDate = "2026-07-15T08:30:00Z";
    fx.git(repo, "tag", "-a", "v1.1", "-m", "annotated");

    fx.clock.set("2026-12-02T10:00:00.000Z");
    const copy = await watchOne("alpha");
    const seenAt = fx.rows("releases").find((row) => row.source === "tag_seen")!.shipped_at as string;
    expect(seenAt).toMatch(/^2026-12-02T10:00/);
    expect(listReleases(fx.db, copy)).toEqual([
      { tag: "v1.1", commit: second, shippedAt: "2026-07-15T08:30:00.000Z", source: "tag_date", approximate: true, forgeReleaseId: null },
      { tag: "v1.0", commit: first, shippedAt: "2026-06-01T10:00:00.000Z", source: "tag_date", approximate: true, forgeReleaseId: null },
    ]);
    // When gitlib first saw each tag is kept too, as its own source.
    expect(fx.rows("releases")).toEqual([
      { copy, tag: "v1.0", source: "tag_seen", shipped_at: seenAt, approximate: 1, forge_release_id: null, retracted: 0 },
      { copy, tag: "v1.0", source: "tag_date", shipped_at: "2026-06-01T10:00:00.000Z", approximate: 1, forge_release_id: null, retracted: 0 },
      { copy, tag: "v1.1", source: "tag_seen", shipped_at: seenAt, approximate: 1, forge_release_id: null, retracted: 0 },
      { copy, tag: "v1.1", source: "tag_date", shipped_at: "2026-07-15T08:30:00.000Z", approximate: 1, forge_release_id: null, retracted: 0 },
    ]);

    // Tags made after the first sync keep when gitlib first saw them, whatever date they carry.
    fx.gitDate = "2026-05-01T00:00:00Z";
    fx.commit(repo, "backdated");
    fx.git(repo, "tag", "-a", "v2.0", "-m", "backdated annotated");
    fx.git(repo, "tag", "v2.0-light");
    fx.clock.set("2026-12-05T12:00:00.000Z");
    await syncIdentities(fx.ctx(), { trigger: "cli" });
    const releases = listReleases(fx.db, copy);
    expect(releases.map((release) => [release.tag, release.source, release.approximate])).toEqual([
      ["v2.0", "tag_seen", true],
      ["v2.0-light", "tag_seen", true],
      ["v1.1", "tag_date", true],
      ["v1.0", "tag_date", true],
    ]);
    expect(releases[0]!.shippedAt).toMatch(/^2026-12-05T12:00/);

    // Nothing new on a sync that finds nothing new; a hand-set time and the forge's still win over a tag date.
    const count = fx.rows("releases").length;
    await syncIdentities(fx.ctx(), { trigger: "cli" });
    expect(fx.rows("releases")).toHaveLength(count);
    expect(setShipTime(fx.ctx(), "alpha", "v1.0", "2026-06-02T00:00:00Z", cli)).toMatchObject({ source: "manual", approximate: false });
    // As of before watching gitlib knew no releases at all.
    expect(listReleases(fx.db, copy, { asOf: "2026-12-01T00:00:00Z" })).toEqual([]);
  });

  it("keeps when gitlib saw a tag whose own date is after that (a wrong clock where it was made)", async () => {
    const repo = fx.repo("alpha");
    fx.gitDate = "2026-12-20T00:00:00Z";
    fx.git(repo, "tag", "-a", "v1.0", "-m", "from the future");
    fx.clock.set("2026-12-02T10:00:00.000Z");
    const copy = await watchOne("alpha");
    expect(listReleases(fx.db, copy).map((release) => [release.tag, release.source])).toEqual([["v1.0", "tag_seen"]]);
    expect(fx.rows("releases").map((row) => row.source)).toEqual(["tag_seen"]);
  });

  it("gives copies first synced before tag dates existed theirs on their next sync, only for the tags of that first sync", async () => {
    const repo = fx.repo("alpha");
    fx.gitDate = "2026-03-01T00:00:00Z";
    const old = fx.commit(repo, "old");
    fx.git(repo, "tag", "v1.0");
    fx.git(repo, "tag", "-a", "v1.1", "-m", "annotated");
    fx.git(repo, "tag", "v0.9");
    fx.gitDate = "2026-04-01T00:00:00Z";
    fx.git(repo, "tag", "-a", "v1.2", "-m", "annotated");
    fx.gitDate = null;

    // appsec.db as a gitlib before migration 10 left it: the first sync saw v0.9, v1.0 and v1.1 and wrote only tag_seen
    // releases; v1.2 was first seen by a later sync. v0.9 has since been deleted from the clone.
    fs.rmSync(fx.app.config.appsecDbPath, { force: true });
    const v9 = openAppsecDatabase(fx.app.config, { clock: fx.clock.now, migrations: APPSEC_MIGRATIONS.filter((migration) => migration.version <= 9) });
    const copy = newLocalCopyKey();
    const job = { kind: "job", actor: "job:identity-sync", source: "gitlib identities (lineage, copies, refs, releases)" } as const;
    fx.clock.set("2026-12-02T10:00:00.000Z");
    v9.record({ kind: "user", actor: "user:cli", source: "watched list" }, (facts) => {
      facts.insert("local_copies", { copy, path: "alpha" });
      facts.insert("watched_copies", { copy, removed: 0 });
    });
    const firstSync = v9.record(job, (facts) => {
      for (const ref of ["refs/heads/main", "refs/tags/v0.9", "refs/tags/v1.0", "refs/tags/v1.1"]) facts.insert("ref_observations", { copy, ref, commit_sha: old, gone: 0 });
      for (const tag of ["v0.9", "v1.0", "v1.1"]) {
        facts.insert("releases", { copy, tag, source: "tag_seen", shipped_at: facts.recording.recordedAt, approximate: 1, forge_release_id: null, retracted: 0 });
      }
    }).recording.recordedAt;
    fx.clock.set("2026-12-03T10:00:00.000Z");
    const laterSync = v9.record(job, (facts) => {
      facts.insert("ref_observations", { copy, ref: "refs/tags/v1.2", commit_sha: old, gone: 0 });
      facts.insert("releases", { copy, tag: "v1.2", source: "tag_seen", shipped_at: facts.recording.recordedAt, approximate: 1, forge_release_id: null, retracted: 0 });
    }).recording.recordedAt;
    fx.git(repo, "tag", "-d", "v0.9");

    // Opening it now applies migration 10, which keeps every release row.
    const upgraded = openAppsecDatabase(fx.app.config, { clock: fx.clock.now });
    expect(upgraded.schemaVersion()).toBe(APPSEC_MIGRATIONS.length);
    expect(fx.rows("releases").map((row) => [row.tag, row.source])).toEqual([
      ["v0.9", "tag_seen"],
      ["v1.0", "tag_seen"],
      ["v1.1", "tag_seen"],
      ["v1.2", "tag_seen"],
    ]);

    fx.clock.set("2026-12-04T10:00:00.000Z");
    fx.app.refresh();
    await syncIdentities(fx.ctx(), { trigger: "schedule" });
    expect(listReleases(fx.db, copy).map((release) => [release.tag, release.source, release.shippedAt])).toEqual([
      ["v1.2", "tag_seen", laterSync],
      // Gone from the clone, so its date cannot be read: it keeps when gitlib saw it.
      ["v0.9", "tag_seen", firstSync],
      ["v1.0", "tag_date", "2026-03-01T00:00:00.000Z"],
      ["v1.1", "tag_date", "2026-03-01T00:00:00.000Z"],
    ]);
    // Facts are not rewritten: as of before that sync, gitlib believed the watch time.
    expect(listReleases(fx.db, copy, { asOf: "2026-12-04T00:00:00Z" }).find((release) => release.tag === "v1.0")).toMatchObject({ source: "tag_seen", shippedAt: firstSync });
  });
});

describe("forge responses", () => {
  it("reads GitHub and GitLab repositories and releases, skipping drafts and upcoming releases", () => {
    expect(parseGitHubRepository("GitHub.com", { id: 1296269, full_name: "octocat/Hello-World", default_branch: "main", html_url: "https://github.com/octocat/Hello-World" })).toEqual({
      provider: "github",
      host: "github.com",
      repoId: 1296269,
      slug: "octocat/Hello-World",
      defaultBranch: "main",
      webUrl: "https://github.com/octocat/Hello-World",
    });
    expect(parseGitHubRepository("github.com", { full_name: "no/id" })).toBeNull();
    expect(parseGitLabProject("gitlab.example.com", { id: 3, path_with_namespace: "group/sub/project", default_branch: "trunk" })).toMatchObject({
      provider: "gitlab",
      repoId: 3,
      slug: "group/sub/project",
      defaultBranch: "trunk",
    });

    expect(
      parseGitHubReleases([
        { id: 1, tag_name: "v1.0", published_at: "2026-01-02T03:04:05Z", draft: false },
        { id: 2, tag_name: "v2.0-draft", published_at: null, draft: true },
        { id: 3, tag_name: "v1.1", published_at: "not a time" },
      ]),
    ).toEqual([{ tag: "v1.0", shippedAt: "2026-01-02T03:04:05.000Z", releaseId: 1 }]);
    expect(
      parseGitLabReleases([
        { tag_name: "v1.0", released_at: "2026-01-02T03:04:05.000+02:00", created_at: "2026-01-01T00:00:00Z" },
        { tag_name: "v2.0", released_at: "2027-01-01T00:00:00Z", upcoming_release: true },
      ]),
    ).toEqual([{ tag: "v1.0", shippedAt: "2026-01-02T01:04:05.000Z", releaseId: null }]);
  });
});
