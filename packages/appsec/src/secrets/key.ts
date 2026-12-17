// The secret-hashing key (E8 step 1): a file in the app home, `appsec-key/secret-hash.key`, outside appsec.db. The scan
// runner reads it read-only and hashes each secret with it (HMAC-SHA256) before anything leaves the runner, so gitlib
// names secrets by their keyed hash and never holds their values. Backups include it (`@gitlib/core`'s backup.ts).
//
// - **Mode:** 0600, readable by gitlib alone. In Docker its folder is the appsec-key volume, made by the images with
//   the setgid bit and the scan runner's group (10001), so the file is 0640 there and the runner's group is the one
//   other reader (`privateFileMode`): the runner runs as its own user, and nothing else can read a 0600 file of web's.
// - **Missing:** gitlib makes one the first time it scans for secrets. Once secrets have been hashed it never makes a
//   new one on its own: a new key gives every secret a new hash, so the secrets found from then on could not be matched
//   to their issues. Secret scans stop instead and say so, until the key is restored from a backup or you start a new
//   one on purpose (`gitlib appsec secret-key --new`).
// - **Changed:** every hash is recorded with its key's id. When the key in the app home is not the one the recorded
//   secrets were hashed with, the pages and `gitlib appsec secret-key` say so: secrets found with the new key are new
//   issues, even when they are the same secrets as before. Restoring the old key makes them match again.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { APPSEC_SECRET_KEY_FILE, GitLibError, privateFileMode } from "@gitlib/core";
import type { AppsecDatabase } from "../db/database.js";
import { formatSecretKey, parseSecretKey, SECRET_KEY_BYTES, secretKeyId } from "../scan-runner/secret-hash.js";

/** The key is missing, unreadable or malformed, or may not be made now. The message says what to do. */
export class AppsecSecretKeyError extends GitLibError {}

export interface SecretKey {
  key: Buffer;
  /** Its id (`secretKeyId`), recorded with every hash made with it. */
  id: string;
  path: string;
}

/** Where the key is: `<app home>/appsec-key/secret-hash.key`. */
export const secretKeyPath = (appHome: string): string => path.join(appHome, APPSEC_SECRET_KEY_FILE);

/** The key in the app home, or null when there is none. Throws AppsecSecretKeyError when it cannot be read. */
export function readSecretKey(appHome: string): SecretKey | null {
  const file = secretKeyPath(appHome);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AppsecSecretKeyError(`Could not read the secret-hashing key at ${file}: ${(error as Error).message}`, { cause: error });
  }
  const key = parseSecretKey(text);
  if (!key) throw new AppsecSecretKeyError(`The secret-hashing key at ${file} is not 64 hex characters. Restore it from a backup.`);
  return { key, id: secretKeyId(key), path: file };
}

/**
 * Writes a new random key, unless there already is one (then that one is returned): two processes making one at once
 * end up with the same key. The folder is made private (0700) when it is not there.
 */
function writeNewKey(appHome: string): SecretKey {
  const file = secretKeyPath(appHome);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = randomBytes(SECRET_KEY_BYTES);
  const mode = privateFileMode(dir);
  const temp = path.join(dir, `.secret-hash.key.${process.pid}.${randomBytes(4).toString("hex")}`);
  const handle = fs.openSync(temp, "wx", mode);
  try {
    fs.writeFileSync(handle, formatSecretKey(key));
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  try {
    // The umask may have taken bits off; the mode is the folder's rule, not the process's.
    fs.chmodSync(temp, mode);
    // A hard link never replaces: if another process made a key meanwhile, its key stays and is used.
    fs.linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const written = readSecretKey(appHome);
  if (!written) throw new AppsecSecretKeyError(`Could not write the secret-hashing key at ${file}.`);
  return written;
}

/** The ids of the keys recorded secrets were hashed with, newest use first, with how many findings each has. */
export function recordedKeyIds(db: AppsecDatabase): { id: string; findings: number; scans: number; lastUsedAt: string }[] {
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT used.key_id AS id, SUM(used.findings) AS findings, SUM(used.scans) AS scans, MAX(used.at) AS last_used_at
           FROM (
             SELECT head.key_id, 0 AS findings, 1 AS scans, recording.recorded_at AS at
             FROM secret_scan_heads head JOIN recordings recording ON recording.id = head.recording_id
             UNION ALL
             SELECT finding.key_id, 1, 0, recording.recorded_at
             FROM secret_findings finding JOIN recordings recording ON recording.id = finding.recording_id
           ) used
           GROUP BY used.key_id ORDER BY last_used_at DESC`,
        )
        .all() as { id: string; findings: number; scans: number; last_used_at: string }[]
    ).map((row) => ({ id: row.id, findings: Number(row.findings), scans: Number(row.scans), lastUsedAt: row.last_used_at })),
  );
}

/**
 * The key a secret scan hashes with. Made when there is none and nothing has been hashed yet. Throws
 * AppsecSecretKeyError when it is missing after secrets were hashed (see the top of this file), or cannot be read.
 */
export function secretKeyForScan(db: AppsecDatabase, appHome: string): SecretKey {
  const key = readSecretKey(appHome);
  if (key) return key;
  const recorded = recordedKeyIds(db);
  if (recorded.length > 0) {
    throw new AppsecSecretKeyError(
      `The secret-hashing key is missing from ${secretKeyPath(appHome)}, so secret scans are stopped. The secrets found so far were hashed with key ${recorded[0]!.id}: restore it from a backup to keep matching them, or start a new key with \`gitlib appsec secret-key --new\` (secrets found from then on become new issues).`,
    );
  }
  return writeNewKey(appHome);
}

/** Starts a new key on purpose, when there is none: `gitlib appsec secret-key --new`. Refuses to replace a key. */
export function startNewSecretKey(appHome: string): SecretKey {
  const existing = readSecretKey(appHome);
  if (existing) {
    throw new AppsecSecretKeyError(
      `There is already a secret-hashing key at ${existing.path} (id ${existing.id}). gitlib never replaces it: a new key makes every secret a new issue. To start over anyway, move that file away first.`,
    );
  }
  return writeNewKey(appHome);
}

export interface SecretKeyState {
  path: string;
  /** The key in the app home now, or null. */
  id: string | null;
  /** Why it cannot be read, when it is there but unreadable. */
  error: string | null;
  /** The keys recorded secrets were hashed with, newest use first. */
  recorded: { id: string; findings: number; scans: number; lastUsedAt: string }[];
  /** Secrets were hashed and there is no key now: secret scans are stopped. */
  missing: boolean;
  /**
   * Some secrets were hashed with another key than the one there now: the same secrets found with this key are new
   * issues. Restoring that key makes them match again.
   */
  changed: boolean;
}

/** What the pages and `gitlib appsec secret-key` say about the key. Never makes one. */
export function secretKeyState(db: AppsecDatabase, appHome: string): SecretKeyState {
  let key: SecretKey | null = null;
  let error: string | null = null;
  try {
    key = readSecretKey(appHome);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const recorded = recordedKeyIds(db);
  return {
    path: secretKeyPath(appHome),
    id: key?.id ?? null,
    error,
    recorded,
    missing: key === null && error === null && recorded.length > 0,
    changed: key !== null && recorded.some((entry) => entry.id !== key.id),
  };
}
