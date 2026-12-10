import {
  ALL_STATUS_LABELS,
  OPT_IN_LABELS,
  repoSlug,
  type AgentIssue,
  type AgentIssueBackend,
  type AgentName,
  type AgentRepoRef,
  type LabelEvent,
} from "./types.js";

const lower = (value: string): string => value.toLowerCase();

/** GitHub label names compare without regard to case. */
const hasLabel = (issue: AgentIssue, label: string): boolean => issue.labels.some((name) => lower(name) === lower(label));

/** Whether the issue is opted in for `agent` and carries none of the labels gitlib sets. */
export function isEligible(issue: AgentIssue, agent: AgentName): boolean {
  return hasLabel(issue, OPT_IN_LABELS[agent]) && !ALL_STATUS_LABELS.some((label) => hasLabel(issue, label));
}

/** A stable key for an issue across repositories: lowercased `owner/repo#number`. */
export const issueKey = (repo: AgentRepoRef, number: number): string => `${lower(repoSlug(repo))}#${number}`;

/**
 * The eligible issues for `agent`, oldest first. Ties (same `createdAt`) go by repository then number so the order is
 * stable. Issues in `exclude` (by `issueKey`) are left out, so one pass never hands one issue to two agents.
 */
export function eligibleIssues(issues: readonly AgentIssue[], agent: AgentName, exclude: ReadonlySet<string> = new Set()): AgentIssue[] {
  const seen = new Set<string>();
  return issues
    .filter((issue) => {
      const key = issueKey(issue.repo, issue.number);
      if (seen.has(key) || exclude.has(key) || !isEligible(issue, agent)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        lower(repoSlug(a.repo)).localeCompare(lower(repoSlug(b.repo))) ||
        a.number - b.number,
    );
}

/**
 * Whether the opt-in `label` on an issue counts: the most recent time it was added must have been by a trusted
 * labeler, and it must not have been removed since. With no labeled event at all (an issue created with the label by
 * someone, a timeline GitHub trimmed) it does not count.
 */
export function isLabelTrusted(events: readonly LabelEvent[], label: string, trustedLabelers: readonly string[]): boolean {
  const trusted = new Set(trustedLabelers.map(lower));
  if (trusted.size === 0) return false;
  const relevant = events
    .filter((event) => lower(event.label) === lower(label))
    .map((event, index) => ({ event, index }))
    // Oldest first; equal times keep the order GitHub gave.
    .sort((a, b) => Date.parse(a.event.createdAt) - Date.parse(b.event.createdAt) || a.index - b.index);
  const last = relevant.at(-1)?.event;
  return last !== undefined && last.action === "labeled" && last.actor !== null && trusted.has(lower(last.actor));
}

/** `trustedLabelers` from settings, or the token's own login when that list is empty. */
export async function resolveTrustedLabelers(
  configured: readonly string[],
  backend: Pick<AgentIssueBackend, "viewerLogin">,
  signal?: AbortSignal,
): Promise<string[]> {
  const listed = configured.map((login) => login.trim()).filter(Boolean);
  if (listed.length > 0) return listed;
  const viewer = await backend.viewerLogin(signal);
  return viewer ? [viewer] : [];
}

/** An issue that was eligible but skipped, and why, for the pass summary. */
export interface SkippedIssue {
  repo: string;
  number: number;
  reason: string;
}

export interface PickResult {
  issue: AgentIssue | null;
  /** Eligible issues passed over before the pick (untrusted label). */
  skipped: SkippedIssue[];
  /** Repositories that could not be asked, with the reason; their issues were not considered. */
  errors: { repo: string; message: string }[];
}

/**
 * The oldest open issue across `repos` that is opted in for `agent` by a trusted labeler. Timelines are read lazily,
 * oldest candidate first, so a pass with a trusted oldest issue reads one timeline.
 */
export async function pickIssue(options: {
  backend: AgentIssueBackend;
  repos: readonly AgentRepoRef[];
  agent: AgentName;
  trustedLabelers: readonly string[];
  exclude?: ReadonlySet<string>;
  signal?: AbortSignal;
}): Promise<PickResult> {
  const { backend, repos, agent, trustedLabelers, signal } = options;
  const label = OPT_IN_LABELS[agent];
  const found: AgentIssue[] = [];
  const errors: PickResult["errors"] = [];
  for (const repo of repos) {
    try {
      found.push(...(await backend.listOpenIssues(repo, label, signal)));
    } catch (error) {
      if (signal?.aborted) throw error;
      errors.push({ repo: repoSlug(repo), message: error instanceof Error ? error.message : String(error) });
    }
  }

  const skipped: SkippedIssue[] = [];
  for (const issue of eligibleIssues(found, agent, options.exclude)) {
    let events: LabelEvent[];
    try {
      events = await backend.fetchLabelEvents(issue.repo, issue.number, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ repo: repoSlug(issue.repo), message: `Could not read the timeline of #${issue.number}: ${message}` });
      continue;
    }
    if (isLabelTrusted(events, label, trustedLabelers)) return { issue, skipped, errors };
    skipped.push({ repo: repoSlug(issue.repo), number: issue.number, reason: `"${label}" was not added by a trusted labeler` });
  }
  return { issue: null, skipped, errors };
}
