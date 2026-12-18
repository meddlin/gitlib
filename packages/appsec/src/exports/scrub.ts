// The last check on every export (E7 step 5): no string an export holds may contain a secret gitlib has found.
//
// gitlib never stores a secret's value, only its keyed hash (HMAC-SHA256 with the secret-hashing key, made in the scan
// runner). The stored SBOM documents, though, are what Syft wrote: a file named after a secret, or a package
// description holding one, would be in them (slice 4's known limit). So before anything is exported, every string in it
// is checked against the hashes of the secrets gitlib knows: each candidate piece of the string is hashed with the key
// and looked up. A string with a hit is replaced whole, so neither the secret nor the text around it leaves.
//
// Candidates are the pieces of a string that start where a run of letters and digits starts and end where one ends
// (every pair), plus the whole string: secrets Gitleaks reports are bounded that way (a token after `=`, `"`, `/` or a
// space, before a quote, `.` or the end), and a secret with `_`, `-`, `/` or `+` inside is still one piece. That keeps
// the work to a few dozen hashes a string instead of every substring. Pieces shorter than MIN_SECRET_LENGTH are not
// tried: the runner treats shorter ones the same way when it withholds paths.

import { createHash, type Hash } from "node:crypto";
import type { AppsecDatabase } from "../db/database.js";
import { readSecretKey } from "../secrets/key.js";
import { SECRET_FINDINGS } from "../secrets/schema.js";

/** What a string that held a secret becomes in an export. */
export const WITHHELD_TEXT = "(withheld: it contains a secret)";

/** Shorter pieces are not tried. The same length as the runner's for withholding paths. */
export const MIN_SECRET_LENGTH = 6;

/** Longer strings are withheld whole without being searched: no export field of gitlib's is this long. */
export const MAX_SEARCHED_LENGTH = 16_384;

/** Replaces strings that contain a known secret. `withheld` counts the strings it replaced. */
export interface ExportScrubber {
  /** The text, or WITHHELD_TEXT when it contains a secret. */
  text(value: string): string;
  /** A copy of `value` with every string (object keys included) passed through `text`. */
  deep<T>(value: T): T;
  /** How many strings were replaced so far. */
  readonly withheld: number;
  /** False when gitlib knows no secret (nothing to search for). */
  readonly active: boolean;
  /** Keys other than the one in the app home that hashed secrets: those secrets can't be searched for. */
  readonly olderKeys: number;
}

/** HMAC-SHA256 with `key`, as `secretHash` makes it, with the key's pads hashed once and copied for each piece. */
function hasher(key: Buffer): (piece: string) => string {
  const block = Buffer.alloc(64);
  (key.length > 64 ? createHash("sha256").update(key).digest() : key).copy(block);
  const pad = (byte: number) => Buffer.from(block.map((value) => value ^ byte));
  const inner: Hash = createHash("sha256").update(pad(0x36)).update("gitlib-appsec-secret-v1\n");
  const outer: Hash = createHash("sha256").update(pad(0x5c));
  return (piece) => {
    const first = inner.copy().update(piece, "utf8").digest();
    return outer.copy().update(first).digest("hex");
  };
}

const WORD = /[\p{L}\p{N}]/u;

/** The pieces of `value` worth hashing: see the top of this file. */
export function candidatePieces(value: string, min = MIN_SECRET_LENGTH): string[] {
  const chars = [...value];
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < chars.length; index++) {
    const word = WORD.test(chars[index]!);
    if (word && (index === 0 || !WORD.test(chars[index - 1]!))) starts.push(index);
    if (word && (index === chars.length - 1 || !WORD.test(chars[index + 1]!))) ends.push(index + 1);
  }
  const pieces = new Set<string>();
  if (chars.length >= min) pieces.add(value);
  for (const start of starts) {
    for (const end of ends) {
      if (end - start >= min) pieces.add(chars.slice(start, end).join(""));
    }
  }
  return [...pieces];
}

/** A scrubber that replaces nothing: for tests of the formats, and when gitlib knows no secret. */
export const NO_SECRETS: ExportScrubber = {
  text: (value) => value,
  deep: (value) => value,
  withheld: 0,
  active: false,
  olderKeys: 0,
};

/** A scrubber for the secrets whose keyed hashes are `hashes`, made with `key`. */
export function scrubberFor(key: Buffer, hashes: Iterable<string>, olderKeys = 0): ExportScrubber {
  const known = new Set(hashes);
  if (known.size === 0) return { ...NO_SECRETS, olderKeys };
  const hash = hasher(key);
  const seen = new Map<string, boolean>();
  let withheld = 0;
  const holdsSecret = (value: string): boolean => {
    if (value.length < MIN_SECRET_LENGTH) return false;
    if (value.length > MAX_SEARCHED_LENGTH) return true;
    let found = seen.get(value);
    if (found === undefined) {
      found = candidatePieces(value).some((piece) => known.has(hash(piece)));
      seen.set(value, found);
    }
    return found;
  };
  const text = (value: string): string => {
    if (!holdsSecret(value)) return value;
    withheld++;
    return WITHHELD_TEXT;
  };
  const deep = <T>(value: T): T => {
    if (typeof value === "string") return text(value) as T;
    if (Array.isArray(value)) return value.map(deep) as T;
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, item]) => [text(name), deep(item)])) as T;
    }
    return value;
  };
  return {
    text,
    deep,
    get withheld() {
      return withheld;
    },
    active: true,
    olderKeys,
  };
}

/**
 * The scrubber for appsec.db's secrets: every secret hash recorded with the key in the app home. Hashes made with an
 * older key can't be searched for (that key is gone); `olderKeys` counts those keys, and the export goes through the
 * current key's hashes.
 */
export function exportScrubber(db: AppsecDatabase, appHome: string): ExportScrubber {
  const rows = db.read(
    (conn) => conn.prepare(`SELECT DISTINCT secret_hash, key_id FROM ${SECRET_FINDINGS.table}`).all() as { secret_hash: string; key_id: string }[],
  );
  if (rows.length === 0) return NO_SECRETS;
  const key = readSecretKey(appHome);
  const olderKeys = new Set(rows.filter((row) => row.key_id !== key?.id).map((row) => row.key_id)).size;
  if (!key) return { ...NO_SECRETS, olderKeys };
  return scrubberFor(
    key.key,
    rows.filter((row) => row.key_id === key.id).map((row) => row.secret_hash),
    olderKeys,
  );
}
