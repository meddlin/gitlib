import { describe, expect, it } from "vitest";
import { claudeUsageFromReport, codexUsageFromJson, lastCodexUsageInLines } from "../src/usage.js";

const AT = new Date("2026-12-10T12:00:00.000Z");

describe("claudeUsageFromReport", () => {
  it("maps five_hour and seven_day to fiveHour and weekly", () => {
    const report = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42, resets_at: "2026-12-10T15:00:00Z" },
        seven_day: { utilization: 63.5, resets_at: "2026-12-14T00:00:00Z" },
        seven_day_opus: { utilization: 99, resets_at: "2026-12-14T00:00:00Z" },
      },
    };
    expect(claudeUsageFromReport(report, AT)).toEqual({
      type: "usage",
      provider: "claude",
      fiveHour: { usedPercent: 42, resetsAt: "2026-12-10T15:00:00.000Z" },
      weekly: { usedPercent: 63.5, resetsAt: "2026-12-14T00:00:00.000Z" },
      at: AT.toISOString(),
    });
  });

  it("leaves out a window with a missing value and returns null when nothing is readable", () => {
    const partial = { rate_limits: { five_hour: { utilization: null, resets_at: "2026-12-10T15:00:00Z" }, seven_day: { utilization: 10, resets_at: "2026-12-14T00:00:00Z" } } };
    expect(claudeUsageFromReport(partial, AT)).toEqual({
      type: "usage",
      provider: "claude",
      weekly: { usedPercent: 10, resetsAt: "2026-12-14T00:00:00.000Z" },
      at: AT.toISOString(),
    });
    expect(claudeUsageFromReport({ rate_limits_available: false, rate_limits: null }, AT)).toBeNull();
    expect(claudeUsageFromReport(undefined, AT)).toBeNull();
    expect(claudeUsageFromReport({ rate_limits: { five_hour: { utilization: 5, resets_at: null } } }, AT)).toBeNull();
  });
});

describe("codexUsageFromJson", () => {
  it("reads snake_case primary/secondary windows with reset times", () => {
    const line = {
      timestamp: "2026-12-10T11:00:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 18.5, window_minutes: 300, resets_at: 1797609600 },
          secondary: { used_percent: 61, window_minutes: 10080, resets_in_seconds: 3600 },
        },
      },
    };
    expect(codexUsageFromJson(line, AT)).toEqual({
      type: "usage",
      provider: "codex",
      fiveHour: { usedPercent: 18.5, resetsAt: new Date(1797609600 * 1000).toISOString() },
      weekly: { usedPercent: 61, resetsAt: "2026-12-10T12:00:00.000Z" },
      at: "2026-12-10T11:00:00.000Z",
    });
  });

  it("reads camelCase fields and ISO reset times", () => {
    const line = {
      rateLimits: {
        primary: { usedPercent: 5, resetsAt: "2026-12-10T16:00:00Z" },
        secondary: { usedPercent: 7, resetsAt: "2026-12-16T16:00:00Z" },
      },
    };
    expect(codexUsageFromJson(line, AT)).toEqual({
      type: "usage",
      provider: "codex",
      fiveHour: { usedPercent: 5, resetsAt: "2026-12-10T16:00:00.000Z" },
      weekly: { usedPercent: 7, resetsAt: "2026-12-16T16:00:00.000Z" },
      at: AT.toISOString(),
    });
  });

  it("trusts window lengths over primary/secondary order", () => {
    const line = {
      rate_limits: {
        primary: { used_percent: 70, window_minutes: 10080, resets_in_seconds: 60 },
        secondary: { used_percent: 20, window_minutes: 300, resets_in_seconds: 60 },
      },
    };
    const usage = codexUsageFromJson(line, AT);
    expect(usage?.weekly?.usedPercent).toBe(70);
    expect(usage?.fiveHour?.usedPercent).toBe(20);
  });

  it("emits nothing rather than guessing", () => {
    expect(codexUsageFromJson({ type: "turn.completed", usage: { input_tokens: 10 } }, AT)).toBeNull();
    expect(codexUsageFromJson({ rate_limits: { primary: { used_percent: "lots" } } }, AT)).toBeNull();
    // No reset time: the window is left out.
    expect(codexUsageFromJson({ rate_limits: { primary: { used_percent: 10 } } }, AT)).toBeNull();
    // A window of unknown length is not assigned to either slot.
    expect(
      codexUsageFromJson({ rate_limits: { primary: { used_percent: 10, window_minutes: 60, resets_in_seconds: 5 } } }, AT),
    ).toBeNull();
    expect(codexUsageFromJson("not an object", AT)).toBeNull();
  });

  it("takes the last reading from a block of lines and skips junk", () => {
    const text = [
      "not json",
      JSON.stringify({ rate_limits: { primary: { used_percent: 1, resets_in_seconds: 10 } } }),
      "{broken",
      JSON.stringify({ rate_limits: { primary: { used_percent: 2, resets_in_seconds: 10 } } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n");
    expect(lastCodexUsageInLines(text, AT)?.fiveHour?.usedPercent).toBe(2);
  });
});
