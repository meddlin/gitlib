import {
  AppsecExportError,
  commitSbom,
  exportScrubber,
  findingsExport,
  isFindingsFormat,
  isoTime,
  isSbomFormat,
  listWatched,
  openVexExport,
  commitChoices,
  sbomDiff,
  sbomExport,
  type CommitChoice,
  type ExportFile,
  type IdentityContext,
  type SbomDiff,
} from "@gitlib/appsec";
import { isGitLibError, type GitLibApp } from "@gitlib/core";
import { requireAppsec } from "./appsec.server";
import { identityContext } from "./appsec-watch.server";
import { getApp } from "./gitlib.server";

// What the SBOM difference and the export downloads read (E7 step 5). Side-effect free: nothing here scans or writes.
// With appsec off, the diff answers 404 through requireAppsec, and the download route answers a plain 404. Every
// download goes through the export scrubber, so no secret gitlib has found leaves in one.

export type SbomDiffView = SbomDiff;

/** The commits a repository's diff can be between: its tip and its tags, newest first. */
export type DiffChoiceView = CommitChoice;

function watchedCopy(ctx: IdentityContext, relativePath: string): string | null {
  return listWatched(ctx).find((repo) => repo.path === relativePath)?.copy ?? null;
}

/** The tip and tags of the watched repository at `relativePath`, to compare. */
export function buildDiffChoices(relativePath: string, app: GitLibApp = getApp()): DiffChoiceView[] {
  requireAppsec(app);
  const ctx = identityContext(app);
  const copy = watchedCopy(ctx, relativePath);
  if (!copy) return [];
  return commitChoices(ctx, copy);
}

/** What changed between two commits (a tag, "tip", or a scanned commit's id) of the watched repository at `relativePath`. */
export function buildSbomDiff(relativePath: string, from: string, to: string, app: GitLibApp = getApp()): { ok: true; diff: SbomDiffView } | { ok: false; error: string } {
  requireAppsec(app);
  const ctx = identityContext(app);
  const copy = watchedCopy(ctx, relativePath);
  if (!copy) return { ok: false, error: `${relativePath} is not on the watched list.` };
  try {
    return { ok: true, diff: sbomDiff(ctx, copy, from, to) };
  } catch (error) {
    if (isGitLibError(error)) return { ok: false, error: error.message };
    throw error;
  }
}

// ---- downloads ----

/** What a download asks for, from the route's query string. */
export interface ExportParams {
  /** sbom, findings or vex. */
  what: string | null;
  format: string | null;
  /** A watched repository's path. Needed for an SBOM; for findings and OpenVEX, absent means every watched repository. */
  repo: string | null;
  /** SBOM: the commit (a tag, "tip", or a scanned commit's id). */
  ref: string | null;
  /** SBOM: a base image's digest at that commit, for the image's SBOM instead of the commit's. */
  image: string | null;
  /** OpenVEX: the statements in force at this time, as recorded by then. */
  asOf: string | null;
}

export type ExportAnswer = { status: 200; file: ExportFile } | { status: 400 | 404; message: string };

const bad = (message: string): ExportAnswer => ({ status: 400, message });

/** The export `params` asks for, or why there is none. Appsec off answers 404 before anything is read. */
export function exportFor(params: ExportParams, app: GitLibApp = getApp()): ExportAnswer {
  if (!app.config.appsec.enabled) return { status: 404, message: "Not found." };
  const ctx = identityContext(app);
  let copy: string | null = null;
  if (params.repo !== null) {
    copy = watchedCopy(ctx, params.repo);
    if (!copy) return { status: 404, message: `${params.repo} is not on the watched list.` };
  }
  const scrub = exportScrubber(ctx.db, app.config.appHome);
  try {
    switch (params.what) {
      case "sbom": {
        if (!params.format || !isSbomFormat(params.format)) return bad("Choose cyclonedx or spdx.");
        if (copy === null || params.repo === null) return bad("Choose a repository.");
        const view = commitSbom(ctx, copy, params.ref ?? "tip");
        if (params.image !== null) {
          const image = view.images.find((entry) => entry.digest === params.image);
          if (!image?.sbom || !image.digest) return { status: 404, message: "gitlib has no SBOM of that base image at this commit." };
          return { status: 200, file: sbomExport(ctx.db, image.sbom.sha256, params.format, { kind: "image", image: image.image, digest: image.digest }, scrub) };
        }
        if (!view.sbom) return { status: 404, message: "That commit has no SBOM yet: it has not been scanned, or its scan failed." };
        return { status: 200, file: sbomExport(ctx.db, view.sbom.sha256, params.format, { kind: "commit", repository: params.repo, commit: view.commit }, scrub) };
      }
      case "findings": {
        if (!params.format || !isFindingsFormat(params.format)) return bad("Choose sarif, json or csv.");
        return { status: 200, file: findingsExport(ctx, { copy }, params.format, scrub) };
      }
      case "vex": {
        let asOf: string | undefined;
        if (params.asOf !== null && params.asOf !== "") {
          try {
            asOf = isoTime(params.asOf);
          } catch {
            return bad("Give the time as an ISO date, such as 2026-12-01T15:00:00Z.");
          }
        }
        return { status: 200, file: openVexExport(ctx, { copy }, scrub, asOf === undefined ? {} : { asOf }) };
      }
      default:
        return bad("Choose sbom, findings or vex.");
    }
  } catch (error) {
    if (error instanceof AppsecExportError) return { status: 404, message: error.message };
    if (isGitLibError(error)) return bad(error.message);
    throw error;
  }
}

const MAX_PARAM = 500;

/** The `/api/appsec/export` route: a file to download, or a plain-text reason. */
export function handleAppsecExport(request: Request, app: GitLibApp = getApp()): Response {
  if (!app.config.appsec.enabled) return new Response("Not Found", { status: 404 });
  const query = new URL(request.url).searchParams;
  const param = (name: string): string | null => {
    const value = query.get(name);
    return value === null || value === "" ? null : value.slice(0, MAX_PARAM);
  };
  const answer = exportFor({ what: param("what"), format: param("format"), repo: param("repo"), ref: param("ref"), image: param("image"), asOf: param("asOf") }, app);
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (answer.status !== 200) return new Response(answer.message, { status: answer.status, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
  return new Response(answer.file.text, {
    status: 200,
    headers: {
      ...headers,
      "Content-Type": answer.file.mediaType,
      "Content-Disposition": `attachment; filename="${answer.file.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
    },
  });
}
