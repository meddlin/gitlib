import { setResponseStatus } from "@tanstack/react-start/server";
import type { AiSettingSource, GitLibApp } from "@gitlib/core";
import { syncBackground } from "./dependabot.server";
import { getApp } from "./gitlib.server";

/** What the browser needs to know about the AI main switch. */
export interface AiSettingsView {
  /** The main switch. Off means no AI anywhere, except this switch on the Settings page. */
  enabled: boolean;
  /** Where the value came from; "default" means it was never set. */
  source: AiSettingSource;
  /** GITLIB_AI_ENABLED sets it, so the Settings page shows it locked. */
  fromEnv: boolean;
}

export function buildAiView(app: GitLibApp = getApp()): AiSettingsView {
  const { enabled, source, enabledFromEnv } = app.config.ai;
  return { enabled, source, fromEnv: enabledFromEnv };
}

/** Turns AI on or off in the running server and starts or stops what runs in the background to match. */
export function applyAiEnabled(enabled: boolean, app: GitLibApp = getApp()): AiSettingsView {
  app.setAiEnabled(enabled);
  syncBackground(app);
  return buildAiView(app);
}

/**
 * For server functions that only exist while AI is on: with it off they answer 404, as an absent route would. Plain
 * HTTP routes return their own 404 response instead (see `chat.server.ts`).
 */
export function requireAi(app: GitLibApp = getApp()): void {
  if (app.config.ai.enabled) return;
  try {
    setResponseStatus(404);
  } catch {
    // Called outside a request (a test): the error below still refuses.
  }
  throw new Error("Not found.");
}
