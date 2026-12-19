import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApplication, DEFAULT_IGNORE_DIRS, type GitLibApp } from "@gitlib/core";
import {
  ForgeError,
  openAppsecDatabase,
  type AppsecDatabase,
  type ForgeClient,
  type ForgeProvider,
  type ForgeReleaseList,
  type ForgeRepoRef,
  type ForgeRepository,
  type IdentityContext,
} from "../src/index.js";
import { DatabaseSync, FakeClock } from "./db-fixture.js";

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

/**
 * A gitlib home with appsec on, a scan root of real git repositories made in a temp folder, and appsec.db on a clock
 * the test moves. Forges are faked (`FakeForge`); git is real, as in core's lineage and planning tests.
 */
export class IdentityFixture {
  readonly base: string;
  readonly gitRoot: string;
  readonly appHome: string;
  readonly clock = new FakeClock();
  readonly app: GitLibApp;
  readonly db: AppsecDatabase;
  /**
   * The author, committer and tagger date git writes, or null for the machine's real time. The real time is after
   * the fake clock's, so by default a tag's own date is later than when gitlib saw it, and gitlib does not use it
   * (no `tag_date` release): set this to test tag dates.
   */
  gitDate: string | null = null;

  constructor() {
    this.base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-identities-")));
    this.gitRoot = path.join(this.base, "git");
    this.appHome = path.join(this.base, "gitlib-home");
    fs.mkdirSync(this.gitRoot);
    fs.mkdirSync(this.appHome);
    const ignore = DEFAULT_IGNORE_DIRS.map((dir) => `  "${dir}",`).join("\n");
    fs.writeFileSync(
      path.join(this.appHome, "config.toml"),
      [`roots = ["${this.gitRoot}"]`, "ignore_dirs = [", ignore, "]", "[search]", "enabled = false", "[appsec]", "enabled = true", ""].join("\n"),
    );
    this.app = createApplication({ GITLIB_HOME: this.appHome }, undefined, null, null, null);
    this.db = openAppsecDatabase(this.app.config, { clock: this.clock.now });
  }

  ctx(forge: ForgeClient | null = null): IdentityContext {
    return { app: this.app, db: this.db, forge };
  }

  path(relativePath: string): string {
    return path.join(this.gitRoot, relativePath);
  }

  git(repo: string, ...args: string[]): string {
    const env = this.gitDate === null ? process.env : { ...process.env, GIT_AUTHOR_DATE: this.gitDate, GIT_COMMITTER_DATE: this.gitDate };
    return execFileSync("git", ["-C", repo, ...IDENTITY, ...args], { encoding: "utf-8", stdio: "pipe", env }).trim();
  }

  /** A repo on `main` (whatever the machine's default) with one commit, returning its path. */
  repo(relativePath: string, firstMessage = `first in ${relativePath}`): string {
    const repo = this.path(relativePath);
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo], { stdio: "pipe" });
    this.commit(repo, firstMessage);
    return repo;
  }

  commit(repo: string, message: string): string {
    this.git(repo, "commit", "--quiet", "--allow-empty", "-m", message);
    return this.git(repo, "rev-parse", "HEAD");
  }

  /** A clone of `source` with origin/HEAD set (as `git clone` does), its origin then pointed at `originUrl`. */
  clone(source: string, relativePath: string, originUrl?: string, ...options: string[]): string {
    const target = this.path(relativePath);
    execFileSync("git", ["clone", "--quiet", ...options, `file://${source}`, target], { stdio: "pipe" });
    if (originUrl) this.git(target, "remote", "set-url", "origin", originUrl);
    return target;
  }

  move(from: string, to: string): void {
    fs.mkdirSync(path.dirname(this.path(to)), { recursive: true });
    fs.renameSync(this.path(from), this.path(to));
  }

  /** Every text value in appsec.db, for checking that something never got stored. */
  allText(): string {
    const db = new DatabaseSync(this.app.config.appsecDbPath, { readOnly: true });
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
    } finally {
      db.close();
    }
  }

  /** Rows of a fact table, oldest first, without ids and recording ids. */
  rows(table: string): Record<string, unknown>[] {
    const db = new DatabaseSync(this.app.config.appsecDbPath, { readOnly: true });
    try {
      return (db.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[]).map(({ id: _id, recording_id: _r, ...rest }) => ({ ...rest }));
    } finally {
      db.close();
    }
  }

  cleanup(): void {
    fs.rmSync(this.base, { recursive: true, force: true });
  }
}

/** A forge that answers from what the test put in it, and can be made to fail. */
export class FakeForge implements ForgeClient {
  private readonly repos = new Map<string, ForgeRepository>();
  private readonly releaseLists = new Map<string, ForgeReleaseList>();
  failing: string | null = null;
  readonly asked: string[] = [];

  providerFor(host: string): ForgeProvider | null {
    if (host === "github.com") return "github";
    if (host === "gitlab.example.com") return "gitlab";
    return null;
  }

  /** Puts a repository on the forge, findable by its slug and any earlier slugs (as a rename redirects). */
  put(repo: Omit<ForgeRepository, "webUrl" | "defaultBranch"> & Partial<ForgeRepository>, ...oldSlugs: string[]): ForgeRepository {
    const full: ForgeRepository = { defaultBranch: "main", webUrl: `https://${repo.host}/${repo.slug}`, ...repo };
    for (const slug of [repo.slug, ...oldSlugs]) this.repos.set(`${repo.host}/${slug}`.toLowerCase(), full);
    return full;
  }

  remove(host: string, slug: string): void {
    this.repos.delete(`${host}/${slug}`.toLowerCase());
  }

  setReleases(repo: Pick<ForgeRepository, "host" | "repoId">, list: ForgeReleaseList): void {
    this.releaseLists.set(`${repo.host}:${repo.repoId}`, list);
  }

  async repository(ref: ForgeRepoRef): Promise<ForgeRepository | null> {
    this.asked.push(`repository ${ref.provider} ${ref.host} ${ref.slug}`);
    if (this.failing) throw new ForgeError(this.failing);
    return this.repos.get(`${ref.host}/${ref.slug}`.toLowerCase()) ?? null;
  }

  async releases(repo: ForgeRepository): Promise<ForgeReleaseList> {
    this.asked.push(`releases ${repo.host} ${repo.repoId}`);
    if (this.failing) throw new ForgeError(this.failing);
    return this.releaseLists.get(`${repo.host}:${repo.repoId}`) ?? { releases: [], complete: true };
  }
}
