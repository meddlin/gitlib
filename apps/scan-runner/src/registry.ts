// A small client for container registries (the OCI distribution API), for base images (E10 step 2): it resolves a tag
// or digest to the manifest of one platform and adds up the image's size, before anything is pulled. No Docker daemon
// and no credentials: anonymous pulls only, with the bearer token a registry hands out for public images. Syft then
// pulls the image by that digest with its own registry client.
//
// Every manifest read is checked against the digest it was asked for, so a registry cannot hand back something else
// for a pinned digest.

import { createHash } from "node:crypto";

export class RegistryError extends Error {}

/** The registry needs a login for this image (it is private, or does not exist and the registry won't say). */
export class RegistryAuthError extends RegistryError {}

const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
const ACCEPT = [...INDEX_TYPES, ...MANIFEST_TYPES].join(", ");
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export interface RegistryOptions {
  fetch?: typeof fetch;
  /** The base URL of a registry host; tests point it at a local server. Default: https, and Docker Hub's API host. */
  baseUrl?: (host: string) => string;
  timeoutMs?: number;
  /** Whether a token server a registry names may be asked. Default: https on a public host (tests allow their own). */
  realmAllowed?: (realm: URL) => boolean;
}

export interface ResolvedImage {
  /** The platform's manifest digest. */
  digest: string;
  /** The index it was picked from, when the reference named one. */
  indexDigest: string | null;
  /** Config and layers, as the manifest gives their sizes (compressed). */
  sizeBytes: number;
}

const defaultBase = (host: string): string => `https://${host === "docker.io" ? "registry-1.docker.io" : host}`;

/**
 * Whether the runner may contact `host` for an image. The name comes from a Dockerfile in a watched repository, so it
 * must not be a way to reach the runner's own network: only a public domain name (with a dot), never an IP address,
 * `localhost`, or a single name such as `web` that Compose resolves to another container.
 */
export function isPublicRegistryHost(host: string): boolean {
  const name = host.replace(/:\d+$/, "").toLowerCase();
  if (!name.includes(".") || name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) return false;
  if (/^\d+(\.\d+){3}$/.test(name) || name.startsWith("[")) return false;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(name);
}

const sha256 = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

interface Platform {
  os: string;
  architecture: string;
  variant: string | null;
}

export function parsePlatform(platform: string): Platform {
  const [os = "", architecture = "", variant] = platform.split("/");
  return { os, architecture, variant: variant ?? null };
}

/** The variant a platform has when none is named: arm64's is v8, and arm's v7. */
const defaultVariant = (architecture: string): string | null => (architecture === "arm64" ? "v8" : architecture === "arm" ? "v7" : null);

function platformMatches(want: Platform, entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const got = entry as { os?: unknown; architecture?: unknown; variant?: unknown };
  if (got.os !== want.os || got.architecture !== want.architecture) return false;
  const wanted = want.variant ?? defaultVariant(want.architecture);
  const variant = typeof got.variant === "string" ? got.variant : defaultVariant(want.architecture);
  return wanted === variant;
}

/** Parses `WWW-Authenticate: Bearer realm="…",service="…",scope="…"`. */
export function bearerChallenge(
  header: string | null,
  realmAllowed: (realm: URL) => boolean = (realm) => realm.protocol === "https:" && isPublicRegistryHost(realm.host),
): { realm: string; service: string | null; scope: string | null } | null {
  if (!header || !/^Bearer\s/i.test(header)) return null;
  const params = new Map<string, string>();
  for (const match of header.slice(7).matchAll(/([a-zA-Z]+)="([^"]*)"/g)) params.set(match[1]!.toLowerCase(), match[2]!);
  const realm = params.get("realm");
  if (!realm) return null;
  try {
    if (!realmAllowed(new URL(realm))) return null;
  } catch {
    return null;
  }
  return { realm, service: params.get("service") ?? null, scope: params.get("scope") ?? null };
}

export class RegistryClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: (host: string) => string;
  private readonly timeoutMs: number;
  private readonly realmAllowed: ((realm: URL) => boolean) | undefined;
  private readonly tokens = new Map<string, string>();

  constructor(options: RegistryOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = options.baseUrl ?? defaultBase;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.realmAllowed = options.realmAllowed;
  }

  /** The manifest digest of `image` at `reference` for `platform`, and the image's size. */
  async resolve(image: string, reference: string, platform: string, signal?: AbortSignal): Promise<ResolvedImage> {
    const slash = image.indexOf("/");
    const host = image.slice(0, slash);
    const repository = image.slice(slash + 1);
    if (!isPublicRegistryHost(host)) throw new RegistryError(`${host} is not a public registry: base images are pulled only from public registries`);
    const top = await this.manifest(host, repository, reference, signal);
    if (INDEX_TYPES.includes(top.mediaType)) {
      const want = parsePlatform(platform);
      const entries = Array.isArray(top.body.manifests) ? (top.body.manifests as Record<string, unknown>[]) : [];
      const picked = entries.find((entry) => typeof entry.digest === "string" && MANIFEST_TYPES.includes(String(entry.mediaType)) && platformMatches(want, entry.platform));
      if (!picked) throw new RegistryError(`${image}:${reference} has no image for ${platform}`);
      const manifest = await this.manifest(host, repository, picked.digest as string, signal);
      if (!MANIFEST_TYPES.includes(manifest.mediaType)) throw new RegistryError(`${image}@${picked.digest as string} is not an image manifest`);
      return { digest: manifest.digest, indexDigest: top.digest, sizeBytes: sizeOf(manifest.body) };
    }
    if (MANIFEST_TYPES.includes(top.mediaType)) return { digest: top.digest, indexDigest: null, sizeBytes: sizeOf(top.body) };
    throw new RegistryError(`${image}:${reference} has a manifest of a kind gitlib does not read (${top.mediaType || "none given"})`);
  }

  private async manifest(host: string, repository: string, reference: string, signal?: AbortSignal): Promise<{ mediaType: string; digest: string; body: Record<string, unknown> }> {
    const url = `${this.baseUrl(host)}/v2/${repository}/manifests/${reference}`;
    let response = await this.get(url, this.tokens.get(`${host}/${repository}`), signal);
    if (response.status === 401) {
      const challenge = bearerChallenge(response.headers.get("www-authenticate"), this.realmAllowed);
      await response.body?.cancel();
      if (!challenge) throw new RegistryAuthError(`${host}/${repository} needs a login`);
      const token = await this.token(challenge, repository, signal);
      this.tokens.set(`${host}/${repository}`, token);
      response = await this.get(url, token, signal);
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new RegistryAuthError(`${host}/${repository} needs a login (or does not exist)`);
    }
    if (response.status === 404) {
      await response.body?.cancel();
      throw new RegistryError(`${host}/${repository}:${reference} was not found`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new RegistryError(`${host} answered ${response.status} for ${repository}:${reference}`);
    }
    const bytes = await readCapped(response, MAX_MANIFEST_BYTES);
    const digest = sha256(bytes);
    if (reference.startsWith("sha256:") && digest !== reference) {
      throw new RegistryError(`${host}/${repository}@${reference} came back with the digest ${digest}: refusing it`);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      throw new RegistryError(`${host}/${repository}:${reference} sent a manifest that is not JSON`);
    }
    if (typeof body !== "object" || body === null) throw new RegistryError(`${host}/${repository}:${reference} sent an empty manifest`);
    const record = body as Record<string, unknown>;
    const mediaType = typeof record.mediaType === "string" ? record.mediaType : (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
    return { mediaType, digest, body: record };
  }

  private async token(challenge: { realm: string; service: string | null; scope: string | null }, repository: string, signal?: AbortSignal): Promise<string> {
    const url = new URL(challenge.realm);
    if (challenge.service) url.searchParams.set("service", challenge.service);
    url.searchParams.set("scope", challenge.scope ?? `repository:${repository}:pull`);
    const response = await this.get(url.toString(), undefined, signal, "application/json");
    if (!response.ok) {
      await response.body?.cancel();
      throw new RegistryAuthError(`${url.host} gave no token for ${repository} (${response.status})`);
    }
    const body = JSON.parse(Buffer.from(await readCapped(response, 64 * 1024)).toString("utf8")) as { token?: unknown; access_token?: unknown };
    const token = typeof body.token === "string" ? body.token : typeof body.access_token === "string" ? body.access_token : null;
    if (!token) throw new RegistryAuthError(`${url.host} gave no token for ${repository}`);
    return token;
  }

  private get(url: string, token: string | undefined, signal: AbortSignal | undefined, accept = ACCEPT): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return this.fetchImpl(url, {
      headers: { Accept: accept, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      redirect: "follow",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      const cause = error instanceof Error ? ((error.cause as { code?: string } | undefined)?.code ?? error.message) : String(error);
      throw new RegistryError(`${new URL(url).host} could not be reached (${cause})`);
    });
  }
}

function sizeOf(manifest: Record<string, unknown>): number {
  const size = (entry: unknown) => (typeof entry === "object" && entry !== null && typeof (entry as { size?: unknown }).size === "number" ? (entry as { size: number }).size : 0);
  const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
  return size(manifest.config) + layers.reduce((sum: number, layer) => sum + size(layer), 0);
}

async function readCapped(response: Response, max: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new RegistryError(`The registry sent more than ${max} bytes for a manifest`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
