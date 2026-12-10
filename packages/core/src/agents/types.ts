import { GitLibError } from "../errors.js";

/** The three agents an issue can be handed to (docs/ai-agent-handoff.md, "Goal"). */
export type AgentName = "claude" | "codex" | "local";
export const AGENT_NAMES: readonly AgentName[] = ["claude", "codex", "local"];

/** The agents that run on a subscription and so have a usage gate. `local` has none. */
export type UsageProvider = "claude" | "codex";
export const USAGE_PROVIDERS: readonly UsageProvider[] = ["claude", "codex"];

export const isAgentName = (value: unknown): value is AgentName => AGENT_NAMES.includes(value as AgentName);
export const isUsageProvider = (value: unknown): value is UsageProvider => USAGE_PROVIDERS.includes(value as UsageProvider);

/** How a job was started: a button on the issue (never gated) or the scheduler (gated by usage and label trust). */
export type JobTrigger = "manual" | "schedule";

/** The opt-in label for each agent, set by the owner. */
export const OPT_IN_LABELS: Readonly<Record<AgentName, string>> = {
  claude: "agent:claude",
  codex: "agent:codex",
  local: "agent:local",
};

/** Labels gitlib sets. An issue with any of these is never picked automatically. */
export const STATUS_LABELS = {
  working: "agent:working",
  prOpen: "agent:pr-open",
  failed: "agent:failed",
} as const;
export const ALL_STATUS_LABELS: readonly string[] = Object.values(STATUS_LABELS);

/** What gitlib creates in a repository the first time it needs the labels. Colours are GitHub's hex without `#`. */
export interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

export const AGENT_LABEL_SPECS: readonly LabelSpec[] = [
  { name: OPT_IN_LABELS.claude, color: "d97757", description: "Hand this issue to Claude Code (gitlib)" },
  { name: OPT_IN_LABELS.codex, color: "10a37f", description: "Hand this issue to Codex (gitlib)" },
  { name: OPT_IN_LABELS.local, color: "5319e7", description: "Hand this issue to the local agent (gitlib)" },
  { name: STATUS_LABELS.working, color: "fbca04", description: "An agent is working on this issue (gitlib)" },
  { name: STATUS_LABELS.prOpen, color: "0e8a16", description: "An agent opened a draft pull request for this issue (gitlib)" },
  { name: STATUS_LABELS.failed, color: "b60205", description: "The last agent job failed; see the comment (gitlib)" },
];

/** Settings for one subscription agent. An empty `model` means the CLI's default. */
export interface SubscriptionAgentSettings {
  enabled: boolean;
  model: string;
}

/** Settings for the local agent. `host` is already resolved: the caller substitutes `ollama.host` for an empty value. */
export interface LocalAgentSettings {
  enabled: boolean;
  model: string;
  host: string;
}

/**
 * Everything this module reads from configuration, as a plain object: the caller resolves `config.toml`, the Settings
 * page and the environment (docs/ai-agent-handoff.md, "Configuration") and passes the result in. It is read again on
 * every use, so a change applies at once.
 */
export interface AgentSettings {
  /** `ai.enabled && agents.enabled`. Off means the scheduler does nothing and starts nothing. */
  enabled: boolean;
  /** How often the scheduler looks for labelled issues, 1–24. */
  checkEveryHours: number;
  /** Automatic jobs start only when both windows are below this. */
  startBelowPercent: number;
  /** A running automatic job is stopped when either window reaches this. */
  stopAtPercent: number;
  /** An older reading is refreshed with a probe before it is trusted. */
  readingMaxAgeMinutes: number;
  jobTimeoutMinutes: number;
  maxTurns: number;
  /** GitHub logins whose labels count. Empty means the login of the GitHub token. Compared without regard to case. */
  trustedLabelers: string[];
  claude: SubscriptionAgentSettings;
  codex: SubscriptionAgentSettings;
  local: LocalAgentSettings;
}

/** The defaults from docs/ai-agent-handoff.md, "Configuration". Off, like `[agents] enabled = false`. */
export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: false,
  checkEveryHours: 2,
  startBelowPercent: 60,
  stopAtPercent: 70,
  readingMaxAgeMinutes: 30,
  jobTimeoutMinutes: 45,
  maxTurns: 60,
  trustedLabelers: [],
  claude: { enabled: true, model: "" },
  codex: { enabled: true, model: "" },
  local: { enabled: true, model: "", host: "" },
};

/** A GitHub repository, as GitHub spells it. */
export interface AgentRepoRef {
  owner: string;
  name: string;
}

export const repoSlug = (repo: AgentRepoRef): string => `${repo.owner}/${repo.name}`;

/** What the worker needs to clone a repository and open a PR against it. */
export interface AgentRepoInfo extends AgentRepoRef {
  cloneUrl: string;
  defaultBranch: string;
}

/** An open GitHub issue, reduced to what picking and the worker read. */
export interface AgentIssue {
  repo: AgentRepoRef;
  number: number;
  title: string;
  body: string;
  url: string;
  createdAt: string;
  labels: string[];
}

/** One label being added to or removed from an issue, from its timeline. */
export interface LabelEvent {
  action: "labeled" | "unlabeled";
  label: string;
  /** Who did it; null when GitHub no longer knows (a deleted account). */
  actor: string | null;
  createdAt: string;
}

/**
 * The only thing this module knows about GitHub. `GitHubAgentBackend` talks to the REST API; tests use a fake.
 * Every method throws an `AgentGitHubError` for a failure the user can act on.
 */
export interface AgentIssueBackend {
  /** Human-readable location, used in messages. */
  readonly label: string;
  /** The login of the token's user, the default trusted labeler; null when it cannot be told. */
  viewerLogin(signal?: AbortSignal): Promise<string | null>;
  /** Clone URL and default branch. */
  fetchRepo(repo: AgentRepoRef, signal?: AbortSignal): Promise<AgentRepoInfo>;
  /** One issue (not a pull request); null when there is none with that number. */
  fetchIssue(repo: AgentRepoRef, number: number, signal?: AbortSignal): Promise<AgentIssue | null>;
  /** Open issues (not pull requests) that carry `label`. */
  listOpenIssues(repo: AgentRepoRef, label: string, signal?: AbortSignal): Promise<AgentIssue[]>;
  /** The label events from the issue's timeline, oldest first. */
  fetchLabelEvents(repo: AgentRepoRef, number: number, signal?: AbortSignal): Promise<LabelEvent[]>;
  /** Creates whichever of `labels` the repository lacks. */
  ensureLabels(repo: AgentRepoRef, labels: readonly LabelSpec[], signal?: AbortSignal): Promise<void>;
  addLabels(repo: AgentRepoRef, number: number, labels: readonly string[], signal?: AbortSignal): Promise<void>;
  /** Removes one label; does nothing when the issue does not have it. */
  removeLabel(repo: AgentRepoRef, number: number, label: string, signal?: AbortSignal): Promise<void>;
  comment(repo: AgentRepoRef, number: number, body: string, signal?: AbortSignal): Promise<void>;
}

/** GitHub could not be asked or refused a change. The message is safe to show. */
export class AgentGitHubError extends GitLibError {}

/** The worker could not be reached or answered something unreadable. The message is safe to show. */
export class AgentWorkerError extends GitLibError {}

/** The agent already has a job running (the worker answered 409, or gitlib's own records say so). */
export class AgentBusyError extends GitLibError {}

/** A job cannot be started as asked (no such issue, agent turned off, ...). The message is safe to show. */
export class AgentJobError extends GitLibError {}

/** Another process holds the scheduler lease. */
export class AgentSchedulerBusyError extends GitLibError {}
