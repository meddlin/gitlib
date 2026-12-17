import { createServerFn } from "@tanstack/react-start";
import { isGitLibError } from "@gitlib/core";
import { requireAppsec } from "./appsec.server";
import {
  aliasFromWeb,
  mergeFromWeb,
  rotationFromWeb,
  splitFromWeb,
  suppressFromWeb,
  unmergeFromWeb,
  withdrawFromWeb,
  type RotationRequest,
  type StatementRequest,
} from "./appsec-issues.server";

// Triage from the Security pages: OpenVEX statements, merging, splitting and alias corrections. Every function here
// exists only while appsec is on: with it off, requireAppsec answers 404. The validators check shapes only; what a
// statement may say (OpenVEX's rules) is checked where it is recorded, and a refusal comes back as `error`.

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

async function attempt<T extends object>(work: () => T): Promise<Result<T>> {
  try {
    return { ok: true, ...work() };
  } catch (error) {
    if (isGitLibError(error)) return { ok: false, error: error.message };
    throw error;
  }
}

const ISSUE = /^[0-9a-f]{64}$/;
const MAX_REASON = 2_000;

function issueKey(value: unknown): string {
  if (typeof value !== "string" || !ISSUE.test(value)) throw new Error("Choose an issue.");
  return value;
}

function optionalText(value: unknown, what: string, max = MAX_REASON): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.length > max) throw new Error(`${what} is too long or not text.`);
  return value;
}

function optionalCopy(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !value.startsWith("local:")) throw new Error("Choose a watched repository.");
  return value;
}

/** Records an OpenVEX statement about an issue: suppressing it (not_affected, fixed) or not (affected, under_investigation). */
export const suppressIssue = createServerFn({ method: "POST" })
  .validator((input: StatementRequest): StatementRequest => {
    if (typeof input?.status !== "string") throw new Error("Choose a status.");
    return {
      issue: issueKey(input.issue),
      status: input.status,
      justification: optionalText(input.justification, "The justification", 100) as StatementRequest["justification"],
      reason: optionalText(input.reason, "The reason"),
      validFrom: optionalText(input.validFrom, "The start", 40),
      validTo: optionalText(input.validTo, "The expiry", 40),
      copy: optionalCopy(input.copy),
    };
  })
  .handler(async ({ data }): Promise<Result<{ issue: string; backdated: boolean }>> => {
    requireAppsec();
    return attempt(() => {
      const written = suppressFromWeb(data);
      return { issue: written.issue, backdated: written.backdated };
    });
  });

const ROTATION_STATUSES = ["not_rotated", "in_progress", "rotated", "not_a_secret"];

/** Sets the rotation status of a committed secret: where it stands, with who set it, when and why. */
export const setSecretRotation = createServerFn({ method: "POST" })
  .validator((input: RotationRequest): RotationRequest => {
    if (typeof input?.status !== "string" || !ROTATION_STATUSES.includes(input.status)) throw new Error("Choose a rotation status.");
    return {
      issue: issueKey(input.issue),
      status: input.status,
      reason: optionalText(input.reason, "The reason"),
      at: optionalText(input.at, "The date", 40),
    };
  })
  .handler(async ({ data }): Promise<Result<{ issue: string; backdated: boolean }>> => {
    requireAppsec();
    return attempt(() => {
      const written = rotationFromWeb(data);
      return { issue: written.issue, backdated: written.backdated };
    });
  });

/** Withdraws the statement on an issue (unsuppress), for its repository or one copy. */
export const withdrawIssueStatement = createServerFn({ method: "POST" })
  .validator((input: { issue: string; copy: string | null; reason: string | null }) => ({
    issue: issueKey(input?.issue),
    copy: optionalCopy(input?.copy),
    reason: optionalText(input?.reason, "The reason"),
  }))
  .handler(async ({ data }): Promise<Result<{ issue: string }>> => {
    requireAppsec();
    return attempt(() => ({ issue: withdrawFromWeb(data).issue }));
  });

/** Merges an issue into another of the same repository. */
export const mergeIssues = createServerFn({ method: "POST" })
  .validator((input: { issue: string; into: string; reason: string | null }) => ({
    issue: issueKey(input?.issue),
    into: issueKey(input?.into),
    reason: optionalText(input?.reason, "The reason"),
  }))
  .handler(async ({ data }): Promise<Result<{ into: string }>> => {
    requireAppsec();
    return attempt(() => ({ into: mergeFromWeb(data).into }));
  });

/** Undoes a merge. */
export const unmergeIssue = createServerFn({ method: "POST" })
  .validator((input: { issue: string; reason: string | null }) => ({ issue: issueKey(input?.issue), reason: optionalText(input?.reason, "The reason") }))
  .handler(async ({ data }): Promise<Result<{ from: string }>> => {
    requireAppsec();
    return attempt(() => ({ from: unmergeFromWeb(data).from }));
  });

/** Splits an advisory's occurrences out of a dependency issue into their own issue. */
export const splitIssueByAdvisory = createServerFn({ method: "POST" })
  .validator((input: { issue: string; advisory: string; reason: string | null }) => {
    const advisory = optionalText(input?.advisory, "The advisory id", 100);
    if (advisory === null) throw new Error("Choose an advisory.");
    return { issue: issueKey(input?.issue), advisory, reason: optionalText(input?.reason, "The reason") };
  })
  .handler(async ({ data }): Promise<Result<{ into: string; moved: number }>> => {
    requireAppsec();
    return attempt(() => {
      const split = splitFromWeb(data);
      return { into: split.into, moved: split.moved };
    });
  });

/** Records that two advisories are (or are not) one vulnerability, or withdraws that correction. */
export const correctAdvisoryAliases = createServerFn({ method: "POST" })
  .validator((input: { a: string; b: string; kind: "same" | "different" | "withdraw"; reason: string | null }) => {
    const a = optionalText(input?.a, "The advisory id", 100);
    const b = optionalText(input?.b, "The advisory id", 100);
    if (a === null || b === null) throw new Error("Give two advisory ids.");
    if (input?.kind !== "same" && input?.kind !== "different" && input?.kind !== "withdraw") throw new Error("Choose same, different or withdraw.");
    return { a, b, kind: input.kind, reason: optionalText(input?.reason, "The reason") };
  })
  .handler(async ({ data }): Promise<Result<{ done: true }>> => {
    requireAppsec();
    return attempt(() => {
      aliasFromWeb(data);
      return { done: true as const };
    });
  });
