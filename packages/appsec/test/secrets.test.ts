import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppsecSecretKeyError,
  AppsecTriageError,
  copySecrets,
  FAILED_SECRET_SCAN_RETRY_MS,
  issueOverview,
  mergeIssue,
  readSecretKey,
  recordStatement,
  resolveIssue,
  runScanPass,
  RUNNER_WITHOUT_SECRETS,
  ScanRunnerRejectedError,
  SECRET_FINDINGS,
  SECRET_ROTATIONS,
  SECRET_SCAN_HEADS,
  secretHash,
  secretIssueDetail,
  secretKeyForScan,
  secretKeyPath,
  secretKeyState,
  secretOverview,
  secretScanAttemptsOf,
  setRotation,
  startNewSecretKey,
  syncIssues,
  type SecretsJobRequest,
} from "../src/index.js";
import { DatabaseSync } from "./db-fixture.js";
import { ScanFixture } from "./scanning-fixture.js";

/** Fake GitHub tokens. They look real to Gitleaks' rule; they are no one's. */
const TOKEN = `ghp_${"Ab3dEf6h".repeat(4)}Ij9K`;
const OTHER = `ghp_${"Zz8yXx7w".repeat(4)}Vv6U`;

let fx: ScanFixture;
beforeEach(() => {
  fx = new ScanFixture();
});
afterEach(() => fx.cleanup());

function later(ms: number): void {
  const newest = fx.db.listRuns({ limit: 1 })[0];
  const base = Math.max(fx.db.now().getTime(), Date.parse(newest?.endedAt ?? newest?.startedAt ?? fx.db.now().toISOString()));
  fx.clock.set(new Date(base + ms + 1_000).toISOString());
}

const secretsJobs = () => fx.runner.submitted.filter((request): request is SecretsJobRequest => request.type === "secrets");

describe("the secret-hashing key", () => {
  it("is made at the first secret scan, private to gitlib (0600 in a 0700 folder), and kept after that", () => {
    expect(readSecretKey(fx.appHome)).toBeNull();
    const key = secretKeyForScan(fx.db, fx.appHome);
    expect(key.path).toBe(path.join(fx.appHome, "appsec-key", "secret-hash.key"));
    expect(fs.statSync(key.path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(key.path)).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(key.path, "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    expect(secretKeyForScan(fx.db, fx.appHome)).toEqual(key);
    expect(fs.readdirSync(path.dirname(key.path))).toEqual(["secret-hash.key"]);
  });

  it("is readable by the folder's group (0640) when the folder is shared with setgid, as the appsec-key volume is", () => {
    const dir = path.dirname(secretKeyPath(fx.appHome));
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o2750);
    const key = secretKeyForScan(fx.db, fx.appHome);
    expect(fs.statSync(key.path).mode & 0o777).toBe(0o640);
  });

  it("is never made again once secrets were hashed: scans stop until it is restored or a new one is started on purpose", async () => {
    const repo = fx.repo("acme/api");
    fx.commitSecret(repo, "config.py", TOKEN);
    await fx.watch("acme/api");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const first = readSecretKey(fx.appHome)!;
    expect(secretKeyState(fx.db, fx.appHome)).toMatchObject({ id: first.id, missing: false, changed: false, recorded: [{ id: first.id, findings: 1, scans: 1 }] });

    // Lost (a restore without it, say): the next pass records why it did not scan, once while the reason holds.
    fs.rmSync(first.path);
    expect(() => secretKeyForScan(fx.db, fx.appHome)).toThrow(AppsecSecretKeyError);
    fx.commitSecret(repo, "deploy.sh", OTHER);
    later(1_000);
    const stopped = await runScanPass(fx.scanCtx(), { trigger: "cli" });
    expect(stopped.copies[0]!.secrets).toMatchObject({ status: "skipped", reason: expect.stringContaining(`hashed with key ${first.id}`) });
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    expect(secretScanAttemptsOf(fx.db, stopped.copies[0]!.copy).filter((attempt) => attempt.outcome === "skipped")).toHaveLength(1);
    expect(secretsJobs()).toHaveLength(1);
    expect(readSecretKey(fx.appHome)).toBeNull();
    expect(secretKeyState(fx.db, fx.appHome)).toMatchObject({ id: null, missing: true });

    // Started again on purpose: scans resume, and the key change shows.
    const fresh = startNewSecretKey(fx.appHome);
    expect(() => startNewSecretKey(fx.appHome)).toThrow("There is already a secret-hashing key");
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    expect(secretsJobs().at(-1)!.keyId).toBe(fresh.id);
    expect(secretKeyState(fx.db, fx.appHome)).toMatchObject({ id: fresh.id, missing: false, changed: true });
  });
});

describe("secret scans", () => {
  it("scan the whole history first, then only the commits after: one issue per secret, however many places and repositories", async () => {
    const api = fx.repo("acme/api");
    const inConfig = fx.commitSecret(api, "config.py", TOKEN, { before: ["# the billing client", 'API = "https://example.com"'] });
    const inDeploy = fx.commitSecret(api, "deploy/env.sh", TOKEN);
    const web = fx.repo("acme/web");
    const inWeb = fx.commitSecret(web, "src/keys.ts", TOKEN);
    const [apiCopy, webCopy] = await fx.watch("acme/api", "acme/web");

    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.copies.map((copy) => copy.secrets)).toEqual([
      { status: "scanned", commits: 3, findings: 2, newFindings: 2, newIssues: 1, full: true },
      { status: "scanned", commits: 2, findings: 1, newFindings: 1, newIssues: 0, full: true },
    ]);
    expect(secretsJobs().map((job) => [job.repo.path, job.include.length, job.exclude.length])).toEqual([
      ["acme/api", 1, 0],
      ["acme/web", 1, 0],
    ]);

    const overview = secretOverview(fx.ctx());
    expect(overview.open).toHaveLength(1);
    const [secret] = overview.open;
    expect(secret).toMatchObject({ kind: "secret", rule: "github-pat", status: "not_rotated", rotation: null, state: "open", occurrences: 3 });
    expect(secret!.repos.map((repo) => repo.path).sort()).toEqual(["acme/api", "acme/web"]);
    expect(secret!.places.map((place) => [place.path, place.file, place.line, place.commit])).toEqual([
      ["acme/api", "config.py", 3, inConfig],
      ["acme/api", "deploy/env.sh", 1, inDeploy],
      ["acme/web", "src/keys.ts", 1, inWeb],
    ]);
    expect(fx.rows("issues").filter((row) => row.kind === "secret")).toEqual([
      { issue: secret!.issue, kind: "secret", lineage_root: null, parts: JSON.stringify({ rule: "github-pat", hash: secretHash(readSecretKey(fx.appHome)!.key, TOKEN) }) },
    ]);
    // Links are written in the rules' order (by key, so in no order a test can know).
    const links = fx.rows("issue_links").filter((row) => row.kind === "secret");
    expect(links.map((row) => [row.commit_sha, row.lineage_root, row.sbom_sha256, row.method, row.issue]).sort()).toEqual(
      [
        [inConfig, null, null, "rules", secret!.issue],
        [inDeploy, null, null, "rules", secret!.issue],
        [inWeb, null, null, "rules", secret!.issue],
      ].sort(),
    );
    // Each repository's tab shows it, with its own places first.
    expect(copySecrets(fx.ctx(), webCopy!).issues[0]!.places[0]).toMatchObject({ path: "acme/web", file: "src/keys.ts" });
    expect(copySecrets(fx.ctx(), apiCopy!).coverage).toMatchObject({ scannedHeads: 1, lastOk: { outcome: "ok", commits: 3, findings: 2, full: true } });
    // The Security page's counts by kind (the fixture's SBOMs have dependency issues too).
    expect(issueOverview(fx.ctx()).kinds.find((kind) => kind.kind === "secret")).toEqual({ kind: "secret", open: expect.objectContaining({ unknown: 1 }), total: 1, suppressed: 0 });

    // Nothing new: no secrets job. A new commit: only the commits since, bounded by what was scanned.
    later(1_000);
    await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(secretsJobs()).toHaveLength(2);
    const tipBefore = fx.git(api, "rev-parse", "HEAD");
    const again = fx.commitSecret(api, "again.env", TOKEN);
    const other = fx.commitSecret(api, "other.env", OTHER);
    later(1_000);
    const next = await runScanPass(fx.scanCtx(), { trigger: "schedule", copies: [apiCopy!] });
    expect(secretsJobs().at(-1)).toMatchObject({ include: [other], exclude: [tipBefore] });
    expect(next.copies[0]!.secrets).toEqual({ status: "scanned", commits: 2, findings: 2, newFindings: 2, newIssues: 1, full: false });
    const after = secretOverview(fx.ctx());
    expect(after.open.map((open) => [open.occurrences, open.places.at(-1)?.commit])).toEqual([
      [4, again],
      [1, other],
    ]);
    expect(fx.rows(SECRET_SCAN_HEADS.table).map((row) => [row.commit_sha, row.copy])).toEqual([
      [tipBefore, apiCopy],
      [inWeb, webCopy],
      [other, apiCopy],
    ]);
  });

  it("covers every tag's history too, and a commit is scanned once across two clones of one history", async () => {
    const origin = fx.repo("acme/api");
    const tagged = fx.commitSecret(origin, "old.env", TOKEN);
    fx.git(origin, "tag", "v1.0");
    fx.git(origin, "reset", "--quiet", "--hard", "HEAD~1");
    fx.commit(origin, "main moved on without old.env");
    fx.clone(origin, "mirror/api");
    await fx.watch("acme/api", "mirror/api");
    const pass = await runScanPass(fx.scanCtx(), { trigger: "web" });
    // The clone has nothing left to scan at all: its commits have SBOMs and their history was scanned through the first.
    expect(pass.copies.map((copy) => [copy.status, copy.secrets?.status ?? null])).toEqual([
      ["scanned", "scanned"],
      ["up-to-date", null],
    ]);
    expect(secretsJobs()).toHaveLength(1);
    expect(secretsJobs()[0]!.include).toHaveLength(2);
    expect(secretOverview(fx.ctx()).open[0]!.places.map((place) => place.commit)).toEqual([tagged]);
  });

  it("records a failed scan, waits a day on the schedule, and Scan now tries again at once", async () => {
    const repo = fx.repo("acme/api");
    fx.commitSecret(repo, "config.py", TOKEN);
    const [copy] = await fx.watch("acme/api");
    fx.secretsFailure = "gitleaks failed (exit code 2)";
    const failed = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(failed.copies[0]!.secrets).toEqual({ status: "failed", error: expect.stringContaining("gitleaks failed (exit code 2)"), failure: "job" });
    expect(failed.outcome).toBe("partial");
    expect(secretScanAttemptsOf(fx.db, copy!)[0]).toMatchObject({ outcome: "failed", failure: "job", reason: expect.stringContaining("exit code 2") });

    fx.secretsFailure = null;
    later(1_000);
    const waiting = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(waiting.copies[0]).toMatchObject({ status: "up-to-date" });
    later(FAILED_SECRET_SCAN_RETRY_MS);
    expect((await runScanPass(fx.scanCtx(), { trigger: "schedule" })).copies[0]!.secrets).toMatchObject({ status: "scanned" });
  });

  it("skips secret scans, without stopping the pass, when the runner was built before them", async () => {
    fx.repo("acme/api");
    const [copy] = await fx.watch("acme/api");
    const submit = fx.runner.submit.bind(fx.runner);
    fx.runner.submit = async (request) => {
      if (request.type === "secrets") throw new ScanRunnerRejectedError(`The scan runner refused job ${request.jobId} (400): type must be one of sbom, match.`, true);
      return submit(request);
    };
    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.copies[0]).toMatchObject({ status: "scanned", scanned: [expect.anything()], secrets: { status: "skipped", reason: RUNNER_WITHOUT_SECRETS } });
    expect(pass.outcome).toBe("ok");
    expect(secretScanAttemptsOf(fx.db, copy!)[0]).toMatchObject({ outcome: "skipped", reason: RUNNER_WITHOUT_SECRETS });
  });

  it("stops the pass when the runner can't be reached, as for SBOMs", async () => {
    fx.repo("acme/api");
    fx.repo("acme/web");
    await fx.watch("acme/api", "acme/web");
    const submit = fx.runner.submit.bind(fx.runner);
    fx.runner.submit = async (request) => {
      if (request.type === "secrets") throw new Error("ECONNREFUSED");
      return submit(request);
    };
    const pass = await runScanPass(fx.scanCtx(), { trigger: "schedule" });
    expect(pass.stopped).toContain("could not scan acme/api for secrets");
    expect(pass.copies.map((copy) => copy.status)).toEqual(["scanned", "not-attempted"]);
  });
});

describe("rotation status", () => {
  async function oneSecret(): Promise<string> {
    const repo = fx.repo("acme/api");
    fx.commitSecret(repo, "config.py", TOKEN);
    await fx.watch("acme/api");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    return secretOverview(fx.ctx()).open[0]!.issue;
  }

  it("is set by you, closes the issue when rotated or not a secret, and is part of the issue's history", async () => {
    const issue = await oneSecret();
    later(1_000);
    expect(setRotation(fx.db, issue, { status: "in_progress", reason: "new token issued" }, { actor: "user:cli" })).toMatchObject({ issue, status: "in_progress", backdated: false });
    expect(secretOverview(fx.ctx()).open[0]).toMatchObject({ status: "in_progress", state: "open" });

    later(1_000);
    const rotated = setRotation(fx.db, issue, { status: "rotated", reason: "revoked on GitHub", at: "2026-11-30" }, { actor: "user:web" });
    expect(rotated).toMatchObject({ status: "rotated", validFrom: "2026-11-30T00:00:00.000Z", backdated: true });
    const overview = secretOverview(fx.ctx());
    expect(overview).toMatchObject({ open: [], closed: 1 });
    expect(issueOverview(fx.ctx()).kinds.find((kind) => kind.kind === "secret")).toEqual(expect.objectContaining({ kind: "secret", total: 0, suppressed: 1 }));

    const detail = secretIssueDetail(fx.ctx(), resolveIssue(fx.db, issue.slice(0, 8)).issue)!;
    expect(detail).toMatchObject({ status: "rotated", state: "closed", rotation: { actor: "user:web", reason: "revoked on GitHub", backdated: true } });
    expect(detail.history.map((event) => (event.type === "rotation" ? `${event.actor} ${event.rotation.status}` : event.type))).toEqual([
      "first-seen",
      "user:cli in_progress",
      "user:web rotated",
    ]);
    expect(fx.rows(SECRET_ROTATIONS.table).map((row) => row.status)).toEqual(["in_progress", "rotated"]);
  });

  it("checks what it is told: a reason for not_a_secret, nothing in the future, secrets only", async () => {
    const issue = await oneSecret();
    expect(() => setRotation(fx.db, issue, { status: "not_a_secret" }, { actor: "user:cli" })).toThrow("Say why it is not a secret");
    expect(() => setRotation(fx.db, issue, { status: "rotated", at: "2099-01-01" }, { actor: "user:cli" })).toThrow("can't be dated in the future");
    expect(() => setRotation(fx.db, issue, { status: "gone" as never }, { actor: "user:cli" })).toThrow("is not a rotation status");
    expect(() => recordStatement(fx.db, issue, { status: "not_affected", reason: "test" }, { actor: "user:cli" })).toThrow(AppsecTriageError);
    expect(() => recordStatement(fx.db, issue, { status: "not_affected", reason: "test" }, { actor: "user:cli" })).toThrow("set its rotation status instead");
  });

  it("follows merges: a secret merged into another is triaged as it", async () => {
    const repo = fx.repo("acme/api");
    fx.commitSecret(repo, "a.env", TOKEN);
    fx.commitSecret(repo, "b.env", OTHER);
    await fx.watch("acme/api");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const [a, b] = secretOverview(fx.ctx()).open.map((secret) => secret.issue);
    later(1_000);
    mergeIssue(fx.db, b!, a!, { actor: "user:cli", reason: "one credential, two rules" });
    later(1_000);
    expect(setRotation(fx.db, b!, { status: "rotated" }, { actor: "user:cli" }).issue).toBe(a);
    expect(secretOverview(fx.ctx())).toMatchObject({ open: [], closed: 1 });
    expect(secretIssueDetail(fx.ctx(), b!)).toMatchObject({ issue: a, occurrences: 2, mergedFrom: [b] });
  });
});

describe("storage", () => {
  it("keeps no secret value in appsec.db, and the new fact tables are append-only", async () => {
    const repo = fx.repo("acme/api");
    fx.commitSecret(repo, "config.py", TOKEN, { before: ["# the billing client"] });
    await fx.watch("acme/api");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    const text = fx.allText();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("billing client");
    const raw = new DatabaseSync(fx.app.config.appsecDbPath);
    try {
      for (const table of [SECRET_FINDINGS.table, SECRET_SCAN_HEADS.table]) {
        expect(() => raw.exec(`UPDATE ${table} SET copy = 'local:other'`)).toThrow(/append-only/);
        expect(() => raw.exec(`DELETE FROM ${table}`)).toThrow(/append-only/);
      }
    } finally {
      raw.close();
    }
  });

  it("syncIssues sorts recorded secret findings that have no link", async () => {
    const repo = fx.repo("acme/api");
    fx.commitSecret(repo, "config.py", TOKEN);
    await fx.watch("acme/api");
    await runScanPass(fx.scanCtx(), { trigger: "cli" });
    // An unlinked finding, as one sorted by older rules would be once the rules change.
    const [finding] = fx.rows(SECRET_FINDINGS.table);
    later(1_000);
    fx.db.record({ kind: "job", actor: "job:test", source: "test" }, (facts) =>
      facts.insert(SECRET_FINDINGS.table, { ...(finding as Record<string, string | number | null>), occurrence: "e".repeat(64), start_line: 9 }),
    );
    expect(secretOverview(fx.ctx()).unsorted).toBe(1);
    expect(syncIssues(fx.db, { trigger: "cli" })).toMatchObject({ linked: 1, issues: 0 });
    expect(secretOverview(fx.ctx())).toMatchObject({ unsorted: 0, open: [{ occurrences: 2 }] });
  });
});
