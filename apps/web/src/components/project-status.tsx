import type { IssueStatus } from "@gitlib/core";
import { Flag } from "lucide-react";
import { statusLabel, STATUS_COLUMNS } from "#/lib/issue-status";
import { formatDueDate } from "#/lib/milestones";
import { projectStatus, type NextMilestone, type StatusCounts } from "#/lib/project-status";
import { cn } from "#/lib/utils";
import type { MilestoneView } from "#/server/milestones";
import type { LocalIssueView } from "#/server/planning";

/** One colour per board status, from the theme's primary: the further along, the stronger. */
const SWATCH: Record<IssueStatus, string> = {
  done: "bg-primary",
  in_review: "bg-primary/60",
  in_progress: "bg-primary/30",
  todo: "bg-muted-foreground/25",
};

/** Furthest along first, so the bar fills from the left as work gets done. */
const BAR_ORDER: readonly IssueStatus[] = ["done", "in_review", "in_progress", "todo"];

/** A bar split by board status. Renders nothing for a project with no issues. */
export function StatusBar({ counts, className }: { counts: StatusCounts; className?: string }) {
  const total = BAR_ORDER.reduce((sum, key) => sum + counts[key], 0);
  if (total === 0) return null;
  return (
    <div
      role="img"
      aria-label={BAR_ORDER.map((key) => `${counts[key]} ${statusLabel(key).toLowerCase()}`).join(", ")}
      className={cn("flex h-2 w-full gap-px overflow-hidden rounded-full bg-muted", className)}
      data-testid="project-status-bar"
    >
      {BAR_ORDER.filter((key) => counts[key] > 0).map((key) => (
        <div key={key} className={cn("h-full", SWATCH[key])} style={{ width: `${(counts[key] / total) * 100}%` }} />
      ))}
    </div>
  );
}

/** "Beta · Overdue since Dec 1, 2026 · 1 of 4 closed", for the milestone to look at next. */
export function NextMilestoneText({ next }: { next: NextMilestone }) {
  return (
    <>
      <span className="font-medium">{next.milestone.title}</span>
      {next.milestone.dueDate ? (
        <span className={next.overdue ? "font-medium text-destructive" : "text-muted-foreground"}>
          {next.overdue ? " · Overdue since " : " · Due "}
          {formatDueDate(next.milestone.dueDate)}
        </span>
      ) : null}
      <span className="text-muted-foreground">
        {next.progress.total === 0 ? " · no issues yet" : ` · ${next.progress.closed} of ${next.progress.total} closed`}
      </span>
    </>
  );
}

/**
 * A project's status at a glance: how many of its issues are closed, how many sit in each board column, and the
 * milestone to look at next. It leads the project page, so on a phone it is the first thing on screen.
 */
export function ProjectStatusCard({ issues, milestones }: { issues: LocalIssueView[]; milestones: MilestoneView[] }) {
  const status = projectStatus(issues, milestones);

  return (
    <section aria-labelledby="project-status" className="grid gap-3 rounded-xl border bg-card p-4 text-card-foreground shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="project-status" className="text-lg font-semibold">
          Status
        </h2>
        <p className="text-sm text-muted-foreground tabular-nums">
          {status.total === 0
            ? "No gitlib issues yet"
            : `${status.closed} of ${status.total} ${status.total === 1 ? "issue" : "issues"} closed · ${status.percent}%`}
        </p>
      </div>

      {status.total > 0 ? (
        <>
          <StatusBar counts={status.counts} />
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="project-status-counts">
            {STATUS_COLUMNS.map(({ status: key, label }) => (
              <div key={key} className="flex items-center gap-2 rounded-md bg-muted/50 px-3 py-2">
                <span className={cn("size-2.5 shrink-0 rounded-full", SWATCH[key])} aria-hidden />
                <dt className="min-w-0 truncate text-xs text-muted-foreground">{label}</dt>
                <dd className="ml-auto text-base font-semibold tabular-nums">{status.counts[key]}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}

      {status.next ? (
        <p className="flex items-start gap-2 text-sm" data-testid="project-next-milestone">
          <Flag className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 break-words">
            <span className="text-muted-foreground">Next milestone: </span>
            <NextMilestoneText next={status.next} />
            {status.overdueCount > 1 ? (
              <span className="text-destructive">{` · ${status.overdueCount} milestones overdue`}</span>
            ) : null}
          </span>
        </p>
      ) : null}
    </section>
  );
}
