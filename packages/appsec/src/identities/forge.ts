import { GitLibError, type RemoteTarget } from "@gitlib/core";
import { isoTime } from "../db/time.js";
import { forgeCopyKey, type ForgeCopyKey, type ForgeProvider } from "./keys.js";

/**
 * What appsec asks GitHub and GitLab: which repository a remote names (to key it by its numeric ID) and its releases
 * (for ship times). gitlib's GitHub and GitLab clients live in the web app, which implements `ForgeClient` with them
 * (apps/web/src/server/appsec-forge.server.ts); tests use fakes. The parsers below turn the forges' JSON into these
 * shapes, so they are tested here once.
 */

/** A remote that names a repository on a forge this client talks to. */
export interface ForgeRepoRef {
  provider: ForgeProvider;
  /** Lowercased, with a port if the address has one. */
  host: string;
  /** The path the remote names, e.g. `owner/repo` or `group/subgroup/project`. Data, never a key. */
  slug: string;
}

export interface ForgeRepository {
  provider: ForgeProvider;
  host: string;
  /** The forge's numeric repository ID, which a rename or transfer does not change. */
  repoId: number;
  /** What the forge calls it now. */
  slug: string;
  /** The default branch's name on the forge, e.g. `main`. */
  defaultBranch: string | null;
  webUrl: string | null;
}

export interface ForgeRelease {
  /** The tag's name, without `refs/tags/`. */
  tag: string;
  /** When the forge says it was released, as appsec stores times. */
  shippedAt: string;
  /** GitHub's release ID; GitLab releases have none (they are known by their tag). */
  releaseId: number | null;
}

export interface ForgeReleaseList {
  releases: ForgeRelease[];
  /** False when the list was cut short (too many pages): releases missing from it may still exist. */
  complete: boolean;
}

/** The forge could not answer: unreachable, rate-limited, a rejected token. Not "no such repository". */
export class ForgeError extends GitLibError {}

export interface ForgeClient {
  /** Which forge `host` is, or null for a host this client does not talk to. */
  providerFor(host: string): ForgeProvider | null;
  /** The repository `ref` names, or null when the forge says there is none. Throws `ForgeError` when it cannot tell. */
  repository(ref: ForgeRepoRef): Promise<ForgeRepository | null>;
  /** The repository's published releases (not drafts or upcoming ones). Throws `ForgeError` when it cannot tell. */
  releases(repo: ForgeRepository): Promise<ForgeReleaseList>;
}

export const forgeRepositoryKey = (repo: Pick<ForgeRepository, "provider" | "host" | "repoId">): ForgeCopyKey =>
  forgeCopyKey(repo.provider, repo.host, repo.repoId);

/**
 * The forge repository a remote names, from its landing page (which `formatRemoteTarget` builds without any user name
 * or token the URL carried), or null when it is on no forge the client talks to.
 */
export function forgeRefOfRemote(remote: RemoteTarget, client: Pick<ForgeClient, "providerFor">): ForgeRepoRef | null {
  if (!remote.landingPageUrl) return null;
  let url: URL;
  try {
    url = new URL(remote.landingPageUrl);
  } catch {
    return null;
  }
  const host = url.host.toLowerCase();
  const provider = client.providerFor(host);
  const slug = url.pathname.split("/").filter(Boolean).join("/");
  if (!provider || !slug.includes("/")) return null;
  return { provider, host, slug };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const positiveId = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
const time = (value: unknown): string | null => {
  const raw = text(value);
  if (raw === null) return null;
  try {
    return isoTime(raw);
  } catch {
    return null;
  }
};

/** `GET /repos/{owner}/{repo}` (or `/repositories/{id}`) on GitHub's REST API. */
export function parseGitHubRepository(host: string, body: unknown): ForgeRepository | null {
  if (!isRecord(body)) return null;
  const repoId = positiveId(body["id"]);
  const slug = text(body["full_name"]);
  if (repoId === null || slug === null) return null;
  return { provider: "github", host: host.toLowerCase(), repoId, slug, defaultBranch: text(body["default_branch"]), webUrl: text(body["html_url"]) };
}

/** `GET /projects/:id` on GitLab's REST API. */
export function parseGitLabProject(host: string, body: unknown): ForgeRepository | null {
  if (!isRecord(body)) return null;
  const repoId = positiveId(body["id"]);
  const slug = text(body["path_with_namespace"]);
  if (repoId === null || slug === null) return null;
  return { provider: "gitlab", host: host.toLowerCase(), repoId, slug, defaultBranch: text(body["default_branch"]), webUrl: text(body["web_url"]) };
}

/** One page of `GET /repos/{owner}/{repo}/releases`. Drafts have no `published_at` and are left out. */
export function parseGitHubReleases(body: unknown): ForgeRelease[] {
  if (!Array.isArray(body)) return [];
  return body.flatMap((item): ForgeRelease[] => {
    if (!isRecord(item) || item["draft"] === true) return [];
    const tag = text(item["tag_name"]);
    const shippedAt = time(item["published_at"]);
    return tag && shippedAt ? [{ tag, shippedAt, releaseId: positiveId(item["id"]) }] : [];
  });
}

/** One page of `GET /projects/:id/releases`. Upcoming releases (released_at in the future) are left out. */
export function parseGitLabReleases(body: unknown): ForgeRelease[] {
  if (!Array.isArray(body)) return [];
  return body.flatMap((item): ForgeRelease[] => {
    if (!isRecord(item) || item["upcoming_release"] === true) return [];
    const tag = text(item["tag_name"]);
    const shippedAt = time(item["released_at"]) ?? time(item["created_at"]);
    return tag && shippedAt ? [{ tag, shippedAt, releaseId: null }] : [];
  });
}

/**
 * The remotes whose forge releases give ship times, first choice first: the remote whose default branch appsec scans
 * (`gitlab` for `refs/remotes/gitlab/main`), then `origin`. A clone that follows a local branch has only `origin`.
 */
export function releaseRemotes(defaultBranch: string | null | undefined): string[] {
  const followed = /^refs\/remotes\/([^/]+)\//.exec(defaultBranch ?? "")?.[1];
  return followed && followed !== "origin" ? [followed, "origin"] : ["origin"];
}
