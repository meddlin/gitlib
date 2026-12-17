// Fingerprints of code and infrastructure findings, made from the clean copy of the commit (docs/appsec-identities.md,
// "Findings: issues and occurrences"). Scanners without a login give none of their own that survives a file rename,
// so the runner hashes what the finding points at:
//
//   lines hash   = SHA-256("gitlib-lines-v1\n" + the finding's lines, start to end, with every whitespace character
//                  removed)
//   fingerprint  = SHA-256("gitlib-fingerprint-v1\n" + lines hash + "\n" + n)
//
// where n counts the earlier findings of the same rule with the same lines hash in the same file (0 for the first), in
// line and column order, so two identical matches in one file are two findings. No line numbers and no file name go
// in: a finding that moves within its file, or whose file is renamed, keeps its fingerprint; reformatting (indentation,
// line breaks, spaces) does not change it. Only the hash leaves the runner, never the lines.
//
// Never change what this hashes: stored issue keys would stop matching. A new form gets a new prefix.

import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { join, sep } from "node:path";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Lines `start` to `end` (1-based, inclusive) of `text`. */
export function linesOf(text: string, start: number, end: number): string {
  const lines = text.split("\n");
  const from = Math.max(1, start);
  const to = Math.min(lines.length, Math.max(from, end));
  return lines.slice(from - 1, to).join("\n");
}

/** SHA-256 over `text` with every whitespace character removed. */
export function linesHash(text: string): string {
  return sha256(`gitlib-lines-v1\n${text.replace(/\s+/gu, "")}`);
}

export function fingerprintOf(hash: string, ordinal: number): string {
  return sha256(`gitlib-fingerprint-v1\n${hash}\n${ordinal}`);
}

/** What a finding's fingerprint is worked out from. */
export interface FingerprintInput {
  file: string;
  rule: string;
  startLine: number;
  startColumn: number;
  /** From `linesHash`. */
  hash: string;
}

/**
 * The fingerprint of each finding, in the order given: each counts the findings before it (in line and column order)
 * with the same file, rule and lines hash.
 */
export function assignFingerprints(inputs: readonly FingerprintInput[]): string[] {
  const order = inputs.map((input, index) => ({ input, index }));
  order.sort((a, b) => a.input.startLine - b.input.startLine || a.input.startColumn - b.input.startColumn || a.index - b.index);
  const seen = new Map<string, number>();
  const out: string[] = new Array<string>(inputs.length);
  for (const { input, index } of order) {
    const key = `${input.file}\u0000${input.rule}\u0000${input.hash}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    out[index] = fingerprintOf(input.hash, n);
  }
  return out;
}

/**
 * Reads files of the clean copy by their repository path, never outside it (a path through "..", or a symbolic link
 * that leaves the copy, reads as missing). Each file is read once. Files over `maxBytes` read as missing.
 */
export class CopyReader {
  private readonly root: Promise<string | null>;
  private readonly cache = new Map<string, Promise<string | null>>();

  constructor(
    dir: string,
    private readonly maxBytes: number,
  ) {
    this.root = realpath(dir).catch(() => null);
  }

  read(path: string): Promise<string | null> {
    let entry = this.cache.get(path);
    if (!entry) {
      entry = this.load(path);
      this.cache.set(path, entry);
    }
    return entry;
  }

  /** A file the runner wrote itself (a scanner's report), by absolute path, with the same size limit. */
  async readAbsolute(path: string): Promise<string | null> {
    try {
      const handle = await open(path, "r");
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > this.maxBytes) return null;
        return await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }

  private async load(path: string): Promise<string | null> {
    const top = await this.root;
    if (top === null || path === "" || path.split("/").includes("..")) return null;
    const real = await realpath(join(top, path)).catch(() => null);
    if (real === null || !real.startsWith(top + sep)) return null;
    try {
      const handle = await open(real, "r");
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > this.maxBytes) return null;
        return await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
}
