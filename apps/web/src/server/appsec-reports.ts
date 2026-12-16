import { createServerFn } from "@tanstack/react-start";
import {
  buildCveExposure,
  buildReleaseChoices,
  buildReleaseReport,
  type CveExposureView,
  type ReleaseReportView,
  type ReleaseRepoView,
} from "./appsec-reports.server";

export type { CveExposureView, ReleaseChoiceView, ReleaseReportView, ReleaseRepoView } from "./appsec-reports.server";

// Every function here exists only while appsec is on: with it off, the builders' requireAppsec answers 404. None of
// them writes.

const text = (value: unknown, what: string, max = 500): string => {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new Error(`Choose ${what}.`);
  return value;
};

/** Question 1: which watched repos, at which commits and refs, include a package affected by this vulnerability, and since when. */
export const getCveExposure = createServerFn({ method: "GET" })
  .validator((input: { id: string }): { id: string } => ({ id: text(input?.id, "an advisory id", 100) }))
  .handler(async ({ data }): Promise<{ ok: true; exposure: CveExposureView } | { ok: false; error: string }> => buildCveExposure(data.id));

/** The watched repositories and their releases, for the release report's picker. */
export const getReleaseChoices = createServerFn({ method: "GET" }).handler(async (): Promise<ReleaseRepoView[]> => buildReleaseChoices());

/** Question 3: what gitlib knew when the release shipped, what was public then, what is known now, and what was learned since. */
export const getReleaseReport = createServerFn({ method: "GET" })
  .validator((input: { repo: string; tag: string }): { repo: string; tag: string } => ({ repo: text(input?.repo, "a repository"), tag: text(input?.tag, "a release", 250) }))
  .handler(async ({ data }): Promise<{ ok: true; report: ReleaseReportView } | { ok: false; error: string }> => buildReleaseReport(data.repo, data.tag));
