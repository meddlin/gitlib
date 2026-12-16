import { useEffect, useSyncExternalStore } from "react";

/**
 * Colour schemes selectable on the Settings page. The palettes themselves live in
 * styles.css, keyed by `[data-scheme="<id>"]`; `mode` says whether the scheme is
 * built on the light or the dark neutral palette (it drives the `dark` class).
 */
export const THEMES = [
  { id: "system", label: "System", description: "Follow your operating system's light or dark setting.", mode: "system" },
  { id: "light", label: "Light", description: "Clean and bright.", mode: "light" },
  { id: "dark", label: "Dark", description: "Easy on the eyes in low light.", mode: "dark" },
  { id: "ocean", label: "Ocean", description: "Deep blue-tinted dark scheme.", mode: "dark" },
  { id: "forest", label: "Forest", description: "Green-tinted dark scheme.", mode: "dark" },
  { id: "sunset", label: "Sunset", description: "Warm amber-tinted light scheme.", mode: "light" },
  { id: "orchid", label: "Orchid", description: "Soft violet-tinted light scheme.", mode: "light" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

export const DEFAULT_THEME: ThemeId = "system";

/**
 * The default light and dark page backgrounds (--background in styles.css) as hex, for the `theme-color` the
 * server renders before any script runs. Browsers tint their chrome with it, and an installed app its title bar.
 */
export const THEME_COLORS = { light: "#f9fafb", dark: "#0a0d14" } as const;
export const THEME_STORAGE_KEY = "gitlib-theme";

const THEME_CHANGE_EVENT = "gitlib-theme-change";

export function isThemeId(value: unknown): value is ThemeId {
  return THEMES.some((theme) => theme.id === value);
}

/**
 * Runs inline in <head> before first paint so the saved scheme applies without a
 * flash. Self-contained (it is serialised into the page), so it duplicates the
 * small id -> mode table instead of importing it.
 */
export const THEME_SCRIPT = `(function(){var modes=${JSON.stringify(
  Object.fromEntries(THEMES.map((theme) => [theme.id, theme.mode])),
)};var id;try{id=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)})}catch(e){}if(!modes[id])id=${JSON.stringify(DEFAULT_THEME)};var mode=modes[id];var dark=mode==="system"?matchMedia("(prefers-color-scheme: dark)").matches:mode==="dark";var root=document.documentElement;root.dataset.scheme=id;root.classList.toggle("dark",dark)})()`;

export function readStoredTheme(): ThemeId {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeId(stored)) return stored;
  } catch {
    // Storage can be unavailable (private mode, blocked cookies); fall back to the default.
  }
  return DEFAULT_THEME;
}

/** Apply a scheme to the document without persisting it. */
export function applyTheme(id: ThemeId): void {
  const mode = THEMES.find((theme) => theme.id === id)?.mode ?? "system";
  const dark = mode === "system" ? matchMedia("(prefers-color-scheme: dark)").matches : mode === "dark";
  const root = document.documentElement;
  root.dataset.scheme = id;
  root.classList.toggle("dark", dark);
}

export function setTheme(id: ThemeId): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, id);
  } catch {
    // Not persisted, but still applies for this page view.
  }
  applyTheme(id);
  window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(THEME_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onChange); // another tab changed it
  return () => {
    window.removeEventListener(THEME_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** Current scheme id (the default during SSR) and a setter that persists it. */
export function useTheme(): [ThemeId, (id: ThemeId) => void] {
  const theme = useSyncExternalStore(subscribe, readStoredTheme, () => DEFAULT_THEME);
  return [theme, setTheme];
}

/** `color` (any CSS colour, oklch included) as #rrggbb, which every browser takes for `theme-color`. */
function toHex(color: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return color;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Points `theme-color` at the page's actual background, so the browser's chrome (and an installed app's title
 * bar) matches the chosen scheme rather than only the light/dark defaults. It adds one `theme-color` without a
 * media query ahead of the two the server renders, and browsers use the first that applies.
 */
export function syncThemeColor(): void {
  const color = toHex(getComputedStyle(document.body).backgroundColor);
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.insertBefore(meta, document.head.querySelector('meta[name="theme-color"]'));
  }
  meta.content = color;
}

/**
 * Keeps the document in step with the stored scheme after load: follows the OS
 * setting while on "system", and picks up changes made in another tab.
 */
export function useThemeSync(): void {
  useEffect(() => {
    const query = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      applyTheme(readStoredTheme());
      syncThemeColor();
    };
    syncThemeColor();
    query.addEventListener("change", sync);
    window.addEventListener("storage", sync);
    window.addEventListener(THEME_CHANGE_EVENT, syncThemeColor); // chosen on the Settings page
    return () => {
      query.removeEventListener("change", sync);
      window.removeEventListener("storage", sync);
      window.removeEventListener(THEME_CHANGE_EVENT, syncThemeColor);
    };
  }, []);
}
