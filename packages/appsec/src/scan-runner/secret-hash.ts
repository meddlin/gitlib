// The secret-hashing key and the hash made with it (docs/appsec-identities.md, "Findings: issues and occurrences").
// Shared, like contract.ts, by the scan runner, which hashes each secret Gitleaks finds before anything leaves it
// (through `@gitlib/appsec/scan-runner-secret-hash`), and by @gitlib/appsec, which keeps the key file and names
// secrets by their hash. It imports only node:crypto, so the runner's bundle takes in this file and nothing else.
//
// The key is 32 random bytes, kept in the app home as 64 lowercase hex characters and a newline. Never change what
// these functions compute: stored hashes and key ids would stop matching.

import { createHmac } from "node:crypto";

/** How many random bytes a key has. */
export const SECRET_KEY_BYTES = 32;

/** The key file's text as a key, or null when it is not 64 hex characters (and an optional newline). */
export function parseSecretKey(text: string): Buffer | null {
  const hex = text.replace(/\r?\n$/, "");
  return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
}

/** The text a key file holds. */
export const formatSecretKey = (key: Buffer): string => `${key.toString("hex")}\n`;

/**
 * A key's id: 16 hex characters that say which key made a hash, and nothing about the key. Recorded with every hash,
 * so a changed key shows.
 */
export function secretKeyId(key: Buffer): string {
  return createHmac("sha256", key).update("gitlib-appsec-secret-key-id-v1").digest("hex").slice(0, 16);
}

/**
 * The keyed hash of a secret's value: HMAC-SHA256 with the secret-hashing key, as 64 hex characters. Never a plain
 * hash: with plain hashes, anyone holding the database could guess a weak secret and confirm the guess.
 */
export function secretHash(key: Buffer, secret: string): string {
  return createHmac("sha256", key).update("gitlib-appsec-secret-v1\n").update(secret, "utf8").digest("hex");
}
