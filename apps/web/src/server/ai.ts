import { createServerFn } from "@tanstack/react-start";
import { isGitLibError } from "@gitlib/core";
import { applyAiEnabled, buildAiView, type AiSettingsView } from "./ai.server";

export type { AiSettingsView } from "./ai.server";

/** The AI main switch. The root route loads it, so every page knows whether to show the Ask button. */
export const getAiSettings = createServerFn({ method: "GET" }).handler(async (): Promise<AiSettingsView> => buildAiView());

/** Saves the main switch; it applies at once, without a restart. */
export const saveAiSettings = createServerFn({ method: "POST" })
  .validator((input: { enabled: boolean }): { enabled: boolean } => {
    if (typeof input?.enabled !== "boolean") throw new Error("Choose on or off.");
    return { enabled: input.enabled };
  })
  .handler(async ({ data }): Promise<{ ok: true; view: AiSettingsView } | { ok: false; error: string; view: AiSettingsView }> => {
    try {
      return { ok: true, view: applyAiEnabled(data.enabled) };
    } catch (error) {
      if (isGitLibError(error)) return { ok: false, error: error.message, view: buildAiView() };
      throw error;
    }
  });
