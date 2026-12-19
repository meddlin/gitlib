import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPSEC_SECRET_KEY_FILE,
  BackupError,
  backupFileName,
  createApplication,
  createBackup,
  pruneBackups,
  restoreBackup,
  verifyBackup,
} from "../src/index.js";
import { Fixture } from "./fixture.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

let fx: Fixture;
beforeEach(() => {
  fx = new Fixture();
  fx.writeConfig();
});
afterEach(() => fx.cleanup());

/** Populates fx.appHome the way real use does: a scanned repo with notes, plus planning data. */
function seed(): void {
  fx.makeRepo("tomato-planner", { "package.json": "{}" });
  const app = createApplication({ GITLIB_HOME: fx.appHome });
  app.refresh();
  app.saveRepositoryNotes("tomato-planner", "water on Tuesdays");
  app.saveRepositoryDescription("tomato-planner", "Garden planning");
  app.saveRepositoryFavorite("tomato-planner", true);
  const project = app.createProject("Garden");
  const issue = app.createLocalIssue("tomato-planner", { title: "Add frost warnings", body: "see forecast" });
  app.setLocalIssueProject(issue.id, project.id);
}

const archivePath = (name = backupFileName()) => path.join(fx.base, "out", name);

/** Rewrites one member of an archive without updating the manifest, simulating tampering. */
function tamper(archive: string, member: string, contents: Buffer): string {
  const dir = fs.mkdtempSync(path.join(fx.base, "tamper-"));
  execFileSync("tar", ["-xzf", archive, "-C", dir]);
  fs.writeFileSync(path.join(dir, member), contents);
  const out = path.join(fx.base, "tampered.tar.gz");
  execFileSync("tar", ["-czf", out, "-C", dir, ...fs.readdirSync(dir)]);
  return out;
}

describe("createBackup", () => {
  it("archives config and both databases with a manifest of checksums and counts", () => {
    seed();
    const result = createBackup(fx.appHome, archivePath());

    expect(result.manifest.files.map((file) => file.name).sort()).toEqual(["config.toml", "gitlib.db", "planning.db"]);
    expect(result.manifest.summary).toMatchObject({ repos: 1, notes: 1, descriptions: 1, favorites: 1, issues: 1, projects: 1 });
    expect(result.manifest.planningSchemaVersion).toBeGreaterThanOrEqual(3);
    expect(result.manifest.appsecSchemaVersion).toBeNull(); // appsec has stored nothing, so there is no appsec.db
    expect(fs.statSync(result.path).mode & 0o077).toBe(0); // private: it contains notes and config
    expect(verifyBackup(result.path).summary).toEqual(result.manifest.summary);
  });

  it("refuses to overwrite an existing archive", () => {
    seed();
    const target = archivePath();
    createBackup(fx.appHome, target);
    expect(() => createBackup(fx.appHome, target)).toThrow(/already exists/);
  });

  it("refuses when the app home has no data, which usually means GITLIB_HOME is wrong", () => {
    fs.rmSync(fx.appHome, { recursive: true });
    expect(() => createBackup(fx.appHome, archivePath())).toThrow(/Nothing to back up/);
  });

  it("leaves no staging files or half-written archives behind on failure", () => {
    seed();
    fs.rmSync(path.join(fx.appHome, "planning.db"));
    expect(() => createBackup(fx.appHome, archivePath())).toThrow(BackupError);
    expect(fs.existsSync(path.join(fx.base, "out"))).toBe(false);
  });
});

/**
 * Stands in for the appsec.db that @gitlib/appsec creates (core never imports appsec, so these tests make the file
 * by hand): a `recordings` table with `rows` rows at schema version 1.
 */
function writeAppsecDb(home: string, rows: number): void {
  fs.mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(path.join(home, "appsec.db"));
  db.exec("CREATE TABLE recordings (id INTEGER PRIMARY KEY, actor TEXT NOT NULL); PRAGMA user_version = 1");
  for (let i = 0; i < rows; i++) db.prepare("INSERT INTO recordings (actor) VALUES (?)").run(`user:owner-${i}`);
  db.close();
}

const appsecActors = (home: string): string[] => {
  const db = new DatabaseSync(path.join(home, "appsec.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT actor FROM recordings ORDER BY id").all() as { actor: string }[]).map((row) => row.actor);
  } finally {
    db.close();
  }
};

describe("appsec.db in backups", () => {
  it("is included whenever it exists, with its schema version and recordings counted", () => {
    seed();
    writeAppsecDb(fx.appHome, 2);
    const result = createBackup(fx.appHome, archivePath());

    expect(result.manifest.files.map((file) => file.name).sort()).toEqual(["appsec.db", "config.toml", "gitlib.db", "planning.db"]);
    expect(result.manifest.appsecSchemaVersion).toBe(1);
    expect(result.manifest.summary).toMatchObject({ recordings: 2, issues: 1 });
    expect(verifyBackup(result.path).appsecSchemaVersion).toBe(1);
  });

  it("is not required: a home where appsec never stored anything backs up without it", () => {
    seed();
    expect(createBackup(fx.appHome, archivePath()).manifest.files.map((file) => file.name)).not.toContain("appsec.db");
  });

  it("is restored like the other databases, with any stale journal cleared", () => {
    seed();
    writeAppsecDb(fx.appHome, 2);
    const { path: archive } = createBackup(fx.appHome, archivePath());
    fs.rmSync(path.join(fx.appHome, "appsec.db"));
    writeAppsecDb(fx.appHome, 5);
    fs.writeFileSync(path.join(fx.appHome, "appsec.db-wal"), "stale");

    const result = restoreBackup(archive, fx.appHome);

    expect(result.restored).toContain("appsec.db");
    expect(result.kept).toEqual([]);
    expect(appsecActors(fx.appHome)).toEqual(["user:owner-0", "user:owner-1"]);
    expect(fs.existsSync(path.join(fx.appHome, "appsec.db-wal"))).toBe(false);
    expect(verifyBackup(result.safetyBackup!).summary).toMatchObject({ recordings: 5 });
  });

  it("keeps the setgid folder's group, which the scan runner reads it through", () => {
    // A group this process may give its files other than its own: root may use any; others one they belong to.
    const own = process.getgid!();
    const other = process.getuid!() === 0 ? (own === 1 ? 2 : 1) : process.getgroups!().find((gid) => gid !== own);
    if (other === undefined) return;
    seed();
    writeSecretKey(fx.appHome, "a");
    const { path: archive } = createBackup(fx.appHome, archivePath());
    // The appsec-key volume: owned by web, its group the scan runner's, setgid so new files get that group.
    const folder = path.dirname(writeSecretKey(fx.appHome, "b", 0o2750));
    fs.chownSync(folder, -1, other);
    fs.chmodSync(folder, 0o2750);

    restoreBackup(archive, fx.appHome);
    const key = fs.statSync(path.join(fx.appHome, APPSEC_SECRET_KEY_FILE));
    // A copy would take the archive's group (Node's copyFile copies owner and group): the runner could not read the key.
    expect(key.gid).toBe(other);
    expect(key.mode & 0o777).toBe(0o640);
  });

  it("is kept, and reported, when the backup being restored has none", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());
    writeAppsecDb(fx.appHome, 3); // appsec turned on after that backup

    const result = restoreBackup(archive, fx.appHome);

    expect(result.restored.sort()).toEqual(["config.toml", "gitlib.db", "planning.db"]);
    expect(result.kept).toEqual(["appsec.db"]);
    expect(appsecActors(fx.appHome)).toHaveLength(3);
    expect(verifyBackup(result.safetyBackup!).files.map((file) => file.name)).toContain("appsec.db");
  });
});

/** Stands in for the secret-hashing key that @gitlib/appsec writes: 64 hex characters in its own folder. */
function writeSecretKey(home: string, fill: string, folderMode = 0o700): string {
  const file = path.join(home, APPSEC_SECRET_KEY_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: folderMode });
  fs.chmodSync(path.dirname(file), folderMode);
  fs.writeFileSync(file, `${fill.repeat(64)}\n`, { mode: 0o600 });
  return file;
}

describe("the secret-hashing key in backups", () => {
  it("is included whenever it exists, in its folder", () => {
    seed();
    writeSecretKey(fx.appHome, "a");
    const result = createBackup(fx.appHome, archivePath());
    expect(result.manifest.files.map((file) => file.name).sort()).toEqual(["appsec-key/secret-hash.key", "config.toml", "gitlib.db", "planning.db"]);
    const members = execFileSync("tar", ["-tzf", result.path], { encoding: "utf8" }).trim().split("\n").sort();
    expect(members).toEqual(["appsec-key/secret-hash.key", "config.toml", "gitlib.db", "manifest.json", "planning.db"]);
    expect(verifyBackup(result.path).files.map((file) => file.name)).toContain(APPSEC_SECRET_KEY_FILE);
  });

  it("is restored private (0600), or readable by the folder's group (0640) when that folder is shared with setgid", () => {
    seed();
    writeSecretKey(fx.appHome, "a");
    const { path: archive } = createBackup(fx.appHome, archivePath());

    // A fresh home: the folder is made private.
    const target = path.join(fx.base, "fresh-home");
    expect(restoreBackup(archive, target).restored).toContain(APPSEC_SECRET_KEY_FILE);
    const restored = path.join(target, APPSEC_SECRET_KEY_FILE);
    expect(fs.readFileSync(restored, "utf8")).toBe(`${"a".repeat(64)}\n`);
    expect(fs.statSync(restored).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(restored)).mode & 0o777).toBe(0o700);

    // A home whose key folder is shared with the scan runner's group (the appsec-key volume): the key replaces the one
    // there, readable by the group, and the one it replaced is in the safety copy.
    writeSecretKey(fx.appHome, "b", 0o2750);
    const result = restoreBackup(archive, fx.appHome);
    const key = path.join(fx.appHome, APPSEC_SECRET_KEY_FILE);
    expect(fs.readFileSync(key, "utf8")).toBe(`${"a".repeat(64)}\n`);
    expect(fs.statSync(key).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(path.dirname(key))).toEqual(["secret-hash.key"]);
    expect(verifyBackup(result.safetyBackup!).files.map((file) => file.name)).toContain(APPSEC_SECRET_KEY_FILE);
  });

  it("keeps the setgid folder's group, which the scan runner reads it through", () => {
    // A group this process may give its files other than its own: root may use any; others one they belong to.
    const own = process.getgid!();
    const other = process.getuid!() === 0 ? (own === 1 ? 2 : 1) : process.getgroups!().find((gid) => gid !== own);
    if (other === undefined) return;
    seed();
    writeSecretKey(fx.appHome, "a");
    const { path: archive } = createBackup(fx.appHome, archivePath());
    // The appsec-key volume: owned by web, its group the scan runner's, setgid so new files get that group.
    const folder = path.dirname(writeSecretKey(fx.appHome, "b", 0o2750));
    fs.chownSync(folder, -1, other);
    fs.chmodSync(folder, 0o2750);

    restoreBackup(archive, fx.appHome);
    const key = fs.statSync(path.join(fx.appHome, APPSEC_SECRET_KEY_FILE));
    // A copy would take the archive's group (Node's copyFile copies owner and group): the runner could not read the key.
    expect(key.gid).toBe(other);
    expect(key.mode & 0o777).toBe(0o640);
  });

  it("is kept, and reported, when the backup being restored has none", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());
    writeSecretKey(fx.appHome, "c");
    expect(restoreBackup(archive, fx.appHome).kept).toEqual([APPSEC_SECRET_KEY_FILE]);
    expect(fs.readFileSync(path.join(fx.appHome, APPSEC_SECRET_KEY_FILE), "utf8")).toBe(`${"c".repeat(64)}\n`);
  });
});

describe("restoreBackup", () => {
  it("carries all user data to a fresh app home", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());

    const target = path.join(fx.base, "prod-home");
    const result = restoreBackup(archive, target);
    expect(result.safetyBackup).toBeNull();
    expect(result.restored.sort()).toEqual(["config.toml", "gitlib.db", "planning.db"]);

    const app = createApplication({ GITLIB_HOME: target });
    const repo = app.loadRepositories().find((candidate) => candidate.relativePath === "tomato-planner")!;
    expect(repo).toMatchObject({ notes: "water on Tuesdays", description: "Garden planning", isFavorite: true });
    expect(app.listLocalIssues().map((issue) => issue.title)).toEqual(["Add frost warnings"]);
    expect(app.listProjects().map((project) => project.name)).toEqual(["Garden"]);
  });

  it("saves what it replaces to a pre-restore archive that can undo the restore", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());

    createApplication({ GITLIB_HOME: fx.appHome }).createProject("Added after the backup");
    const result = restoreBackup(archive, fx.appHome);

    expect(result.safetyBackup).toMatch(/pre-restore-\d{8}T\d{6}Z\.tar\.gz$/);
    expect(createApplication({ GITLIB_HOME: fx.appHome }).listProjects().map((p) => p.name)).toEqual(["Garden"]);

    restoreBackup(result.safetyBackup!, fx.appHome, { now: new Date(Date.now() + 5_000) });
    expect(
      createApplication({ GITLIB_HOME: fx.appHome })
        .listProjects()
        .map((p) => p.name)
        .sort(),
    ).toEqual(["Added after the backup", "Garden"]);
  });

  it("never replays a stale journal from the database it replaced", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());
    fs.writeFileSync(path.join(fx.appHome, "planning.db-journal"), "stale");
    fs.writeFileSync(path.join(fx.appHome, "planning.db-wal"), "stale");

    restoreBackup(archive, fx.appHome);

    expect(fs.existsSync(path.join(fx.appHome, "planning.db-journal"))).toBe(false);
    expect(fs.existsSync(path.join(fx.appHome, "planning.db-wal"))).toBe(false);
    expect(createApplication({ GITLIB_HOME: fx.appHome }).listProjects()).toHaveLength(1);
  });

  it("refuses a backup whose planning schema is newer than this gitlib", () => {
    seed();
    const db = new DatabaseSync(path.join(fx.appHome, "planning.db"));
    db.exec("PRAGMA user_version = 999");
    db.close();
    const { path: archive } = createBackup(fx.appHome, archivePath());

    const target = path.join(fx.base, "old-gitlib-home");
    expect(() => restoreBackup(archive, target)).toThrow(/newer than this gitlib understands/);
    expect(fs.existsSync(target)).toBe(false);
  });
});

describe("verifyBackup", () => {
  it("rejects a member whose contents changed after the manifest was written", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());
    const tampered = tamper(archive, "config.toml", Buffer.from("roots = ['/etc']\n"));
    expect(() => verifyBackup(tampered)).toThrow(/does not match its checksum/);
  });

  it("rejects archives with members outside the expected set, before extracting anything", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());
    const tampered = tamper(archive, "authorized_keys", Buffer.from("ssh-ed25519 AAAA"));
    expect(() => verifyBackup(tampered)).toThrow(/unexpected entries: authorized_keys/);
  });

  it("rejects files that are not gitlib backups", () => {
    const bogus = path.join(fx.base, "bogus.tar.gz");
    fs.writeFileSync(bogus, "not an archive");
    expect(() => verifyBackup(bogus)).toThrow(BackupError);
    expect(() => verifyBackup(path.join(fx.base, "missing.tar.gz"))).toThrow(/not found/);
  });

  it("rejects a database that is not valid SQLite", () => {
    seed();
    const { path: archive } = createBackup(fx.appHome, archivePath());
    const dir = fs.mkdtempSync(path.join(fx.base, "rebuild-"));
    execFileSync("tar", ["-xzf", archive, "-C", dir]);
    const garbage = Buffer.from("this is not a database".repeat(200));
    fs.writeFileSync(path.join(dir, "gitlib.db"), garbage);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf-8"));
    const entry = manifest.files.find((file: { name: string }) => file.name === "gitlib.db");
    entry.bytes = garbage.length;
    entry.sha256 = createHash("sha256").update(garbage).digest("hex");
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    const out = path.join(fx.base, "garbage.tar.gz");
    execFileSync("tar", ["-czf", out, "-C", dir, ...fs.readdirSync(dir)]);

    expect(() => verifyBackup(out)).toThrow();
  });
});

describe("pruneBackups", () => {
  it("keeps the newest N gitlib archives and ignores everything else", () => {
    const dir = path.join(fx.base, "backups");
    fs.mkdirSync(dir);
    const names = [1, 2, 3, 4].map((n) => backupFileName(new Date(n * 86_400_000)));
    for (const name of [...names, "notes.txt", "pre-restore-19700101T000000Z.tar.gz"]) fs.writeFileSync(path.join(dir, name), "x");

    const removed = pruneBackups(dir, 2);

    expect(removed.map((file) => path.basename(file))).toEqual(names.slice(0, 2));
    expect(fs.readdirSync(dir).sort()).toEqual([...names.slice(2), "notes.txt", "pre-restore-19700101T000000Z.tar.gz"].sort());
  });

  it("is a no-op for a missing directory", () => {
    expect(pruneBackups(path.join(fx.base, "nope"), 3)).toEqual([]);
  });
});
