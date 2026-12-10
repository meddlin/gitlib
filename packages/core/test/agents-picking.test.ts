import { describe, expect, it } from "vitest";
import { eligibleIssues, isEligible, isLabelTrusted, issueKey, pickIssue, resolveTrustedLabelers } from "../src/index.js";
import { FakeIssueBackend, REPO, issue, labeled, unlabeled } from "./agents-fixtures.js";

describe("isEligible", () => {
  it("needs the agent's opt-in label and none of the status labels", () => {
    expect(isEligible(issue({ number: 1, labels: ["agent:claude", "bug"] }), "claude")).toBe(true);
    expect(isEligible(issue({ number: 1, labels: ["agent:claude"] }), "codex")).toBe(false);
    for (const status of ["agent:working", "agent:pr-open", "agent:failed"]) {
      expect(isEligible(issue({ number: 1, labels: ["agent:claude", status] }), "claude")).toBe(false);
    }
  });

  it("compares label names without regard to case, as GitHub does", () => {
    expect(isEligible(issue({ number: 1, labels: ["Agent:Claude"] }), "claude")).toBe(true);
    expect(isEligible(issue({ number: 1, labels: ["agent:claude", "AGENT:FAILED"] }), "claude")).toBe(false);
  });
});

describe("eligibleIssues", () => {
  it("puts the oldest first, with a stable order for ties, and drops duplicates and exclusions", () => {
    const other = { owner: "meddlin", name: "another" };
    const list = [
      issue({ number: 9, labels: ["agent:local"], createdAt: "2026-12-03T00:00:00Z" }),
      issue({ number: 4, labels: ["agent:local"], createdAt: "2026-12-01T00:00:00Z" }),
      issue({ number: 2, repo: other, labels: ["agent:local"], createdAt: "2026-12-01T00:00:00Z" }),
      issue({ number: 4, labels: ["agent:local"], createdAt: "2026-12-01T00:00:00Z" }),
      issue({ number: 7, labels: ["agent:local"], createdAt: "2026-11-01T00:00:00Z" }),
    ];
    expect(eligibleIssues(list, "local").map((item) => `${item.repo.name}#${item.number}`)).toEqual(["gitlib#7", "another#2", "gitlib#4", "gitlib#9"]);
    expect(eligibleIssues(list, "local", new Set([issueKey(REPO, 7)])).map((item) => item.number)).toEqual([2, 4, 9]);
  });
});

describe("isLabelTrusted", () => {
  const trusted = ["Owner"];

  it("counts a label a trusted labeler added, ignoring case of the login", () => {
    expect(isLabelTrusted([labeled("agent:claude", "owner")], "agent:claude", trusted)).toBe(true);
  });

  it("does not count a label someone else added", () => {
    expect(isLabelTrusted([labeled("agent:claude", "drive-by")], "agent:claude", trusted)).toBe(false);
  });

  it("goes by the most recent time the label was added", () => {
    const ownerThenStranger = [
      labeled("agent:claude", "owner", "2026-12-01T00:00:00Z"),
      unlabeled("agent:claude", "stranger", "2026-12-02T00:00:00Z"),
      labeled("agent:claude", "stranger", "2026-12-03T00:00:00Z"),
    ];
    expect(isLabelTrusted(ownerThenStranger, "agent:claude", trusted)).toBe(false);
    const strangerThenOwner = [labeled("agent:claude", "stranger", "2026-12-01T00:00:00Z"), labeled("agent:claude", "owner", "2026-12-02T00:00:00Z")];
    expect(isLabelTrusted(strangerThenOwner, "agent:claude", trusted)).toBe(true);
  });

  it("sorts by time, not by the order the events arrived", () => {
    const outOfOrder = [labeled("agent:claude", "owner", "2026-12-05T00:00:00Z"), labeled("agent:claude", "stranger", "2026-12-01T00:00:00Z")];
    expect(isLabelTrusted(outOfOrder, "agent:claude", trusted)).toBe(true);
  });

  it("does not count a label whose last event removed it, or with no event at all", () => {
    expect(isLabelTrusted([labeled("agent:claude", "owner"), unlabeled("agent:claude", "owner", "2026-12-02T00:00:00Z")], "agent:claude", trusted)).toBe(false);
    expect(isLabelTrusted([labeled("agent:codex", "owner")], "agent:claude", trusted)).toBe(false);
    expect(isLabelTrusted([], "agent:claude", trusted)).toBe(false);
  });

  it("does not count a deleted account or an empty trusted list", () => {
    expect(isLabelTrusted([labeled("agent:claude", null)], "agent:claude", trusted)).toBe(false);
    expect(isLabelTrusted([labeled("agent:claude", "owner")], "agent:claude", [])).toBe(false);
  });
});

describe("resolveTrustedLabelers", () => {
  it("uses the configured list, else the token's login, else nobody", async () => {
    const backend = new FakeIssueBackend();
    expect(await resolveTrustedLabelers([" alice ", ""], backend)).toEqual(["alice"]);
    expect(backend.calls).toEqual([]);
    expect(await resolveTrustedLabelers([], backend)).toEqual(["owner"]);
    backend.viewer = null;
    expect(await resolveTrustedLabelers([], backend)).toEqual([]);
  });
});

describe("pickIssue", () => {
  it("returns the oldest trusted issue across repositories, reading timelines lazily", async () => {
    const backend = new FakeIssueBackend();
    const other = { owner: "meddlin", name: "another" };
    backend.add(issue({ number: 1, labels: ["agent:claude"], createdAt: "2026-12-05T00:00:00Z" }));
    backend.add(issue({ number: 2, repo: other, labels: ["agent:claude"], createdAt: "2026-12-02T00:00:00Z" }));
    backend.add(issue({ number: 3, labels: ["agent:claude"], createdAt: "2026-12-03T00:00:00Z" }));
    const result = await pickIssue({ backend, repos: [REPO, other], agent: "claude", trustedLabelers: ["owner"] });
    expect(result.issue?.number).toBe(2);
    expect(backend.calls.filter((call) => call === "fetchLabelEvents")).toHaveLength(1);
  });

  it("skips issues labelled by someone untrusted and reports them", async () => {
    const backend = new FakeIssueBackend();
    backend.add(issue({ number: 1, labels: ["agent:codex"], createdAt: "2026-12-01T00:00:00Z" }), [labeled("agent:codex", "stranger")]);
    backend.add(issue({ number: 2, labels: ["agent:codex"], createdAt: "2026-12-02T00:00:00Z" }));
    const result = await pickIssue({ backend, repos: [REPO], agent: "codex", trustedLabelers: ["owner"] });
    expect(result.issue?.number).toBe(2);
    expect(result.skipped).toEqual([{ repo: "meddlin/gitlib", number: 1, reason: '"agent:codex" was not added by a trusted labeler' }]);
  });

  it("never picks an issue with a status label", async () => {
    const backend = new FakeIssueBackend();
    backend.add(issue({ number: 1, labels: ["agent:local", "agent:working"] }));
    backend.add(issue({ number: 2, labels: ["agent:local", "agent:pr-open"] }));
    backend.add(issue({ number: 3, labels: ["agent:local", "agent:failed"] }));
    expect((await pickIssue({ backend, repos: [REPO], agent: "local", trustedLabelers: ["owner"] })).issue).toBeNull();
  });

  it("carries on past a repository GitHub would not list, and reports it", async () => {
    const backend = new FakeIssueBackend();
    const broken = { owner: "meddlin", name: "broken" };
    backend.brokenRepos.add("meddlin/broken");
    backend.add(issue({ number: 5, labels: ["agent:claude"] }));
    const result = await pickIssue({ backend, repos: [broken, REPO], agent: "claude", trustedLabelers: ["owner"] });
    expect(result.issue?.number).toBe(5);
    expect(result.errors).toEqual([{ repo: "meddlin/broken", message: "Listing meddlin/broken failed." }]);
  });

  it("skips an issue whose timeline cannot be read", async () => {
    const backend = new FakeIssueBackend();
    backend.add(issue({ number: 5, labels: ["agent:claude"] }));
    backend.failing.add("fetchLabelEvents");
    const result = await pickIssue({ backend, repos: [REPO], agent: "claude", trustedLabelers: ["owner"] });
    expect(result.issue).toBeNull();
    expect(result.errors[0]?.message).toContain("timeline of #5");
  });
});
