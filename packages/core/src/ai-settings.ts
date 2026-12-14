import path from "node:path";
import { readSavedSwitch, writeSavedSwitch } from "./saved-switch.js";

/** What the Settings page saves for the AI features. Only the main switch for now. */
export interface SavedAiSettings {
  enabled: boolean;
}

export function aiSettingsPath(appHome: string): string {
  return path.join(appHome, "ai-settings.json");
}

/** The saved choice, or null if none was saved or the file is unreadable (a bad file must not break startup). */
export function readAiSettings(appHome: string): SavedAiSettings | null {
  return readSavedSwitch(aiSettingsPath(appHome));
}

export function writeAiSettings(appHome: string, settings: SavedAiSettings): void {
  writeSavedSwitch(aiSettingsPath(appHome), settings);
}
