import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aiSettingsPath, createApplication, loadConfig, OllamaBackend, writeAiSettings } from "../src/index.js";
import { Fixture } from "./fixture.js";

let fx: Fixture;
beforeEach(() => {
  fx = new Fixture();
});
afterEach(() => fx.cleanup());

describe("ai config precedence", () => {
  it("is off when no AI setting exists anywhere", () => {
    fx.writeConfig();
    expect(loadConfig(fx.env()).ai).toEqual({ enabled: false, source: "default", enabledFromEnv: false });
  });

  it("reads [ai] enabled from config.toml", () => {
    fx.writeConfig({ ai: true });
    expect(loadConfig(fx.env()).ai).toEqual({ enabled: true, source: "config", enabledFromEnv: false });
  });

  it("prefers the value saved from the Settings page over config.toml", () => {
    fx.writeConfig({ ai: true });
    writeAiSettings(fx.appHome, { enabled: false });
    expect(loadConfig(fx.env()).ai).toEqual({ enabled: false, source: "settings", enabledFromEnv: false });
  });

  it("prefers GITLIB_AI_ENABLED over both, and marks it as set by the environment", () => {
    fx.writeConfig({ ai: false });
    writeAiSettings(fx.appHome, { enabled: false });
    expect(loadConfig(fx.env({ GITLIB_AI_ENABLED: "true" })).ai).toEqual({ enabled: true, source: "env", enabledFromEnv: true });
    expect(loadConfig(fx.env({ GITLIB_AI_ENABLED: " Off " })).ai).toMatchObject({ enabled: false, source: "env" });
    expect(loadConfig(fx.env({ GITLIB_AI_ENABLED: "1" })).ai.enabled).toBe(true);
  });

  it("treats a blank GITLIB_AI_ENABLED as unset, as Compose passes it", () => {
    fx.writeConfig({ ai: true });
    expect(loadConfig(fx.env({ GITLIB_AI_ENABLED: "" })).ai.source).toBe("config");
  });

  it("rejects a GITLIB_AI_ENABLED or ai.enabled that is not true or false", () => {
    fx.writeConfig();
    expect(() => loadConfig(fx.env({ GITLIB_AI_ENABLED: "maybe" }))).toThrow(/GITLIB_AI_ENABLED must be true or false/);
    fs.appendFileSync(`${fx.appHome}/config.toml`, '\n[ai]\nenabled = "yes"\n');
    expect(() => loadConfig(fx.env())).toThrow(/'ai.enabled' must be true or false/);
  });

  it("ignores a saved file it cannot read", () => {
    fx.writeConfig({ ai: true });
    fs.writeFileSync(aiSettingsPath(fx.appHome), "{ not json");
    expect(loadConfig(fx.env()).ai.source).toBe("config");
  });
});

describe("setAiEnabled", () => {
  it("creates no Ollama client while AI is off, even with ollama.enabled", () => {
    fx.writeConfig({ ollama: ["enabled = true"] });
    const app = createApplication(fx.env());
    expect(app.chat).toBeNull();
    // An injected backend (tests) is hidden as well.
    const fake = { label: "fake", numCtx: 1, chat: async function* () {}, listModels: async () => [] };
    expect(createApplication(fx.env(), undefined, undefined, fake).chat).toBeNull();
  });

  it("applies at once and survives a restart", () => {
    fx.writeConfig();
    const app = createApplication(fx.env());
    app.setAiEnabled(true);
    expect(app.config.ai).toEqual({ enabled: true, source: "settings", enabledFromEnv: false });
    expect(app.chat).toBeInstanceOf(OllamaBackend);
    expect(loadConfig(fx.env()).ai).toMatchObject({ enabled: true, source: "settings" });

    app.setAiEnabled(false);
    expect(app.chat).toBeNull();
    expect(createApplication(fx.env()).chat).toBeNull();
  });

  it("keeps ollama.enabled = false working when AI is on", () => {
    fx.writeConfig({ ai: true, ollama: ["enabled = false"] });
    const app = createApplication(fx.env());
    expect(app.chat).toBeNull();
    app.setAiEnabled(true);
    expect(app.chat).toBeNull();
  });

  it("refuses when GITLIB_AI_ENABLED pins the switch", () => {
    fx.writeConfig();
    const app = createApplication(fx.env({ GITLIB_AI_ENABLED: "false" }));
    expect(() => app.setAiEnabled(true)).toThrow(/GITLIB_AI_ENABLED/);
    expect(fs.existsSync(aiSettingsPath(fx.appHome))).toBe(false);
  });
});
