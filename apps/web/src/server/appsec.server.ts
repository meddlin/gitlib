import { setResponseStatus } from "@tanstack/react-start/server";
import type { AppsecSettingSource, GitLibApp } from "@gitlib/core";
import { syncAppsecBackground } from "./appsec-scan.server";
import { getApp } from "./gitlib.server";

/** What the browser needs to know about the appsec switch. */
export interface AppsecSettingsView {
  /** The switch. Off means no appsec anywhere, except this switch on the Settings page. */
  enabled: boolean;
  /** Where the value came from; "default" means it was never set. */
  source: AppsecSettingSource;
  /** GITLIB_APPSEC_ENABLED sets it, so the Settings page shows it locked. */
  fromEnv: boolean;
}

export function buildAppsecView(app: GitLibApp = getApp()): AppsecSettingsView {
  const { enabled, source, enabledFromEnv } = app.config.appsec;
  return { enabled, source, fromEnv: enabledFromEnv };
}

/** Turns appsec on or off in the running server, starting or stopping the scan schedule with it. */
export function applyAppsecEnabled(enabled: boolean, app: GitLibApp = getApp()): AppsecSettingsView {
  app.setAppsecEnabled(enabled);
  syncAppsecBackground(app);
  return buildAppsecView(app);
}

/**
 * For server functions that only exist while appsec is on: with it off they answer 404, as an absent route would.
 * Plain HTTP routes return their own 404 response instead, as `chat.server.ts` does for AI.
 */
export function requireAppsec(app: GitLibApp = getApp()): void {
  if (app.config.appsec.enabled) return;
  try {
    setResponseStatus(404);
  } catch {
    // Called outside a request (a test): the error below still refuses.
  }
  throw new Error("Not found.");
}
