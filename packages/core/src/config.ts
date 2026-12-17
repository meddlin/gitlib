import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { GitLibError } from "./errors.js";
import { expandUser, resolvePath } from "./fsutil.js";
import { defaultCloneDirectory, readCloneDirectory } from "./clone-directory.js";
import { readAiSettings } from "./ai-settings.js";
import { readAppsecSettings } from "./appsec-settings.js";
import { hostFor, readOllamaConnection } from "./ollama-connection.js";
import type { SavedSwitch } from "./saved-switch.js";

export const DEFAULT_ROOTS = ["~/git"] as const;
export const DEFAULT_VSCODE_COMMAND = ["code", "--new-window"] as const;
export const DEFAULT_IGNORE_DIRS = [
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "venv",
  "env",
  "obj",
  "bin",
  "lib",
  "include",
  ".pytest_cache",
] as const;

export const DEFAULT_SEARCH_HOST = "http://127.0.0.1:7700";
export const DEFAULT_SEARCH_INDEX = "gitlib_repos";

export const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";
/** Ollama's own default is 4,096 on a card under 24 GiB; this is a small step up that still fits 12 GB with an 8B model. */
export const DEFAULT_OLLAMA_NUM_CTX = 8192;
export const MIN_OLLAMA_NUM_CTX = 512;
export const MAX_OLLAMA_NUM_CTX = 262_144;

/** "local" is Ollama on this machine; "server" is one at another address. */
export type OllamaConnectionMode = "local" | "server";

export class ConfigError extends GitLibError {}

export type Env = Readonly<Record<string, string | undefined>>;

/** Where to find the Meilisearch server that backs full-text search. */
export interface SearchConfig {
  /** When false, Meilisearch is never contacted and search uses plain substring matching. */
  enabled: boolean;
  host: string;
  apiKey: string | null;
  indexName: string;
}

/** Where a main switch (AI, appsec) got its value: the environment, the Settings page, config.toml, or nowhere (off). */
export type SwitchSource = "env" | "settings" | "config" | "default";

/** Where the AI main switch got its value: the environment, the Settings page, config.toml, or nowhere (off). */
export type AiSettingSource = SwitchSource;

/** The AI features as a whole. */
export interface AiConfig {
  /**
   * The main switch. When false gitlib shows no AI anywhere: no Ask panel, no chat route, no Ollama settings, no
   * Dependabot notes, and no Ollama client is created. Off by default.
   */
  enabled: boolean;
  /** Where `enabled` came from; "default" means no AI setting exists anywhere yet. */
  source: AiSettingSource;
  /** True when GITLIB_AI_ENABLED sets the switch, which the Settings page cannot override. */
  enabledFromEnv: boolean;
}

/** Where the appsec switch got its value: the environment, the Settings page, config.toml, or nowhere (off). */
export type AppsecSettingSource = SwitchSource;

/** Application security as a whole. It works like the AI main switch and is independent of it. */
export interface AppsecConfig {
  /**
   * The switch. When false gitlib shows and runs nothing appsec: no Security page, nav entry or repository tab, no
   * appsec server functions or CLI commands besides `gitlib appsec status`. Appsec data, once it exists, stays in the
   * database. Off by default.
   */
  enabled: boolean;
  /** Where `enabled` came from; "default" means no appsec setting exists anywhere yet. */
  source: AppsecSettingSource;
  /** True when GITLIB_APPSEC_ENABLED sets the switch, which the Settings page cannot override. */
  enabledFromEnv: boolean;
}

/** Where to find the Ollama server that answers chat questions. */
export interface OllamaConfig {
  /** When false, Ollama is never contacted and the chat panel says it is turned off. Only used when `ai.enabled`. */
  enabled: boolean;
  host: string;
  /** "local" when `host` is this machine's own Ollama, "server" otherwise. */
  mode: OllamaConnectionMode;
  /** True when GITLIB_OLLAMA_HOST sets the host, which the Settings page cannot override. */
  hostFromEnv: boolean;
  /** Model used when the client does not pick one; null means the first model the server lists. */
  model: string | null;
  /**
   * Context window requested on every call. It is one value for every caller on purpose: Ollama reloads a
   * model when this changes between requests, which on one GPU costs seconds each time.
   */
  numCtx: number;
}

export interface AppConfig {
  appHome: string;
  configPath: string;
  dbPath: string;
  /** gitlib's own planning data; kept apart from `dbPath` because it cannot be rebuilt by rescanning. */
  planningDbPath: string;
  /**
   * Where appsec keeps its facts. Core only names the file (backups include it whenever it exists) and never opens
   * it: `@gitlib/appsec` opens it, and only while `appsec.enabled` is on. It does not exist until appsec first
   * stores something.
   */
  appsecDbPath: string;
  roots: string[];
  /** Where "Clone locally" puts repositories; chosen on the Settings page, `~/git` until then. */
  cloneDir: string;
  vscodeCommand: string[];
  ignoreDirs: ReadonlySet<string>;
  search: SearchConfig;
  ai: AiConfig;
  appsec: AppsecConfig;
  ollama: OllamaConfig;
}

/** appsec's database file in the app home. Named here so backups can include it without core importing appsec. */
export const APPSEC_DATABASE_FILE = "appsec.db";

/**
 * appsec's secret-hashing key, in its own folder of the app home: in Docker that folder is the appsec-key volume, which
 * the scan runner mounts read-only. Named here so backups can include it without core importing appsec, which writes
 * it. See docs/runbook.md, "Secret scanning".
 */
export const APPSEC_SECRET_KEY_FILE = "appsec-key/secret-hash.key";

/**
 * The mode for a file that only its owner may read (a key), in `dir`: 0600, or 0640 when the folder has the setgid
 * bit. Such a folder was made to share its files with its group, as the appsec-key volume shares the key with the scan
 * runner's group (docs/runbook.md, "Secret scanning"); the group's members are then the only other readers.
 */
export function privateFileMode(dir: string): number {
  try {
    return (fs.statSync(dir).mode & 0o2000) !== 0 ? 0o640 : 0o600;
  } catch {
    return 0o600;
  }
}

export function getAppHome(env: Env = process.env): string {
  const configured = env["GITLIB_HOME"];
  if (configured) return path.resolve(expandUser(configured));
  return path.join(os.homedir(), ".git-library");
}

function tomlList(values: readonly string[]): string {
  return values.map((value) => `  "${value}",`).join("\n");
}

function defaultConfigText(): string {
  return [
    "roots = [",
    tomlList(DEFAULT_ROOTS),
    "]",
    "",
    "vscode_command = [",
    tomlList(DEFAULT_VSCODE_COMMAND),
    "]",
    "",
    "ignore_dirs = [",
    tomlList(DEFAULT_IGNORE_DIRS),
    "]",
    "",
  ].join("\n");
}

function writeDefaultConfig(configPath: string): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, defaultConfigText(), "utf-8");
}

function normalizeRoot(value: string, configPath: string): string {
  let target = expandUser(value);
  if (!path.isAbsolute(target)) target = path.resolve(path.dirname(configPath), target);
  return resolvePath(target);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function loadSearchConfig(raw: unknown, env: Env, configPath: string): SearchConfig {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    throw new ConfigError(`Config key 'search' must be a table in ${configPath}`);
  }
  const table = (raw ?? {}) as Record<string, unknown>;

  const string = (key: string): string | undefined => {
    const value = table[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      throw new ConfigError(`Config key 'search.${key}' must be a string in ${configPath}`);
    }
    return value;
  };

  const enabled = table["enabled"] ?? true;
  if (typeof enabled !== "boolean") {
    throw new ConfigError(`Config key 'search.enabled' must be true or false in ${configPath}`);
  }

  const host = (env["GITLIB_MEILI_HOST"] || string("host") || DEFAULT_SEARCH_HOST).trim();
  const apiKey = (env["GITLIB_MEILI_API_KEY"] || string("api_key") || "").trim();
  const indexName = (string("index") || DEFAULT_SEARCH_INDEX).trim();

  return { enabled, host, apiKey: apiKey || null, indexName };
}

/** Reads a yes/no environment variable; blank means unset. */
function envBoolean(env: Env, name: string): boolean | undefined {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return undefined;
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw new ConfigError(`${name} must be true or false, not "${env[name]}".`);
}

/** One on/off value for a whole capability (AI, appsec), and where it came from. */
interface MainSwitch {
  enabled: boolean;
  source: SwitchSource;
  enabledFromEnv: boolean;
}

/** Where a main switch is set, apart from the Settings page's file. */
interface MainSwitchSpec {
  /** The config.toml table whose `enabled` key holds it, e.g. "ai" for `[ai] enabled`. */
  table: string;
  /** The environment variable that sets it and locks the Settings page's toggle. */
  envVar: string;
  /** What the Settings page saved, or null. */
  readSaved: (appHome: string) => SavedSwitch | null;
}

/**
 * Reads a main switch. Precedence follows the Ollama host: the environment, then what the Settings page saved, then
 * config.toml, then off.
 */
function loadMainSwitch(spec: MainSwitchSpec, raw: unknown, env: Env, configPath: string, appHome: string): MainSwitch {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    throw new ConfigError(`Config key '${spec.table}' must be a table in ${configPath}`);
  }
  const fromFile = (raw as Record<string, unknown> | undefined)?.["enabled"];
  if (fromFile !== undefined && typeof fromFile !== "boolean") {
    throw new ConfigError(`Config key '${spec.table}.enabled' must be true or false in ${configPath}`);
  }

  const fromEnv = envBoolean(env, spec.envVar);
  if (fromEnv !== undefined) return { enabled: fromEnv, source: "env", enabledFromEnv: true };
  const saved = spec.readSaved(appHome);
  if (saved) return { enabled: saved.enabled, source: "settings", enabledFromEnv: false };
  if (fromFile !== undefined) return { enabled: fromFile, source: "config", enabledFromEnv: false };
  return { enabled: false, source: "default", enabledFromEnv: false };
}

/** The AI main switch: GITLIB_AI_ENABLED, then the Settings page, then `[ai] enabled` in config.toml, then off. */
export function loadAiConfig(raw: unknown, env: Env, configPath: string, appHome: string): AiConfig {
  return loadMainSwitch({ table: "ai", envVar: "GITLIB_AI_ENABLED", readSaved: readAiSettings }, raw, env, configPath, appHome);
}

/**
 * The appsec switch: GITLIB_APPSEC_ENABLED, then the Settings page, then `[appsec] enabled` in config.toml, then off.
 * Independent of the AI switch.
 */
export function loadAppsecConfig(raw: unknown, env: Env, configPath: string, appHome: string): AppsecConfig {
  return loadMainSwitch(
    { table: "appsec", envVar: "GITLIB_APPSEC_ENABLED", readSaved: readAppsecSettings },
    raw,
    env,
    configPath,
    appHome,
  );
}

function loadOllamaConfig(raw: unknown, env: Env, configPath: string, appHome: string): OllamaConfig {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    throw new ConfigError(`Config key 'ollama' must be a table in ${configPath}`);
  }
  const table = (raw ?? {}) as Record<string, unknown>;

  const string = (key: string): string | undefined => {
    const value = table[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      throw new ConfigError(`Config key 'ollama.${key}' must be a string in ${configPath}`);
    }
    return value;
  };

  const enabled = table["enabled"] ?? true;
  if (typeof enabled !== "boolean") {
    throw new ConfigError(`Config key 'ollama.enabled' must be true or false in ${configPath}`);
  }

  // The host is not checked here: a typo in it should break the chat panel, not every command.
  // Precedence: the environment, then what the Settings page saved, then config.toml.
  const hostFromEnv = Boolean(env["GITLIB_OLLAMA_HOST"]?.trim());
  const saved = hostFromEnv ? null : readOllamaConnection(appHome);
  const host = (
    env["GITLIB_OLLAMA_HOST"] || (saved ? hostFor(saved) : string("host")) || DEFAULT_OLLAMA_HOST
  ).trim().replace(/\/+$/, "");
  const model = (env["GITLIB_OLLAMA_MODEL"] || string("model") || "").trim();

  const fromEnv = env["GITLIB_OLLAMA_NUM_CTX"]?.trim();
  const numCtx = fromEnv ? (/^\d+$/.test(fromEnv) ? Number(fromEnv) : NaN) : (table["num_ctx"] ?? DEFAULT_OLLAMA_NUM_CTX);
  if (
    typeof numCtx !== "number" ||
    !Number.isInteger(numCtx) ||
    numCtx < MIN_OLLAMA_NUM_CTX ||
    numCtx > MAX_OLLAMA_NUM_CTX
  ) {
    throw new ConfigError(
      `The Ollama context size must be a whole number from ${MIN_OLLAMA_NUM_CTX} to ${MAX_OLLAMA_NUM_CTX} ` +
        `(GITLIB_OLLAMA_NUM_CTX, or 'ollama.num_ctx' in ${configPath})`,
    );
  }

  return { enabled, host, mode: host === DEFAULT_OLLAMA_HOST ? "local" : "server", hostFromEnv, model: model || null, numCtx };
}

export function loadConfig(env: Env = process.env): AppConfig {
  const appHome = getAppHome(env);
  const configPath = path.join(appHome, "config.toml");
  const dbPath = path.join(appHome, "gitlib.db");
  const planningDbPath = path.join(appHome, "planning.db");
  const appsecDbPath = path.join(appHome, APPSEC_DATABASE_FILE);

  if (!fs.existsSync(configPath)) writeDefaultConfig(configPath);

  let data: Record<string, unknown>;
  try {
    data = parseToml(fs.readFileSync(configPath, "utf-8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Unable to load config at ${configPath}: ${reason}`, { cause: error });
  }

  const rootsRaw = data["roots"] ?? [...DEFAULT_ROOTS];
  const vscodeCommandRaw = data["vscode_command"] ?? [...DEFAULT_VSCODE_COMMAND];
  const ignoreDirsRaw = data["ignore_dirs"] ?? [...DEFAULT_IGNORE_DIRS];

  if (!isStringList(rootsRaw)) {
    throw new ConfigError(`Config key 'roots' must be a list of strings in ${configPath}`);
  }
  if (!isStringList(vscodeCommandRaw) || vscodeCommandRaw.length === 0) {
    throw new ConfigError(
      `Config key 'vscode_command' must be a non-empty list of strings in ${configPath}`,
    );
  }
  if (!isStringList(ignoreDirsRaw)) {
    throw new ConfigError(`Config key 'ignore_dirs' must be a list of strings in ${configPath}`);
  }

  fs.mkdirSync(appHome, { recursive: true });

  return {
    appHome,
    configPath,
    dbPath,
    planningDbPath,
    appsecDbPath,
    roots: rootsRaw.map((item) => normalizeRoot(item, configPath)),
    cloneDir: readCloneDirectory(appHome) ?? defaultCloneDirectory(),
    vscodeCommand: vscodeCommandRaw,
    ignoreDirs: new Set(ignoreDirsRaw),
    search: loadSearchConfig(data["search"], env, configPath),
    ai: loadAiConfig(data["ai"], env, configPath, appHome),
    appsec: loadAppsecConfig(data["appsec"], env, configPath, appHome),
    ollama: loadOllamaConfig(data["ollama"], env, configPath, appHome),
  };
}
