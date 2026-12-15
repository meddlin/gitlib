import path from "node:path";
import { readSavedSwitch, writeSavedSwitch } from "./saved-switch.js";

/** What the Settings page saves for application security. Only the main switch for now. */
export interface SavedAppsecSettings {
  enabled: boolean;
}

export function appsecSettingsPath(appHome: string): string {
  return path.join(appHome, "appsec-settings.json");
}

/** The saved choice, or null if none was saved or the file is unreadable (a bad file must not break startup). */
export function readAppsecSettings(appHome: string): SavedAppsecSettings | null {
  return readSavedSwitch(appsecSettingsPath(appHome));
}

export function writeAppsecSettings(appHome: string, settings: SavedAppsecSettings): void {
  writeSavedSwitch(appsecSettingsPath(appHome), settings);
}
