import fs from "node:fs";
import path from "node:path";

/** What the Settings page saves for the AI features. Only the main switch for now. */
export interface SavedAiSettings {
  enabled: boolean;
}

export function aiSettingsPath(appHome: string): string {
  return path.join(appHome, "ai-settings.json");
}

/** The saved choice, or null if none was saved or the file is unreadable (a bad file must not break startup). */
export function readAiSettings(appHome: string): SavedAiSettings | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(aiSettingsPath(appHome), "utf-8"));
    if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>)["enabled"] === "boolean") {
      return { enabled: (raw as { enabled: boolean }).enabled };
    }
  } catch {
    // Missing or corrupt: fall back to config.toml.
  }
  return null;
}

export function writeAiSettings(appHome: string, settings: SavedAiSettings): void {
  fs.mkdirSync(appHome, { recursive: true });
  fs.writeFileSync(aiSettingsPath(appHome), `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
}
