import { createServerFn } from "@tanstack/react-start";
import type { GitHubUsageView } from "#/lib/github-usage";
import { refreshUsage, usageView } from "./github-usage.server";

/** The last scan's result, kept in this server's memory; cheap. */
export const getGitHubUsage = createServerFn({ method: "GET" }).handler(async (): Promise<GitHubUsageView> => usageView());

/** Asks GitHub about every owned repository now (a few hundred requests), or joins the scan already running. */
export const scanGitHubUsageNow = createServerFn({ method: "POST" }).handler(async (): Promise<GitHubUsageView> => refreshUsage());
