import { describe, expect, it } from "vitest";
import { AGENT_LABEL_SPECS, AgentGitHubError, GitHubAgentBackend, nextPageUrl, parseRestIssue, parseTimelineLabelEvents } from "../src/index.js";
import { REPO } from "./agents-fixtures.js";

interface Seen {
  url: string;
  method: string;
  body: unknown;
  auth: string | null;
}

function fakeFetch(answer: (url: URL, method: string, body: unknown) => Response): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), method: init?.method ?? "GET", body, auth: headers.get("authorization") });
    return answer(new URL(String(input)), init?.method ?? "GET", body);
  };
  return { fetch: impl as typeof fetch, seen };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const restIssue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  body: null,
  html_url: `https://github.com/meddlin/gitlib/issues/${number}`,
  created_at: "2026-12-01T00:00:00Z",
  labels: [{ name: "agent:claude" }, "bug"],
  ...extra,
});

describe("parsers", () => {
  it("reads an issue and skips pull requests", () => {
    expect(parseRestIssue(REPO, restIssue(4))).toEqual({
      repo: REPO,
      number: 4,
      title: "Issue 4",
      body: "",
      url: "https://github.com/meddlin/gitlib/issues/4",
      createdAt: "2026-12-01T00:00:00Z",
      labels: ["agent:claude", "bug"],
    });
    expect(parseRestIssue(REPO, restIssue(5, { pull_request: {} }))).toBeNull();
    expect(parseRestIssue(REPO, { number: "6" })).toBeNull();
  });

  it("keeps only label events from a timeline", () => {
    const items = [
      { event: "commented", actor: { login: "owner" }, created_at: "2026-12-01T00:00:00Z" },
      { event: "labeled", label: { name: "agent:claude" }, actor: { login: "owner" }, created_at: "2026-12-02T00:00:00Z" },
      { event: "unlabeled", label: { name: "agent:claude" }, actor: null, created_at: "2026-12-03T00:00:00Z" },
      { event: "labeled", label: {}, actor: { login: "x" }, created_at: "2026-12-04T00:00:00Z" },
    ];
    expect(parseTimelineLabelEvents(items)).toEqual([
      { action: "labeled", label: "agent:claude", actor: "owner", createdAt: "2026-12-02T00:00:00Z" },
      { action: "unlabeled", label: "agent:claude", actor: null, createdAt: "2026-12-03T00:00:00Z" },
    ]);
  });

  it("finds the next page in a Link header", () => {
    expect(nextPageUrl('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"')).toBe("https://api.github.com/x?page=2");
    expect(nextPageUrl('<https://api.github.com/x?page=5>; rel="last"')).toBeNull();
    expect(nextPageUrl(null)).toBeNull();
  });
});

describe("GitHubAgentBackend", () => {
  it("lists open labelled issues oldest first, following pages, with the token", async () => {
    const { fetch, seen } = fakeFetch((url) =>
      url.searchParams.get("page") === "2"
        ? json([restIssue(3)])
        : json([restIssue(1), restIssue(2, { pull_request: {} })], 200, { link: '<https://api.github.com/repos/meddlin/gitlib/issues?page=2>; rel="next"' }),
    );
    const backend = new GitHubAgentBackend("secret", { fetch });
    const issues = await backend.listOpenIssues(REPO, "agent:claude");
    expect(issues.map((item) => item.number)).toEqual([1, 3]);
    const first = new URL(seen[0]!.url);
    expect(first.pathname).toBe("/repos/meddlin/gitlib/issues");
    expect(Object.fromEntries(first.searchParams)).toMatchObject({ state: "open", labels: "agent:claude", sort: "created", direction: "asc" });
    expect(seen.every((call) => call.auth === "Bearer secret")).toBe(true);
  });

  it("never follows a next link to another host", async () => {
    const { fetch, seen } = fakeFetch(() => json([restIssue(1)], 200, { link: '<https://evil.example/steal>; rel="next"' }));
    await expect(new GitHubAgentBackend("secret", { fetch }).listOpenIssues(REPO, "agent:claude")).rejects.toThrow("another host");
    expect(seen).toHaveLength(1);
  });

  it("reads the timeline's label events", async () => {
    const { fetch, seen } = fakeFetch(() => json([{ event: "labeled", label: { name: "agent:local" }, actor: { login: "owner" }, created_at: "2026-12-02T00:00:00Z" }]));
    expect(await new GitHubAgentBackend("t", { fetch }).fetchLabelEvents(REPO, 7)).toHaveLength(1);
    expect(new URL(seen[0]!.url).pathname).toBe("/repos/meddlin/gitlib/issues/7/timeline");
  });

  it("creates labels once per repository and treats 'already exists' as done", async () => {
    const { fetch, seen } = fakeFetch((url, method) => (method === "POST" && url.pathname.endsWith("/labels") ? json({ message: "Validation Failed" }, 422) : json({})));
    const backend = new GitHubAgentBackend("t", { fetch });
    await backend.ensureLabels(REPO, AGENT_LABEL_SPECS);
    await backend.ensureLabels({ owner: "Meddlin", name: "GitLib" }, AGENT_LABEL_SPECS);
    expect(seen).toHaveLength(AGENT_LABEL_SPECS.length);
    expect(seen[0]?.body).toEqual(AGENT_LABEL_SPECS[0]);
  });

  it("adds and removes labels and comments; removing a missing label is fine", async () => {
    const { fetch, seen } = fakeFetch((url, method) => (method === "DELETE" ? json({ message: "Label does not exist" }, 404) : json({}, method === "POST" ? 201 : 200)));
    const backend = new GitHubAgentBackend("t", { fetch });
    await backend.addLabels(REPO, 3, ["agent:working"]);
    await backend.removeLabel(REPO, 3, "agent:pr-open");
    await backend.comment(REPO, 3, "hello");
    await backend.addLabels(REPO, 3, []);
    expect(seen.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "POST /repos/meddlin/gitlib/issues/3/labels",
      "DELETE /repos/meddlin/gitlib/issues/3/labels/agent%3Apr-open",
      "POST /repos/meddlin/gitlib/issues/3/comments",
    ]);
    expect(seen[0]?.body).toEqual({ labels: ["agent:working"] });
    expect(seen[2]?.body).toEqual({ body: "hello" });
  });

  it("fetches a repository, an issue, and the token's login", async () => {
    const { fetch } = fakeFetch((url) => {
      if (url.pathname === "/user") return json({ login: "owner" });
      if (url.pathname === "/repos/meddlin/gitlib") return json({ clone_url: "https://github.com/meddlin/gitlib.git", default_branch: "trunk" });
      if (url.pathname === "/repos/meddlin/gitlib/issues/4") return json(restIssue(4));
      return json({ message: "Not Found" }, 404);
    });
    const backend = new GitHubAgentBackend("t", { fetch });
    expect(await backend.viewerLogin()).toBe("owner");
    expect(await backend.fetchRepo(REPO)).toEqual({ ...REPO, cloneUrl: "https://github.com/meddlin/gitlib.git", defaultBranch: "trunk" });
    expect((await backend.fetchIssue(REPO, 4))?.number).toBe(4);
    expect(await backend.fetchIssue(REPO, 5)).toBeNull();
  });

  it("explains refusals without leaking the token, and checks names before calling", async () => {
    const unauthorized = new GitHubAgentBackend("secret-token", { fetch: fakeFetch(() => json({}, 401)).fetch });
    await expect(unauthorized.viewerLogin()).rejects.toThrow(AgentGitHubError);
    await expect(unauthorized.viewerLogin()).rejects.not.toThrow("secret-token");
    const limited = new GitHubAgentBackend("t", { fetch: fakeFetch(() => json({}, 403, { "retry-after": "60" })).fetch });
    await expect(limited.comment(REPO, 1, "x")).rejects.toThrow("try again in 60 seconds");
    const { fetch, seen } = fakeFetch(() => json({}));
    await expect(new GitHubAgentBackend("t", { fetch }).fetchRepo({ owner: "../etc", name: "x" })).rejects.toThrow("not a valid GitHub repository");
    await expect(new GitHubAgentBackend("t", { fetch }).comment(REPO, 0, "x")).rejects.toThrow("not an issue number");
    expect(seen).toHaveLength(0);
  });
});
