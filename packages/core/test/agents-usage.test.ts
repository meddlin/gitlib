import { describe, expect, it } from "vitest";
import {
  effectivePercent,
  isReadingStale,
  mayStartAutomatic,
  mergeReadings,
  mustStopAutomatic,
  parseStatusLineUsage,
  readTime,
} from "../src/index.js";
import { reading, settings } from "./agents-fixtures.js";

const NOW = new Date("2026-12-10T12:10:00Z");
const S = settings();

describe("effectivePercent", () => {
  it("is what was read until the window resets, then 0", () => {
    const window = { usedPercent: 65, resetsAt: "2026-12-10T12:10:00Z" };
    expect(effectivePercent(window, new Date("2026-12-10T12:09:59Z"))).toBe(65);
    // At the reset instant it has reset.
    expect(effectivePercent(window, NOW)).toBe(0);
    expect(effectivePercent(window, new Date("2026-12-11T00:00:00Z"))).toBe(0);
  });

  it("keeps the reading when the reset time is unknown or unreadable", () => {
    expect(effectivePercent({ usedPercent: 40, resetsAt: null }, NOW)).toBe(40);
    expect(effectivePercent({ usedPercent: 40, resetsAt: "not a date" }, NOW)).toBe(40);
  });
});

describe("isReadingStale", () => {
  it("is stale only past reading_max_age_minutes", () => {
    expect(isReadingStale(reading({ at: "2026-12-10T11:40:00Z" }), NOW, S)).toBe(false); // exactly 30 min
    expect(isReadingStale(reading({ at: "2026-12-10T11:39:59Z" }), NOW, S)).toBe(true);
    expect(isReadingStale(reading({ at: "2026-12-10T12:20:00Z" }), NOW, S)).toBe(false); // from the future (clock skew)
    expect(isReadingStale(reading({ at: "garbage" }), NOW, S)).toBe(true);
  });
});

describe("mayStartAutomatic", () => {
  it("starts when both windows are below the threshold", () => {
    expect(mayStartAutomatic(reading({ five: 59.9, week: 0 }), NOW, S)).toEqual({ start: true });
  });

  it("does not start at the threshold in either window", () => {
    const five = mayStartAutomatic(reading({ five: 60, week: 10 }), NOW, S);
    expect(five).toMatchObject({ start: false, reason: "over-limit", probe: false });
    expect(five.start === false && five.message).toContain("5-hour usage is at 60%");
    const week = mayStartAutomatic(reading({ five: 10, week: 85.25 }), NOW, S);
    expect(week.start === false && week.message).toContain("weekly usage is at 85.3%");
  });

  it("asks for a probe when there is no reading or it is stale", () => {
    expect(mayStartAutomatic(null, NOW, S)).toMatchObject({ start: false, reason: "no-reading", probe: true });
    expect(mayStartAutomatic(reading({ at: "2026-12-10T10:00:00Z" }), NOW, S)).toMatchObject({ start: false, reason: "stale", probe: true });
  });

  it("checks staleness before the windows, so an old low reading is not trusted", () => {
    expect(mayStartAutomatic(reading({ five: 1, week: 1, at: "2026-12-09T00:00:00Z" }), NOW, S)).toMatchObject({ reason: "stale" });
  });

  it("does not start when a window is unknown", () => {
    expect(mayStartAutomatic(reading({ week: null }), NOW, S)).toMatchObject({ start: false, reason: "unknown-window", probe: false });
  });

  it("counts a window past its reset as 0%", () => {
    const fiveOver = reading({ five: 95, fiveHour: { usedPercent: 95, resetsAt: "2026-12-10T12:00:00Z" } });
    expect(mayStartAutomatic(fiveOver, NOW, S)).toEqual({ start: true });
  });

  it("follows the configured threshold", () => {
    expect(mayStartAutomatic(reading({ five: 45 }), NOW, settings({ startBelowPercent: 40 }))).toMatchObject({ start: false, reason: "over-limit" });
  });
});

describe("mustStopAutomatic", () => {
  it("stops when either window reaches the limit", () => {
    expect(mustStopAutomatic(reading({ five: 69.9, week: 69.9 }), NOW, S)).toEqual({ stop: false });
    expect(mustStopAutomatic(reading({ five: 70 }), NOW, S)).toMatchObject({ stop: true, window: "fiveHour", percent: 70 });
    const weekly = mustStopAutomatic(reading({ week: 99 }), NOW, S);
    expect(weekly).toMatchObject({ stop: true, window: "weekly" });
    expect(weekly.stop && weekly.message).toContain("weekly usage reached 99%");
  });

  it("does not stop for no reading, an unknown window, or a window that has reset", () => {
    expect(mustStopAutomatic(null, NOW, S)).toEqual({ stop: false });
    expect(mustStopAutomatic(reading({ five: null, week: 10 }), NOW, S)).toEqual({ stop: false });
    expect(mustStopAutomatic(reading({ fiveHour: { usedPercent: 99, resetsAt: "2026-12-10T12:00:00Z" } }), NOW, S)).toEqual({ stop: false });
  });

  it("ignores age: the latest reading is the best there is", () => {
    expect(mustStopAutomatic(reading({ five: 80, at: "2026-12-01T00:00:00Z", fiveHour: { usedPercent: 80, resetsAt: null } }), NOW, S)).toMatchObject({ stop: true });
  });
});

describe("mergeReadings", () => {
  it("takes the new reading whole when it has both windows", () => {
    const next = reading({ five: 50, week: 20, at: "2026-12-10T12:05:00Z", source: "job" });
    expect(mergeReadings(reading(), next)).toEqual(next);
  });

  it("keeps a window the new reading lacks, and dates the result by the older one", () => {
    const previous = reading({ five: 10, week: 30, at: "2026-12-10T11:00:00Z" });
    const merged = mergeReadings(previous, reading({ five: 40, week: null, at: "2026-12-10T12:05:00Z", source: "job" }));
    expect(merged.fiveHour?.usedPercent).toBe(40);
    expect(merged.weekly?.usedPercent).toBe(30);
    expect(merged.at).toBe("2026-12-10T11:00:00Z");
    expect(merged.source).toBe("job");
  });

  it("does not mix providers", () => {
    const codex = reading({ provider: "codex", five: 5, week: null });
    expect(mergeReadings(reading(), codex)).toEqual(codex);
  });
});

describe("parseStatusLineUsage", () => {
  const at = new Date("2026-12-10T12:00:00Z");

  it("reads Claude Code's rate_limits with resets_at in Unix seconds", () => {
    const body = { rate_limits: { five_hour: { used_percentage: 42.5, resets_at: 1_765_382_400 }, seven_day: { used_percentage: 12, resets_at: 1_765_900_800 } } };
    expect(parseStatusLineUsage(body, at)).toEqual({
      provider: "claude",
      fiveHour: { usedPercent: 42.5, resetsAt: new Date(1_765_382_400_000).toISOString() },
      weekly: { usedPercent: 12, resetsAt: new Date(1_765_900_800_000).toISOString() },
      at: at.toISOString(),
      source: "mac",
    });
  });

  it("accepts the bare object, ISO and millisecond times, and one window only", () => {
    const parsed = parseStatusLineUsage({ five_hour: { used_percentage: "30", resets_at: "2026-12-10T15:00:00Z" } }, at);
    expect(parsed?.fiveHour).toEqual({ usedPercent: 30, resetsAt: "2026-12-10T15:00:00.000Z" });
    expect(parsed?.weekly).toBeNull();
    expect(readTime(1_765_382_400_000)).toBe(new Date(1_765_382_400_000).toISOString());
  });

  it("clamps percentages and rejects what it cannot read", () => {
    expect(parseStatusLineUsage({ five_hour: { used_percentage: 140 } }, at)?.fiveHour?.usedPercent).toBe(100);
    expect(parseStatusLineUsage({ rate_limits: {} }, at)).toBeNull();
    expect(parseStatusLineUsage({ five_hour: { used_percentage: "lots" } }, at)).toBeNull();
    expect(parseStatusLineUsage("nope", at)).toBeNull();
    expect(readTime(-1)).toBeNull();
    expect(readTime("")).toBeNull();
  });
});
