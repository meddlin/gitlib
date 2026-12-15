import {
  ForgeError,
  parseGitHubReleases,
  parseGitHubRepository,
  parseGitLabProject,
  parseGitLabReleases,
  type ForgeClient,
  type ForgeRelease,
  type ForgeReleaseList,
  type ForgeRepository,
} from "@gitlib/appsec";
import { githubGet, sourceOf } from "./github.server";
import { gitlabApiGet, gitlabHost } from "./gitlab.server";

const PER_PAGE = 100;
/** 1,000 releases is more than any repository gitlib watches is likely to have; past that the list is marked incomplete. */
const MAX_PAGES = 10;

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Turns a failure that is not "no such repository" (a network error, a rate limit) into a `ForgeError`. */
async function asking<T>(forge: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof ForgeError) throw error;
    throw new ForgeError(`Could not ask ${forge}: ${describe(error)}`, { cause: error });
  }
}

/** One page of releases: what it holds, and how many items the forge sent (drafts included), to spot the last page. */
interface ReleasePage {
  releases: ForgeRelease[];
  sent: number;
}

const releasePage = (body: unknown, parse: (body: unknown) => ForgeRelease[]): ReleasePage => ({
  releases: parse(body),
  sent: Array.isArray(body) ? body.length : 0,
});

/** Reads numbered pages until one comes back short (or a 404 ends it), up to `MAX_PAGES`. */
async function pages(read: (page: number) => Promise<ReleasePage | null>): Promise<ForgeReleaseList> {
  const releases: ForgeRelease[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const items = await read(page);
    if (items === null) return { releases, complete: true };
    releases.push(...items.releases);
    if (items.sent < PER_PAGE) return { releases, complete: true };
  }
  return { releases, complete: false };
}

/**
 * Appsec's `ForgeClient`, built on gitlib's own GitHub and GitLab clients: `githubGet` (github.com, with
 * GITLIB_GITHUB_TOKEN or GITHUB_TOKEN when set) and the GitLab host, token and base URL from GITLIB_GITLAB_URL and
 * GITLIB_GITLAB_TOKEN. Remotes on any other host are not forge copies.
 */
export function createWebForgeClient(): ForgeClient {
  return {
    providerFor(host) {
      if (host === "github.com") return "github";
      if (host === gitlabHost().toLowerCase()) return "gitlab";
      return null;
    },

    async repository(ref): Promise<ForgeRepository | null> {
      if (ref.provider === "github") {
        // Only owner/repo is a GitHub repository; anything nested is not.
        const source = sourceOf(ref.slug);
        if (!source) return null;
        const result = await asking("GitHub", () => githubGet<unknown>(source, "", {}));
        if (result.error !== null) {
          if (result.status === 404) return null;
          throw new ForgeError(result.error);
        }
        return parseGitHubRepository("github.com", result.data);
      }
      const body = await asking("GitLab", () => gitlabApiGet<unknown>(`/projects/${encodeURIComponent(ref.slug)}`));
      return body === null ? null : parseGitLabProject(gitlabHost(), body);
    },

    async releases(repo): Promise<ForgeReleaseList> {
      if (repo.provider === "github") {
        const source = sourceOf(repo.slug);
        if (!source) return { releases: [], complete: true };
        return pages(async (page) => {
          const result = await asking("GitHub", () => githubGet<unknown>(source, "/releases", { per_page: String(PER_PAGE), page: String(page) }));
          if (result.error !== null) {
            if (result.status === 404) return null;
            throw new ForgeError(result.error);
          }
          return releasePage(result.data, parseGitHubReleases);
        });
      }
      return pages(async (page) => {
        const body = await asking("GitLab", () =>
          gitlabApiGet<unknown>(`/projects/${repo.repoId}/releases`, { per_page: String(PER_PAGE), page: String(page) }),
        );
        return body === null ? null : releasePage(body, parseGitLabReleases);
      });
    },
  };
}
