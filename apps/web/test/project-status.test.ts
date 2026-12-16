import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { IssueStatus } from "@gitlib/core";
import { ProjectStatusCard, StatusBar } from "../src/components/project-status";
import { nextMilestone, projectStatus, statusCounts, type StatusMilestone } from "../src/lib/project-status";
import type { MilestoneView } from "../src/server/milestones";
import type { LocalIssueView } from "../src/server/planning";

const issue = (status: IssueStatus, state: "open" | "closed" = status === "done" ? "closed" : "open") => ({ status, state });

const milestone = (id: number, overrides: Partial<StatusMilestone> = {}): StatusMilestone => ({
  id,
  title: `M${id}`,
  dueDate: null,
  archived: false,
  issueCount: 2,
  closedCount: 0,
  ...overrides,
});

describe("statusCounts", () => {
  it("counts issues by board status, a closed one as done whatever status it was left with", () => {
    expect(
      statusCounts([issue("todo"), issue("todo"), issue("in_progress"), issue("in_review"), issue("done"), issue("in_review", "closed")]),
    ).toEqual({ todo: 2, in_progress: 1, in_review: 1, done: 2 });
  });

  it("is all zeros with no issues", () => {
    expect(statusCounts([])).toEqual({ todo: 0, in_progress: 0, in_review: 0, done: 0 });
  });
});

describe("nextMilestone", () => {
  it("is the first unfinished, unarchived milestone in the project's order", () => {
    const milestones = [
      milestone(1, { dueDate: "2026-05-01", issueCount: 2, closedCount: 2 }), // finished
      milestone(2, { dueDate: "2026-06-01", archived: true }), // put away
      milestone(3, { dueDate: "2026-07-01", issueCount: 4, closedCount: 1 }),
      milestone(4, { dueDate: null }),
    ];
    expect(nextMilestone(milestones, "2026-06-15")).toEqual({
      milestone: milestones[2],
      progress: { total: 4, closed: 1, percent: 25, complete: false },
      overdue: false,
    });
  });

  it("says when the next milestone is overdue, and counts an empty one as unfinished", () => {
    expect(nextMilestone([milestone(1, { dueDate: "2026-06-01", issueCount: 0 })], "2026-06-02")).toMatchObject({
      overdue: true,
      progress: { total: 0, complete: false },
    });
  });

  it("is null when every milestone is finished or archived", () => {
    expect(nextMilestone([milestone(1, { closedCount: 2 }), milestone(2, { archived: true })])).toBeNull();
    expect(nextMilestone([])).toBeNull();
  });
});

describe("projectStatus", () => {
  it("sums up the issues and counts the overdue milestones", () => {
    const status = projectStatus(
      [issue("todo"), issue("in_progress"), issue("done"), issue("done")],
      [
        milestone(1, { dueDate: "2026-06-01" }),
        milestone(2, { dueDate: "2026-06-10" }),
        milestone(3, { dueDate: "2026-06-05", archived: true }),
        milestone(4, { dueDate: "2026-07-01" }),
      ],
      "2026-06-20",
    );
    expect(status).toMatchObject({ total: 4, closed: 2, percent: 50, overdueCount: 2 });
    expect(status.counts).toEqual({ todo: 1, in_progress: 1, in_review: 0, done: 2 });
    expect(status.next?.milestone.id).toBe(1);
  });

  it("is 0% with no issues", () => {
    expect(projectStatus([], [])).toMatchObject({ total: 0, closed: 0, percent: 0, next: null, overdueCount: 0 });
  });
});

describe("ProjectStatusCard", () => {
  const view = (status: IssueStatus, id: number) =>
    ({ id, status, state: status === "done" ? "closed" : "open" }) as unknown as LocalIssueView;
  const milestoneView = (overrides: Partial<MilestoneView>) =>
    ({ id: 1, title: "Beta", dueDate: null, archived: false, issueCount: 3, closedCount: 1, ...overrides }) as MilestoneView;

  it("shows the closed share, a count per board column and the next milestone", () => {
    const html = renderToString(
      createElement(ProjectStatusCard, {
        issues: [view("todo", 1), view("in_progress", 2), view("done", 3)],
        milestones: [milestoneView({ title: "Beta on TestFlight" })],
      }),
    );
    expect(html).toContain("1 of 3 issues closed · 33%");
    expect(html).toMatch(/<dt[^>]*>In progress<\/dt><dd[^>]*>1<\/dd>/);
    expect(html).toContain('aria-label="1 done, 0 in review, 1 in progress, 1 to do"');
    expect(html).toContain("Beta on TestFlight");
  });

  it("says there are no issues and draws no bar for an empty project", () => {
    const html = renderToString(createElement(ProjectStatusCard, { issues: [], milestones: [] }));
    expect(html).toContain("No gitlib issues yet");
    expect(html).not.toContain('data-testid="project-status-bar"');
    expect(html).not.toContain('data-testid="project-next-milestone"');
  });

  it("draws one segment per status that has issues", () => {
    const html = renderToString(createElement(StatusBar, { counts: { todo: 1, in_progress: 0, in_review: 0, done: 3 } }));
    expect(html.match(/style="width:/g)).toHaveLength(2);
    expect(html).toContain("width:75%");
    expect(renderToString(createElement(StatusBar, { counts: { todo: 0, in_progress: 0, in_review: 0, done: 0 } }))).toBe("");
  });
});
