import { createServerFn } from "@tanstack/react-start";
import { buildDiffChoices, buildSbomDiff, type DiffChoiceView, type SbomDiffView } from "./appsec-exports.server";

export type { DiffChoiceView, SbomDiffView } from "./appsec-exports.server";

// Every function here exists only while appsec is on: with it off, the builders' requireAppsec answers 404. None of
// them writes. The downloads themselves are the /api/appsec/export route.

const text = (value: unknown, what: string, max = 500): string => {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new Error(`Choose ${what}.`);
  return value;
};

/** The tip and tags of a watched repository, to choose two to compare. */
export const getDiffChoices = createServerFn({ method: "GET" })
  .validator((input: { relativePath: string }): { relativePath: string } => ({ relativePath: text(input?.relativePath, "a repository") }))
  .handler(async ({ data }): Promise<DiffChoiceView[]> => buildDiffChoices(data.relativePath));

/** What changed between two commits of a watched repository: packages, base images, issues fixed and introduced. */
export const getSbomDiff = createServerFn({ method: "GET" })
  .validator((input: { relativePath: string; from: string; to: string }): { relativePath: string; from: string; to: string } => ({
    relativePath: text(input?.relativePath, "a repository"),
    from: text(input?.from, "a commit to compare from", 250),
    to: text(input?.to, "a commit to compare to", 250),
  }))
  .handler(async ({ data }): Promise<{ ok: true; diff: SbomDiffView } | { ok: false; error: string }> => buildSbomDiff(data.relativePath, data.from, data.to));
