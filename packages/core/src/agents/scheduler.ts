import os from "node:os";
import { randomUUID } from "node:crypto";
import { isGitLibError } from "../errors.js";
import type { AgentOrchestrator } from "./orchestrator.js";
import type { AgentStore, StoredAgentPass } from "./store.js";
import type { AgentSettings } from "./types.js";

/** How often a started scheduler looks at the clock. */
export const AGENT_TICK_MS = 60_000;
/** The lease is renewed on every tick and lapses this long after the last one, if its holder died. */
export const AGENT_LEASE_TTL_MS = 5 * 60_000;
/**
 * A pass that threw (worker or GitHub unreachable) or in which an agent failed is tried again after this long rather
 * than at the next interval. Failed passes are stored, so this back-off survives a restart.
 */
export const AGENT_PASS_RETRY_MS = 30 * 60_000;

const HOUR_MS = 3_600_000;

/** `check_every_hours`, kept within 1–24 whatever the settings say. */
export const passIntervalMs = (settings: Pick<AgentSettings, "checkEveryHours">): number =>
  Math.min(24, Math.max(1, Number.isFinite(settings.checkEveryHours) ? settings.checkEveryHours : 2)) * HOUR_MS;

/**
 * Whether a pass should run now, from the last stored pass alone: none yet, or `check_every_hours` since it started,
 * or a failed one a while ago. Being read from the database, a restart neither skips nor repeats a pass, and a second
 * process sees the same answer.
 */
export function isPassDue(lastPass: Pick<StoredAgentPass, "startedAt" | "finishedAt" | "failed"> | null, now: Date, settings: Pick<AgentSettings, "checkEveryHours">): boolean {
  if (!lastPass) return true;
  const started = Date.parse(lastPass.startedAt);
  if (!Number.isFinite(started) || now.getTime() - started >= passIntervalMs(settings)) return true;
  return lastPass.failed && now.getTime() - Date.parse(lastPass.finishedAt) >= AGENT_PASS_RETRY_MS;
}

/** When the next pass is due, for display; null when one is due now. */
export function nextPassAt(lastPass: Pick<StoredAgentPass, "startedAt" | "finishedAt" | "failed"> | null, settings: Pick<AgentSettings, "checkEveryHours">): Date | null {
  if (!lastPass) return null;
  const regular = Date.parse(lastPass.startedAt) + passIntervalMs(settings);
  const retry = lastPass.failed ? Date.parse(lastPass.finishedAt) + AGENT_PASS_RETRY_MS : Infinity;
  return new Date(Math.min(regular, retry));
}

export type AgentTickOutcome =
  /** Agents are turned off; any active job was cancelled and re-queued. */
  | "disabled"
  /** Another process (the CLI, a second server) holds the lease and runs the scheduler. */
  | "leased-elsewhere"
  /** A tick is already running in this process. */
  | "busy"
  /** No pass is due. */
  | "idle"
  | "ran"
  | "failed";

export interface AgentSchedulerState {
  lastAttemptAt: string | null;
  /** Why the last pass failed (or the first agent error in it), until one succeeds. */
  lastError: string | null;
}

export interface AgentSchedulerHost {
  settings: () => AgentSettings;
  store: Pick<AgentStore, "acquireLease" | "releaseLease" | "latestPass" | "savePass" | "activeJobs">;
  orchestrator: Pick<AgentOrchestrator, "runPass" | "reconcile" | "cancelAll">;
}

/**
 * Looks for labelled issues every `check_every_hours`, modelled on `DependabotScheduler`: a minute tick, due-ness
 * from stored passes, a lease in `gitlib.db` so the CLI and the web server never both run it, a back-off after a
 * failure (also from stored passes). Every tick also reconciles running jobs (re-following after a restart, timeouts).
 */
export class AgentScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private readonly status: AgentSchedulerState = { lastAttemptAt: null, lastError: null };
  readonly holder: string;
  private readonly clock: () => Date;

  /** `holder` names this process in the lease; `now` is the clock a pass's end is read from (tests pass a fake one). */
  constructor(
    private readonly host: AgentSchedulerHost,
    options: { holder?: string; now?: () => Date } = {},
  ) {
    this.holder = options.holder ?? `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.clock = options.now ?? (() => new Date());
  }

  get state(): AgentSchedulerState {
    return { ...this.status };
  }

  get started(): boolean {
    return this.timer !== undefined;
  }

  /** Looks at the clock now and then every minute. The timer never keeps the process alive. */
  start(intervalMs = AGENT_TICK_MS): void {
    if (this.timer) return;
    const tick = () => void this.tick(this.clock()).catch((error: unknown) => console.warn("Agent scheduler tick failed:", error));
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    tick();
  }

  /** Stops ticking and gives the lease back. Running jobs carry on; `cancelAll` is separate. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.host.store.releaseLease(this.holder);
  }

  /** One look at the clock. Never throws for an expected failure; it is recorded in `state` instead. */
  async tick(now: Date): Promise<AgentTickOutcome> {
    if (this.running) return "busy";
    this.running = true;
    try {
      return await this.tickOnce(now);
    } finally {
      this.running = false;
    }
  }

  private async tickOnce(now: Date): Promise<AgentTickOutcome> {
    const settings = this.host.settings();
    if (!settings.enabled) {
      this.host.store.releaseLease(this.holder);
      // Turning AI off cancels running jobs and puts their issues back in the queue.
      if (this.host.store.activeJobs().length > 0) await this.host.orchestrator.cancelAll();
      return "disabled";
    }

    const lease = this.host.store.acquireLease(this.holder, now, AGENT_LEASE_TTL_MS);
    if (!lease.acquired) return "leased-elsewhere";

    try {
      await this.host.orchestrator.reconcile();
    } catch (error) {
      if (!isGitLibError(error)) throw error;
      console.warn("Agent job reconcile failed:", error.message);
    }

    if (!isPassDue(this.host.store.latestPass(), now, settings)) return "idle";

    this.status.lastAttemptAt = now.toISOString();
    try {
      const summary = await this.host.orchestrator.runPass();
      const firstError = summary.agents.find((agent) => agent.outcome === "error");
      this.host.store.savePass({ startedAt: now.toISOString(), finishedAt: this.clock().toISOString(), failed: firstError !== undefined, summary });
      this.status.lastError = firstError && "detail" in firstError ? `${firstError.agent}: ${firstError.detail}` : null;
      return "ran";
    } catch (error) {
      // A bug is rethrown; anything the user can act on is a GitLibError with a message fit to show.
      if (!isGitLibError(error)) throw error;
      this.status.lastError = error.message;
      this.host.store.savePass({ startedAt: now.toISOString(), finishedAt: this.clock().toISOString(), failed: true, summary: { agents: [], warnings: [error.message] } });
      return "failed";
    }
  }
}
