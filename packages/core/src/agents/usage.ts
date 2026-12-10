import type { AgentSettings, UsageProvider } from "./types.js";

/** One usage window of a subscription. `usedPercent` is 0–100; `resetsAt` is an ISO time, or null when unknown. */
export interface UsageWindow {
  usedPercent: number;
  resetsAt: string | null;
}

/**
 * Where a reading came from: the status line on the owner's Mac, a running job's events, or a one-turn probe the
 * worker ran because the newest reading was too old.
 */
export type UsageSource = "mac" | "job" | "probe";
export const USAGE_SOURCES: readonly UsageSource[] = ["mac", "job", "probe"];

/** The latest known usage of one subscription. A window is null when no reading has carried it yet. */
export interface UsageReading {
  provider: UsageProvider;
  fiveHour: UsageWindow | null;
  weekly: UsageWindow | null;
  /** When the reading was taken. After a merge, the time of its oldest window, so staleness errs towards a probe. */
  at: string;
  source: UsageSource;
}

export type WindowName = "fiveHour" | "weekly";
const WINDOWS: readonly WindowName[] = ["fiveHour", "weekly"];
const WINDOW_WORDS: Readonly<Record<WindowName, string>> = { fiveHour: "5-hour", weekly: "weekly" };

/** A window's usage as of `now`: 0 once its reset time has passed (until the next reading), else what was read. */
export function effectivePercent(window: UsageWindow, now: Date): number {
  if (window.resetsAt !== null) {
    const resets = Date.parse(window.resetsAt);
    if (Number.isFinite(resets) && resets <= now.getTime()) return 0;
  }
  return window.usedPercent;
}

/** Whether a reading is too old to trust without a probe. A reading from the future (clock skew) is not stale. */
export function isReadingStale(reading: UsageReading, now: Date, settings: Pick<AgentSettings, "readingMaxAgeMinutes">): boolean {
  const at = Date.parse(reading.at);
  if (!Number.isFinite(at)) return true;
  return now.getTime() - at > settings.readingMaxAgeMinutes * 60_000;
}

export type StartDecision =
  | { start: true }
  /** No reading, or one too old to trust: probe, then decide again with the fresh one. */
  | { start: false; reason: "no-reading" | "stale"; probe: true; message: string }
  /** A window is at or over the threshold, or a window is unknown. */
  | { start: false; reason: "over-limit" | "unknown-window"; probe: false; message: string };

/**
 * May an automatic job start? Only when the reading is fresh and **both** windows are below `startBelowPercent`.
 * A missing or stale reading asks for a probe; the caller probes and asks again, and if it still has nothing it must
 * not start ("no reading, or a reading that cannot be refreshed: no automatic job").
 */
export function mayStartAutomatic(
  reading: UsageReading | null,
  now: Date,
  settings: Pick<AgentSettings, "startBelowPercent" | "readingMaxAgeMinutes">,
): StartDecision {
  if (!reading) return { start: false, reason: "no-reading", probe: true, message: "There is no usage reading yet." };
  if (isReadingStale(reading, now, settings)) {
    return { start: false, reason: "stale", probe: true, message: `The newest usage reading (${reading.at}) is too old to trust.` };
  }
  for (const name of WINDOWS) {
    const window = reading[name];
    if (!window) {
      return { start: false, reason: "unknown-window", probe: false, message: `The ${WINDOW_WORDS[name]} usage is unknown.` };
    }
    const percent = effectivePercent(window, now);
    if (percent >= settings.startBelowPercent) {
      return {
        start: false,
        reason: "over-limit",
        probe: false,
        message: `The ${WINDOW_WORDS[name]} usage is at ${formatPercent(percent)}; automatic jobs start below ${settings.startBelowPercent}%.`,
      };
    }
  }
  return { start: true };
}

export type StopDecision = { stop: false } | { stop: true; window: WindowName; percent: number; message: string };

/**
 * Must a running automatic job stop? When **either** window has reached `stopAtPercent`. Age does not matter here:
 * the latest reading is the best there is, and an unknown window is no reason to stop.
 */
export function mustStopAutomatic(reading: UsageReading | null, now: Date, settings: Pick<AgentSettings, "stopAtPercent">): StopDecision {
  if (!reading) return { stop: false };
  for (const name of WINDOWS) {
    const window = reading[name];
    if (!window) continue;
    const percent = effectivePercent(window, now);
    if (percent >= settings.stopAtPercent) {
      return {
        stop: true,
        window: name,
        percent,
        message: `Stopped at the usage limit: the ${WINDOW_WORDS[name]} usage reached ${formatPercent(percent)} (the limit is ${settings.stopAtPercent}%).`,
      };
    }
  }
  return { stop: false };
}

/**
 * Folds a new reading into the previous one. A job's usage event can carry one window only; the other is kept from
 * before. The result's `at` is then the older of the two, so a long-unrefreshed window still makes the reading stale.
 */
export function mergeReadings(previous: UsageReading | null, next: UsageReading): UsageReading {
  if (!previous || previous.provider !== next.provider) return next;
  const fiveHour = next.fiveHour ?? previous.fiveHour;
  const weekly = next.weekly ?? previous.weekly;
  const carried = (next.fiveHour === null && previous.fiveHour !== null) || (next.weekly === null && previous.weekly !== null);
  const at = carried && Date.parse(previous.at) < Date.parse(next.at) ? previous.at : next.at;
  return { provider: next.provider, fiveHour, weekly, at, source: next.source };
}

const formatPercent = (percent: number): string => `${Math.round(percent * 10) / 10}%`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A time as an ISO string. Numbers are Unix time: seconds below 10^12, milliseconds above (the status line sends
 * seconds; this accepts either rather than guess wrong by a factor of 1000). Null for anything unreadable.
 */
export function readTime(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

/** A percentage as 0–100; a number outside that range is clamped, anything else is null. */
function readPercent(value: unknown): number | null {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) return null;
  return Math.min(100, Math.max(0, number));
}

/** `{ usedPercent, resetsAt }` as gitlib and the worker spell it; null when unreadable. */
export function parseUsageWindow(value: unknown): UsageWindow | null {
  if (!isRecord(value)) return null;
  const usedPercent = readPercent(value["usedPercent"]);
  if (usedPercent === null) return null;
  return { usedPercent, resetsAt: readTime(value["resetsAt"]) };
}

/**
 * The `rate_limits` object Claude Code passes the status line command (docs/ai-agent-handoff.md, "Where Claude
 * readings come from"): `five_hour` and `seven_day`, each with `used_percentage` and `resets_at`. Accepts the object
 * itself or one wrapping it as `rate_limits`. Null when neither window can be read.
 */
export function parseStatusLineUsage(body: unknown, at: Date): UsageReading | null {
  if (!isRecord(body)) return null;
  const limits = isRecord(body["rate_limits"]) ? body["rate_limits"] : body;
  const window = (value: unknown): UsageWindow | null => {
    if (!isRecord(value)) return null;
    const usedPercent = readPercent(value["used_percentage"]);
    return usedPercent === null ? null : { usedPercent, resetsAt: readTime(value["resets_at"]) };
  };
  const fiveHour = window(limits["five_hour"]);
  const weekly = window(limits["seven_day"]);
  if (!fiveHour && !weekly) return null;
  return { provider: "claude", fiveHour, weekly, at: at.toISOString(), source: "mac" };
}
