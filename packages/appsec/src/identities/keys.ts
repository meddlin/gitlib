import { randomUUID } from "node:crypto";

/**
 * Copy keys (docs/appsec-identities.md, "Repositories: lineage, copy, commit"). A copy is one place a history lives:
 *
 * - a clone on this machine has no identity of its own, so gitlib gives it one: `local:<uuid>`. It keeps that key
 *   when the clone moves (gitlib follows it as planning follows its repos);
 * - a repository on a forge keeps the forge's own numeric ID: `<provider>:<host>:<id>`, e.g. `github:github.com:1296269`.
 *   Its slug (`owner/repo`) changes on a rename or transfer, so it is kept as data and never used as a key.
 */
export const FORGE_PROVIDERS = ["github", "gitlab"] as const;
export type ForgeProvider = (typeof FORGE_PROVIDERS)[number];

export type LocalCopyKey = `local:${string}`;
export type ForgeCopyKey = `${ForgeProvider}:${string}:${number}`;
export type CopyKey = LocalCopyKey | ForgeCopyKey;

const LOCAL_KEY = /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FORGE_KEY = /^(github|gitlab):([a-z0-9.-]+(?::\d+)?):([1-9]\d*)$/;

/** A new key for a clone gitlib has not seen before. */
export const newLocalCopyKey = (): LocalCopyKey => `local:${randomUUID()}`;

export const isLocalCopyKey = (value: string): value is LocalCopyKey => LOCAL_KEY.test(value);

/** The key of a forge repository: provider, lowercased host and the forge's numeric repository ID. */
export function forgeCopyKey(provider: ForgeProvider, host: string, repoId: number): ForgeCopyKey {
  if (!Number.isSafeInteger(repoId) || repoId < 1) throw new RangeError(`${repoId} is not a forge repository ID.`);
  return `${provider}:${host.toLowerCase()}:${repoId}`;
}

export function parseForgeCopyKey(value: string): { provider: ForgeProvider; host: string; repoId: number } | null {
  const match = FORGE_KEY.exec(value);
  return match ? { provider: match[1] as ForgeProvider, host: match[2]!, repoId: Number(match[3]) } : null;
}

/** A full commit id, as appsec stores it: lowercase SHA-1 (40) or SHA-256 (64) hex, never shortened. */
export const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
