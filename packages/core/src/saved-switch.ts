import fs from "node:fs";
import path from "node:path";

/** What the Settings page saves for a main switch (AI, appsec): just on or off. */
export interface SavedSwitch {
  enabled: boolean;
}

/** The saved choice, or null if none was saved or the file is unreadable (a bad file must not break startup). */
export function readSavedSwitch(file: string): SavedSwitch | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>)["enabled"] === "boolean") {
      return { enabled: (raw as { enabled: boolean }).enabled };
    }
  } catch {
    // Missing or corrupt: fall back to config.toml.
  }
  return null;
}

export function writeSavedSwitch(file: string, settings: SavedSwitch): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
}
