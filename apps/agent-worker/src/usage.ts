// Turning what Claude Code and Codex report about plan usage into `usage` events. Both parsers return null rather
// than guess: a missing or unreadable field leaves its window out, and no readable window means no event.

import type { ProbeAgent, UsageEvent, UsageWindow } from "./contract.js";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** An ISO string from an ISO string, or from a Unix time in seconds or milliseconds. */
function toIso(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  const n = finite(value);
  if (n === undefined || n <= 0) return undefined;
  // Seconds until the year 33658; anything larger is already milliseconds.
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

function event(provider: ProbeAgent, at: Date, fiveHour?: UsageWindow, weekly?: UsageWindow): UsageEvent | null {
  if (!fiveHour && !weekly) return null;
  const out: UsageEvent = { type: "usage", provider, at: at.toISOString() };
  if (fiveHour) out.fiveHour = fiveHour;
  if (weekly) out.weekly = weekly;
  return out;
}

// ---- Claude ----

/**
 * From the Agent SDK's structured /usage report (`rate_limits.five_hour` / `seven_day`, each with `utilization`
 * 0-100 and an ISO `resets_at`). Null when the report has no plan limits (for example an API-key session, or a
 * login without the profile scope).
 */
export function claudeUsageFromReport(report: unknown, at: Date): UsageEvent | null {
  if (!isRecord(report) || !isRecord(report.rate_limits)) return null;
  const limits = report.rate_limits;
  return event("claude", at, claudeWindow(limits.five_hour), claudeWindow(limits.seven_day));
}

function claudeWindow(value: unknown): UsageWindow | undefined {
  if (!isRecord(value)) return undefined;
  const usedPercent = finite(value.utilization);
  const resetsAt = toIso(value.resets_at);
  return usedPercent !== undefined && resetsAt !== undefined ? { usedPercent, resetsAt } : undefined;
}

// ---- Codex ----

const FIVE_HOURS_MIN = 5 * 60;
const WEEK_MIN = 7 * 24 * 60;

/**
 * Codex records plan usage as `rate_limits: { primary, secondary }`, each window with `used_percent`, its length
 * (`window_minutes`) and when it resets (`resets_at` as a time, or `resets_in_seconds`). Field names have changed
 * between versions and none of it is documented by OpenAI, so both snake_case and camelCase are accepted, and the
 * object is searched for wherever it sits in a JSON line. A window's length decides which window it is when it is
 * given; otherwise primary is the 5-hour window and secondary the weekly one.
 */
export function codexUsageFromJson(value: unknown, fallbackAt: Date): UsageEvent | null {
  const found = findRateLimits(value, undefined, 0);
  if (!found) return null;
  const atDate = found.at ? new Date(found.at) : fallbackAt;
  const { limits } = found;

  let fiveHour: UsageWindow | undefined;
  let weekly: UsageWindow | undefined;
  for (const [slot, raw] of [
    ["primary", limits.primary ?? limits.primary_window ?? limits.primaryWindow],
    ["secondary", limits.secondary ?? limits.secondary_window ?? limits.secondaryWindow],
  ] as const) {
    const parsed = codexWindow(raw, atDate);
    if (!parsed) continue;
    let kind: "fiveHour" | "weekly" | undefined;
    if (parsed.minutes === undefined) kind = slot === "primary" ? "fiveHour" : "weekly";
    else if (parsed.minutes === FIVE_HOURS_MIN) kind = "fiveHour";
    else if (parsed.minutes === WEEK_MIN) kind = "weekly";
    if (kind === "fiveHour" && !fiveHour) fiveHour = parsed.window;
    if (kind === "weekly" && !weekly) weekly = parsed.window;
  }
  return event("codex", atDate, fiveHour, weekly);
}

/** The first `rate_limits` object, with the timestamp of the nearest object around it that has one. */
function findRateLimits(value: unknown, at: string | undefined, depth: number): { limits: Json; at?: string } | undefined {
  if (depth > 6 || !isRecord(value)) return undefined;
  const here = toIso(value.timestamp) ?? at;
  const direct = value.rate_limits ?? value.rateLimits;
  if (isRecord(direct)) return here ? { limits: direct, at: here } : { limits: direct };
  for (const child of Object.values(value)) {
    const found = findRateLimits(child, here, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function codexWindow(raw: unknown, at: Date): { window: UsageWindow; minutes?: number } | undefined {
  if (!isRecord(raw)) return undefined;
  const usedPercent = finite(raw.used_percent ?? raw.usedPercent);
  if (usedPercent === undefined) return undefined;
  let resetsAt = toIso(raw.resets_at ?? raw.resetsAt);
  if (!resetsAt) {
    const inSeconds = finite(raw.resets_in_seconds ?? raw.resetsInSeconds);
    if (inSeconds !== undefined && inSeconds >= 0) resetsAt = new Date(at.getTime() + inSeconds * 1000).toISOString();
  }
  if (!resetsAt) return undefined;
  const minutes = finite(raw.window_minutes ?? raw.windowMinutes ?? raw.window_duration_mins ?? raw.windowDurationMins);
  return minutes === undefined ? { window: { usedPercent, resetsAt } } : { window: { usedPercent, resetsAt }, minutes };
}

/** The last usage reading in a block of JSON lines (a Codex `--json` stream or a session log). */
export function lastCodexUsageInLines(text: string, fallbackAt: Date): UsageEvent | null {
  let last: UsageEvent | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const usage = codexUsageFromJson(JSON.parse(trimmed), fallbackAt);
      if (usage) last = usage;
    } catch {
      // Not JSON; skip.
    }
  }
  return last;
}
