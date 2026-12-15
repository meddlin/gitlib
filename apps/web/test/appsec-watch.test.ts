import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApplication, type GitLibApp } from "@gitlib/core";
import { ForgeError, type ForgeClient } from "@gitlib/appsec";
import { createWebForgeClient } from "../src/server/appsec-forge.server";
import {
  buildWatchedView,
  setForgeClientFactory,
  settleAppsecSync,
  syncAfterRescan,
  syncFromWeb,
  unwatchFromWeb,
  watchFromWeb,
} from "../src/server/appsec-watch.server";

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

let base: string;
let gitRoot: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-watch-")));
  gitRoot = path.join(base, "git");
  fs.mkdirSync(gitRoot);
});
afterEach(() => {
  setForgeClientFactory(undefined);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

function makeApp(appsec: boolean): GitLibApp {
  const home = path.join(base, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `roots = ["${gitRoot}"]\n\n[search]\nenabled = false\n\n[appsec]\nenabled = ${appsec}\n`);
  return createApplication({ GITLIB_HOME: home }, undefined, null, null, null);
}

/** A clone whose origin is on github.com, as most watched repos will be. */
function githubClone(name: string, slug: string): void {
  const upstream = path.join(base, `${name}-upstream`);
  fs.mkdirSync(upstream);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", upstream]);
  execFileSync("git", ["-C", upstream, ...IDENTITY, "commit", "--quiet", "--allow-empty", "-m", "first"]);
  execFileSync("git", ["-C", upstream, "tag", "v1.0"]);
  const clone = path.join(gitRoot, name);
  execFileSync("git", ["clone", "--quiet", `file://${upstream}`, clone]);
  execFileSync("git", ["-C", clone, "remote", "set-url", "origin", `https://github.com/${slug}.git`]);
}

const fakeForge = (): ForgeClient => ({
  providerFor: (host) => (host === "github.com" ? "github" : null),
  repository: async (ref) => ({ provider: "github", host: "github.com", repoId: 42, slug: ref.slug, defaultBranch: "main", webUrl: `https://github.com/${ref.slug}` }),
  releases: async () => ({ releases: [{ tag: "v1.0", shippedAt: "2026-11-01T00:00:00.000Z", releaseId: 9 }], complete: true }),
});

describe("the watched list from the web app", () => {
  it("bulk-adds repos, shows their identities and forge copies, and removes them", async () => {
    githubClone("widget", "acme/widget");
    const app = makeApp(true);
    app.refresh();
    setForgeClientFactory(fakeForge);

    const outcome = await watchFromWeb(["widget"], app);
    expect(outcome.added).toEqual(["widget"]);
    expect(outcome.view.repos).toEqual([
      expect.objectContaining({
        path: "widget",
        found: true,
        canScan: true,
        problem: null,
        defaultBranch: "refs/remotes/origin/main",
        tags: 1,
        releases: 1,
        forgeCopies: [{ remote: "origin", label: "github.com/acme/widget", url: "https://github.com/acme/widget" }],
      }),
    ]);
    expect(outcome.view.lastSync).toMatchObject({ outcome: "ok", errors: [] });

    const synced = await syncFromWeb(app);
    expect(synced.repos).toHaveLength(1);

    const copy = outcome.view.repos[0]!.copy;
    expect(unwatchFromWeb(copy, app).repos).toEqual([]);
    expect(buildWatchedView(app).repos).toEqual([]);
  });

  it("syncs after a rescan only while appsec is on, following a watched clone that moved", async () => {
    const off = makeApp(false);
    setForgeClientFactory(() => {
      throw new Error("No forge should be made while appsec is off.");
    });
    expect(() => syncAfterRescan(off)).not.toThrow();
    await settleAppsecSync();
    expect(fs.existsSync(off.config.appsecDbPath)).toBe(false);

    githubClone("widget", "acme/widget");
    const app = makeApp(true);
    app.refresh();
    // Nothing watched yet: a rescan does not create appsec.db.
    syncAfterRescan(app);
    await settleAppsecSync();
    expect(fs.existsSync(app.config.appsecDbPath)).toBe(false);

    setForgeClientFactory(fakeForge);
    const { view } = await watchFromWeb(["widget"], app);
    fs.mkdirSync(path.join(gitRoot, "archive"));
    fs.renameSync(path.join(gitRoot, "widget"), path.join(gitRoot, "archive", "widget"));
    app.refresh();
    syncAfterRescan(app);
    await settleAppsecSync();
    expect(buildWatchedView(app).repos).toMatchObject([{ copy: view.repos[0]!.copy, path: "archive/widget", found: true, canScan: true }]);
  });
});

describe("the web app's forge client", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("asks GitHub for a repository by its slug and keys it by the numeric ID it answers with", async () => {
    const fetchMock = vi.fn(async (url: URL | string) => {
      const target = String(url);
      if (target === "https://api.github.com/repos/acme/widget") return json({ id: 1296269, full_name: "acme/gadget", default_branch: "main", html_url: "https://github.com/acme/gadget" });
      if (target.startsWith("https://api.github.com/repos/acme/gone")) return json({ message: "Not Found" }, 404);
      if (target.startsWith("https://api.github.com/repos/acme/limited")) return json({ message: "rate limited" }, 403);
      throw new Error(`unexpected ${target}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createWebForgeClient();

    expect(client.providerFor("github.com")).toBe("github");
    expect(client.providerFor("git.example.org")).toBeNull();
    // A rename on GitHub redirects the old slug; the ID is what stays.
    expect(await client.repository({ provider: "github", host: "github.com", slug: "acme/widget" })).toEqual({
      provider: "github",
      host: "github.com",
      repoId: 1296269,
      slug: "acme/gadget",
      defaultBranch: "main",
      webUrl: "https://github.com/acme/gadget",
    });
    expect(await client.repository({ provider: "github", host: "github.com", slug: "acme/gone" })).toBeNull();
    await expect(client.repository({ provider: "github", host: "github.com", slug: "acme/limited" })).rejects.toThrow(ForgeError);
    // Not owner/repo, so not a GitHub repository, and GitHub is not asked.
    expect(await client.repository({ provider: "github", host: "github.com", slug: "a/b/c" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reads every page of GitHub releases, and GitLab projects and releases on the configured host", async () => {
    vi.stubEnv("GITLIB_GITLAB_URL", "https://gitlab.example.com");
    const fullPage = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, tag_name: `v0.${index}`, published_at: "2026-01-01T00:00:00Z" }));
    const fetchMock = vi.fn(async (url: URL | string) => {
      const target = new URL(String(url));
      if (target.pathname === "/repos/acme/widget/releases") {
        return json(target.searchParams.get("page") === "1" ? fullPage : [{ id: 500, tag_name: "v1.0", published_at: "2026-02-01T00:00:00Z" }]);
      }
      if (target.host === "gitlab.example.com" && target.pathname === "/api/v4/projects/group%2Fsub%2Fproject") {
        return json({ id: 77, path_with_namespace: "group/sub/project", default_branch: "trunk", web_url: "https://gitlab.example.com/group/sub/project" });
      }
      if (target.host === "gitlab.example.com" && target.pathname === "/api/v4/projects/77/releases") {
        return json([{ tag_name: "v2.0", released_at: "2026-03-01T00:00:00Z" }]);
      }
      throw new Error(`unexpected ${target.href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createWebForgeClient();

    const github = await client.releases({ provider: "github", host: "github.com", repoId: 1, slug: "acme/widget", defaultBranch: "main", webUrl: null });
    expect(github.complete).toBe(true);
    expect(github.releases).toHaveLength(101);
    expect(github.releases.at(-1)).toEqual({ tag: "v1.0", shippedAt: "2026-02-01T00:00:00.000Z", releaseId: 500 });

    expect(client.providerFor("gitlab.example.com")).toBe("gitlab");
    const project = await client.repository({ provider: "gitlab", host: "gitlab.example.com", slug: "group/sub/project" });
    expect(project).toMatchObject({ provider: "gitlab", repoId: 77, slug: "group/sub/project", defaultBranch: "trunk" });
    expect(await client.releases(project!)).toEqual({ releases: [{ tag: "v2.0", shippedAt: "2026-03-01T00:00:00.000Z", releaseId: null }], complete: true });
  });
});
