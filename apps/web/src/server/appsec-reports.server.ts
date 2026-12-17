import {
  ADVISORY_ID,
  cveExposure,
  listReleases,
  listWatched,
  releaseReport,
  type CveExposure,
  type ReleaseReport,
  type ReleaseSource,
} from "@gitlib/appsec";
import type { GitLibApp } from "@gitlib/core";
import { requireAppsec } from "./appsec.server";
import { identityContext } from "./appsec-watch.server";
import { getApp } from "./gitlib.server";

// What the CVE search and the release report pages read (E7 steps 3–4). Side-effect free: nothing here scans, syncs
// or writes. "Since when" reads the clones' git history, from their object stores. With appsec off each answers 404.

export type CveExposureView = CveExposure;

/** The CVE exposure search: `query` is any id of the vulnerability. */
export function buildCveExposure(query: string, app: GitLibApp = getApp()): { ok: true; exposure: CveExposureView } | { ok: false; error: string } {
  requireAppsec(app);
  const id = query.trim();
  if (!ADVISORY_ID.test(id)) return { ok: false, error: "Enter an advisory id, such as CVE-2021-23337 or GHSA-35jh-r3h4-6jhm." };
  return { ok: true, exposure: cveExposure(identityContext(app), id) };
}

export interface ReleaseChoiceView {
  tag: string;
  commit: string | null;
  shippedAt: string;
  source: ReleaseSource;
  approximate: boolean;
}

export interface ReleaseRepoView {
  copy: string;
  path: string;
  canScan: boolean;
  releases: ReleaseChoiceView[];
}

/** The watched repositories and their releases, newest ship time first, for choosing a release to report on. */
export function buildReleaseChoices(app: GitLibApp = getApp()): ReleaseRepoView[] {
  requireAppsec(app);
  const ctx = identityContext(app);
  return listWatched(ctx).map((repo) => ({
    copy: repo.copy,
    path: repo.path,
    canScan: repo.canScan,
    releases: listReleases(ctx.db, repo.copy).map((release) => ({
      tag: release.tag,
      commit: release.commit,
      shippedAt: release.shippedAt,
      source: release.source,
      approximate: release.approximate,
    })),
  }));
}

export type ReleaseReportView = ReleaseReport;

/** The report on release `tag` of the watched repository at `relativePath`, or why there is none. */
export function buildReleaseReport(relativePath: string, tag: string, app: GitLibApp = getApp()): { ok: true; report: ReleaseReportView } | { ok: false; error: string } {
  requireAppsec(app);
  const ctx = identityContext(app);
  const repo = listWatched(ctx).find((item) => item.path === relativePath);
  if (!repo) return { ok: false, error: `${relativePath} is not on the watched list.` };
  const report = releaseReport(ctx, repo.copy, tag);
  if (!report) return { ok: false, error: `gitlib has no release ${tag} of ${relativePath}. Releases are the tags it has seen in the clone.` };
  return { ok: true, report };
}
