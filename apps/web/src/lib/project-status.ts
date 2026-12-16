import type { IssueStatus } from "@gitlib/core";
import { isOverdue, milestoneProgress, todayDate, type MilestoneProgress } from "#/lib/milestones";

/** The fields of an issue the summary reads, so it works for any issue view. */
interface StatusIssue {
  status: IssueStatus;
  state: "open" | "closed";
}

/** The fields of a milestone the summary reads. */
export interface StatusMilestone {
  id: number;
  title: string;
  dueDate: string | null;
  archived: boolean;
  issueCount: number;
  closedCount: number;
}

export type StatusCounts = Record<IssueStatus, number>;

export interface NextMilestone<M extends StatusMilestone = StatusMilestone> {
  milestone: M;
  progress: MilestoneProgress;
  overdue: boolean;
}

export interface ProjectStatus<M extends StatusMilestone = StatusMilestone> {
  total: number;
  closed: number;
  /** Whole percent of issues closed; 0 with no issues. */
  percent: number;
  /** Issues by board status. Closing an issue moves it to `done`, so `done` counts the closed ones. */
  counts: StatusCounts;
  /** See `nextMilestone`. */
  next: NextMilestone<M> | null;
  /** Unarchived milestones past their due date with work left. */
  overdueCount: number;
}

/** Issues by board status; a closed issue counts as done whatever status it was left with. */
export function statusCounts(issues: readonly StatusIssue[]): StatusCounts {
  const counts: StatusCounts = { todo: 0, in_progress: 0, in_review: 0, done: 0 };
  for (const issue of issues) counts[issue.state === "closed" ? "done" : issue.status] += 1;
  return counts;
}

/**
 * The milestone to look at next: the first unfinished, unarchived one in the order the project lists them
 * (soonest due first, undated last), so an overdue one comes before one that is merely due. Null when every
 * milestone is finished or archived, or there are none.
 */
export function nextMilestone<M extends StatusMilestone>(
  milestones: readonly M[],
  today: string = todayDate(),
): NextMilestone<M> | null {
  for (const milestone of milestones) {
    if (milestone.archived) continue;
    const progress = milestoneProgress(milestone.issueCount, milestone.closedCount);
    if (!progress.complete) return { milestone, progress, overdue: isOverdue(milestone.dueDate, progress, today) };
  }
  return null;
}

/** A project's status at a glance, from its issues and its milestones (in the order the project lists them). */
export function projectStatus<M extends StatusMilestone>(
  issues: readonly StatusIssue[],
  milestones: readonly M[],
  today: string = todayDate(),
): ProjectStatus<M> {
  const counts = statusCounts(issues);
  const total = issues.length;
  const closed = issues.filter((issue) => issue.state === "closed").length;
  const overdueCount = milestones.filter(
    (milestone) =>
      !milestone.archived && isOverdue(milestone.dueDate, milestoneProgress(milestone.issueCount, milestone.closedCount), today),
  ).length;
  return {
    total,
    closed,
    percent: total === 0 ? 0 : Math.round((closed / total) * 100),
    counts,
    next: nextMilestone(milestones, today),
    overdueCount,
  };
}
