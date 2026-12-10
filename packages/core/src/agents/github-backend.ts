import { isValidOwner, isValidRepoName } from "../dependabot/github-backend.js";
import {
  AgentGitHubError,
  repoSlug,
  type AgentIssue,
  type AgentIssueBackend,
  type AgentRepoInfo,
  type AgentRepoRef,
  type LabelEvent,
  type LabelSpec,
} from "./types.js";

export const GITHUB_REST_URL = "https://api.github.com";
const PAGE_SIZE = 100;
/** 1,000 issues or timeline events is far more than an opt-in queue or one issue's history needs. */
const MAX_PAGES = 10;
const REQUEST_TIMEOUT_MS = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** One element of `GET /repos/{owner}/{repo}/issues`; null for a pull request or an unreadable item. */
export function parseRestIssue(repo: AgentRepoRef, value: unknown): AgentIssue | null {
  if (!isRecord(value) || "pull_request" in value) return null;
  const number = value["number"];
  const title = asString(value["title"]);
  const url = asString(value["html_url"]);
  const createdAt = asString(value["created_at"]);
  if (typeof number !== "number" || !Number.isInteger(number) || title === null || url === null || createdAt === null) return null;
  const labels = Array.isArray(value["labels"])
    ? value["labels"].flatMap((label) => {
        const name = typeof label === "string" ? label : isRecord(label) ? asString(label["name"]) : null;
        return name ? [name] : [];
      })
    : [];
  return { repo: { ...repo }, number, title, body: asString(value["body"]) ?? "", url, createdAt, labels };
}

/** The `labeled` and `unlabeled` items of `GET /repos/{owner}/{repo}/issues/{number}/timeline`. */
export function parseTimelineLabelEvents(items: readonly unknown[]): LabelEvent[] {
  return items.flatMap((item): LabelEvent[] => {
    if (!isRecord(item)) return [];
    const action = item["event"];
    if (action !== "labeled" && action !== "unlabeled") return [];
    const label = isRecord(item["label"]) ? asString(item["label"]["name"]) : null;
    const createdAt = asString(item["created_at"]);
    if (!label || !createdAt) return [];
    const actor = isRecord(item["actor"]) ? asString(item["actor"]["login"]) : null;
    return [{ action, label, actor, createdAt }];
  });
}

/** The `next` URL of a `Link` header, or null. */
export function nextPageUrl(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1]!;
  }
  return null;
}

/** Why a `fetch` failed, in words: undici hides the useful part (ECONNREFUSED, ENOTFOUND, ...) in `cause`. */
function describeFetchError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string") return cause.code;
  if (typeof cause?.message === "string") return cause.message;
  return error instanceof Error ? error.message : String(error);
}

export interface GitHubAgentBackendOptions {
  fetch?: typeof fetch;
  endpoint?: string;
  timeoutMs?: number;
}

/**
 * Issues, timelines, labels and comments through GitHub's REST API, with the same token the Issues tab uses. The
 * worker has its own token for pushing branches and opening PRs; this one never leaves `web`.
 */
export class GitHubAgentBackend implements AgentIssueBackend {
  readonly label: string;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  /** Repositories whose labels this process has already made sure of (lowercased slug). */
  private readonly labelled = new Set<string>();

  /** `token` is sent as a bearer token and appears in no message or error this class produces. */
  constructor(private readonly token: string, options: GitHubAgentBackendOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.endpoint = (options.endpoint ?? GITHUB_REST_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.label = new URL(this.endpoint).host;
  }

  async viewerLogin(signal?: AbortSignal): Promise<string | null> {
    const { body } = await this.call("GET", "/user", { signal });
    return isRecord(body) ? asString(body["login"]) : null;
  }

  async fetchRepo(repo: AgentRepoRef, signal?: AbortSignal): Promise<AgentRepoInfo> {
    const { body } = await this.call("GET", this.repoPath(repo), { signal });
    const cloneUrl = isRecord(body) ? asString(body["clone_url"]) : null;
    const defaultBranch = isRecord(body) ? asString(body["default_branch"]) : null;
    if (!cloneUrl || !defaultBranch) throw new AgentGitHubError(`GitHub sent no clone URL or default branch for ${repoSlug(repo)}.`);
    return { owner: repo.owner, name: repo.name, cloneUrl, defaultBranch };
  }

  async fetchIssue(repo: AgentRepoRef, number: number, signal?: AbortSignal): Promise<AgentIssue | null> {
    const { status, body } = await this.call("GET", `${this.repoPath(repo)}/issues/${this.issueNumber(number)}`, { signal, allow: [404, 410] });
    return status === 200 ? parseRestIssue(repo, body) : null;
  }

  async listOpenIssues(repo: AgentRepoRef, label: string, signal?: AbortSignal): Promise<AgentIssue[]> {
    const query = new URLSearchParams({ state: "open", labels: label, sort: "created", direction: "asc", per_page: String(PAGE_SIZE) });
    const items = await this.paginate(`${this.repoPath(repo)}/issues?${query}`, signal);
    return items.flatMap((item) => parseRestIssue(repo, item) ?? []);
  }

  async fetchLabelEvents(repo: AgentRepoRef, number: number, signal?: AbortSignal): Promise<LabelEvent[]> {
    const items = await this.paginate(`${this.repoPath(repo)}/issues/${this.issueNumber(number)}/timeline?per_page=${PAGE_SIZE}`, signal);
    return parseTimelineLabelEvents(items);
  }

  async ensureLabels(repo: AgentRepoRef, labels: readonly LabelSpec[], signal?: AbortSignal): Promise<void> {
    const key = repoSlug(repo).toLowerCase();
    if (this.labelled.has(key)) return;
    for (const spec of labels) {
      // 422 is "already_exists": the label is there, which is all that matters.
      await this.call("POST", `${this.repoPath(repo)}/labels`, { body: spec, signal, allow: [422] });
    }
    this.labelled.add(key);
  }

  async addLabels(repo: AgentRepoRef, number: number, labels: readonly string[], signal?: AbortSignal): Promise<void> {
    if (labels.length === 0) return;
    await this.call("POST", `${this.repoPath(repo)}/issues/${this.issueNumber(number)}/labels`, { body: { labels }, signal });
  }

  async removeLabel(repo: AgentRepoRef, number: number, label: string, signal?: AbortSignal): Promise<void> {
    // 404: the issue did not have the label.
    await this.call("DELETE", `${this.repoPath(repo)}/issues/${this.issueNumber(number)}/labels/${encodeURIComponent(label)}`, { signal, allow: [404] });
  }

  async comment(repo: AgentRepoRef, number: number, body: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", `${this.repoPath(repo)}/issues/${this.issueNumber(number)}/comments`, { body: { body }, signal });
  }

  private repoPath(repo: AgentRepoRef): string {
    if (!isValidOwner(repo.owner) || !isValidRepoName(repo.name)) throw new AgentGitHubError(`"${repoSlug(repo)}" is not a valid GitHub repository.`);
    return `/repos/${repo.owner}/${repo.name}`;
  }

  private issueNumber(number: number): number {
    if (!Number.isInteger(number) || number < 1) throw new AgentGitHubError(`"${number}" is not an issue number.`);
    return number;
  }

  private async paginate(first: string, signal?: AbortSignal): Promise<unknown[]> {
    const items: unknown[] = [];
    let next: string | null = first;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const { body, link } = await this.call("GET", next, { signal });
      if (!Array.isArray(body)) throw new AgentGitHubError("GitHub sent a page that is not a list.");
      items.push(...body);
      next = nextPageUrl(link);
    }
    return items;
  }

  private async call(
    method: "GET" | "POST" | "DELETE",
    pathOrUrl: string,
    options: { body?: unknown; signal?: AbortSignal | undefined; allow?: readonly number[] } = {},
  ): Promise<{ status: number; body: unknown; link: string | null }> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.endpoint}${pathOrUrl}`;
    // A `next` link must stay on the API host, so the token is never sent anywhere else.
    if (new URL(url).host !== this.label) throw new AgentGitHubError(`GitHub sent a link to another host (${new URL(url).host}).`);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "gitlib",
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const why = timeout.aborted ? `no answer within ${this.timeoutMs / 1000} seconds` : describeFetchError(error);
      throw new AgentGitHubError(`Could not reach GitHub at ${this.label} (${why}).`, { cause: error });
    }

    const link = response.headers.get("link");
    if (options.allow?.includes(response.status)) {
      await response.body?.cancel();
      return { status: response.status, body: null, link };
    }
    if (response.status === 401) throw new AgentGitHubError("GitHub rejected the token (401). Check GITLIB_GITHUB_TOKEN or GITHUB_TOKEN.");
    if (response.status === 403 || response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      throw new AgentGitHubError(
        retryAfter
          ? `GitHub asked for a pause (rate limit); try again in ${retryAfter} seconds.`
          : `GitHub refused the request (${response.status}). The token may lack access to issues, or a rate limit applies.`,
      );
    }
    if (response.status === 404) throw new AgentGitHubError("GitHub has no such repository or issue, or the token cannot see it (404).");
    if (!response.ok) throw new AgentGitHubError(`GitHub responded with ${response.status}.`);
    if (response.status === 204) return { status: 204, body: null, link };
    try {
      return { status: response.status, body: await response.json(), link };
    } catch (error) {
      throw new AgentGitHubError("GitHub sent a response that is not JSON.", { cause: error });
    }
  }
}
