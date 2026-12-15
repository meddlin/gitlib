import { createServerFn } from "@tanstack/react-start";
import { isGitLibError } from "@gitlib/core";
import { applyAppsecEnabled, buildAppsecView, type AppsecSettingsView } from "./appsec.server";

export type { AppsecSettingsView } from "./appsec.server";

/** The appsec switch. The root route loads it, so every page knows whether to show the Security entries. */
export const getAppsecSettings = createServerFn({ method: "GET" }).handler(async (): Promise<AppsecSettingsView> => buildAppsecView());

/** Saves the switch; it applies at once, without a restart. */
export const saveAppsecSettings = createServerFn({ method: "POST" })
  .validator((input: { enabled: boolean }): { enabled: boolean } => {
    if (typeof input?.enabled !== "boolean") throw new Error("Choose on or off.");
    return { enabled: input.enabled };
  })
  .handler(
    async ({ data }): Promise<{ ok: true; view: AppsecSettingsView } | { ok: false; error: string; view: AppsecSettingsView }> => {
      try {
        return { ok: true, view: applyAppsecEnabled(data.enabled) };
      } catch (error) {
        if (isGitLibError(error)) return { ok: false, error: error.message, view: buildAppsecView() };
        throw error;
      }
    },
  );
