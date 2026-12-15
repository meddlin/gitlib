import { createServerFn } from "@tanstack/react-start";
import { isGitLibError } from "@gitlib/core";
import { requireAppsec } from "./appsec.server";
import { buildWatchedView, syncFromWeb, unwatchFromWeb, watchFromWeb, type WatchedListView, type WatchOutcome } from "./appsec-watch.server";

export type { WatchedListView, WatchedRepoView, WatchOutcome } from "./appsec-watch.server";

// Every function here exists only while appsec is on: with it off, requireAppsec answers 404.

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

async function attempt<T>(work: () => Promise<T> | T): Promise<Result<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    if (isGitLibError(error)) return { ok: false, error: error.message };
    throw error;
  }
}

/** The watched list as recorded, for the Security page and the bulk add dialog. */
export const getWatchedRepos = createServerFn({ method: "GET" }).handler(async (): Promise<WatchedListView> => {
  requireAppsec();
  return buildWatchedView();
});

/** Bulk add from the repository list: watches each repo (by path) and records its identities. */
export const watchRepositories = createServerFn({ method: "POST" })
  .validator((input: { paths: string[] }): { paths: string[] } => {
    const paths = input?.paths;
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 500 || !paths.every((path) => typeof path === "string" && path !== "")) {
      throw new Error("Choose the repositories to watch.");
    }
    return { paths };
  })
  .handler(async ({ data }): Promise<Result<WatchOutcome>> => {
    requireAppsec();
    return attempt(() => watchFromWeb(data.paths));
  });

export const unwatchRepository = createServerFn({ method: "POST" })
  .validator((input: { copy: string }): { copy: string } => {
    if (typeof input?.copy !== "string" || !input.copy.startsWith("local:")) throw new Error("Choose a watched repository.");
    return { copy: input.copy };
  })
  .handler(async ({ data }): Promise<Result<{ view: WatchedListView }>> => {
    requireAppsec();
    return attempt(() => ({ view: unwatchFromWeb(data.copy) }));
  });

/** Sync now: follows moved clones and records every watched repo's lineage, copies, refs and releases. */
export const syncWatchedRepos = createServerFn({ method: "POST" }).handler(async (): Promise<Result<{ view: WatchedListView }>> => {
  requireAppsec();
  return attempt(async () => ({ view: await syncFromWeb() }));
});
