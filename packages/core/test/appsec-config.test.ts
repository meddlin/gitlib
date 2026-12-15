import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPSEC_DATABASE_FILE, appsecSettingsPath, createApplication, loadConfig, writeAiSettings, writeAppsecSettings } from "../src/index.js";
import { Fixture } from "./fixture.js";

let fx: Fixture;
beforeEach(() => {
  fx = new Fixture();
});
afterEach(() => fx.cleanup());

describe("appsec config precedence", () => {
  it("is off when no appsec setting exists anywhere", () => {
    fx.writeConfig();
    expect(loadConfig(fx.env()).appsec).toEqual({ enabled: false, source: "default", enabledFromEnv: false });
  });

  it("reads [appsec] enabled from config.toml", () => {
    fx.writeConfig({ appsec: true });
    expect(loadConfig(fx.env()).appsec).toEqual({ enabled: true, source: "config", enabledFromEnv: false });
    fx.writeConfig({ appsec: false });
    expect(loadConfig(fx.env()).appsec).toEqual({ enabled: false, source: "config", enabledFromEnv: false });
  });

  it("prefers the value saved from the Settings page over config.toml", () => {
    fx.writeConfig({ appsec: true });
    writeAppsecSettings(fx.appHome, { enabled: false });
    expect(loadConfig(fx.env()).appsec).toEqual({ enabled: false, source: "settings", enabledFromEnv: false });
  });

  it("prefers GITLIB_APPSEC_ENABLED over both, and marks it as set by the environment", () => {
    fx.writeConfig({ appsec: false });
    writeAppsecSettings(fx.appHome, { enabled: false });
    expect(loadConfig(fx.env({ GITLIB_APPSEC_ENABLED: "true" })).appsec).toEqual({
      enabled: true,
      source: "env",
      enabledFromEnv: true,
    });
    expect(loadConfig(fx.env({ GITLIB_APPSEC_ENABLED: " Off " })).appsec).toMatchObject({ enabled: false, source: "env" });
    expect(loadConfig(fx.env({ GITLIB_APPSEC_ENABLED: "1" })).appsec.enabled).toBe(true);
  });

  it("treats a blank GITLIB_APPSEC_ENABLED as unset, as Compose passes it", () => {
    fx.writeConfig({ appsec: true });
    expect(loadConfig(fx.env({ GITLIB_APPSEC_ENABLED: "" })).appsec.source).toBe("config");
  });

  it("rejects a GITLIB_APPSEC_ENABLED or appsec.enabled that is not true or false", () => {
    fx.writeConfig();
    expect(() => loadConfig(fx.env({ GITLIB_APPSEC_ENABLED: "maybe" }))).toThrow(/GITLIB_APPSEC_ENABLED must be true or false/);
    fs.appendFileSync(`${fx.appHome}/config.toml`, '\n[appsec]\nenabled = "yes"\n');
    expect(() => loadConfig(fx.env())).toThrow(/'appsec.enabled' must be true or false/);
  });

  it("rejects an [appsec] that is not a table", () => {
    fx.writeConfig();
    // At the top, before any [table], so it is a top-level key.
    const configPath = `${fx.appHome}/config.toml`;
    fs.writeFileSync(configPath, `appsec = true\n${fs.readFileSync(configPath, "utf-8")}`);
    expect(() => loadConfig(fx.env())).toThrow(/'appsec' must be a table/);
  });

  it("ignores a saved file it cannot read", () => {
    fx.writeConfig({ appsec: true });
    fs.writeFileSync(appsecSettingsPath(fx.appHome), "{ not json");
    expect(loadConfig(fx.env()).appsec.source).toBe("config");
  });

  it("is independent of the AI switch in every source", () => {
    fx.writeConfig({ ai: true });
    expect(loadConfig(fx.env({ GITLIB_AI_ENABLED: "true" })).appsec).toMatchObject({ enabled: false, source: "default" });
    writeAiSettings(fx.appHome, { enabled: true });
    expect(loadConfig(fx.env()).appsec).toMatchObject({ enabled: false, source: "default" });

    fx.writeConfig({ appsec: true });
    expect(loadConfig(fx.env({ GITLIB_APPSEC_ENABLED: "true" })).ai).toMatchObject({ enabled: true, source: "settings" });
    fs.rmSync(`${fx.appHome}/ai-settings.json`);
    writeAppsecSettings(fx.appHome, { enabled: true });
    expect(loadConfig(fx.env()).ai).toMatchObject({ enabled: false, source: "default" });
  });
});

describe("setAppsecEnabled", () => {
  it("applies at once and survives a restart", () => {
    fx.writeConfig();
    const app = createApplication(fx.env());
    app.setAppsecEnabled(true);
    expect(app.config.appsec).toEqual({ enabled: true, source: "settings", enabledFromEnv: false });
    expect(loadConfig(fx.env()).appsec).toMatchObject({ enabled: true, source: "settings" });

    app.setAppsecEnabled(false);
    expect(app.config.appsec.enabled).toBe(false);
    expect(createApplication(fx.env()).config.appsec).toMatchObject({ enabled: false, source: "settings" });
  });

  it("leaves the AI switch as it was", () => {
    fx.writeConfig({ ai: true });
    const app = createApplication(fx.env());
    app.setAppsecEnabled(true);
    expect(app.config.ai).toEqual({ enabled: true, source: "config", enabledFromEnv: false });
    app.setAiEnabled(false);
    expect(app.config.appsec.enabled).toBe(true);
  });

  it("refuses when GITLIB_APPSEC_ENABLED pins the switch", () => {
    fx.writeConfig();
    const app = createApplication(fx.env({ GITLIB_APPSEC_ENABLED: "false" }));
    expect(() => app.setAppsecEnabled(true)).toThrow(/GITLIB_APPSEC_ENABLED/);
    expect(fs.existsSync(appsecSettingsPath(fx.appHome))).toBe(false);
  });
});

describe("appsec.db", () => {
  it("is named in the app home, but core never creates it, whatever the switch says", () => {
    fx.writeConfig({ appsec: true });
    const app = createApplication(fx.env());
    app.refresh();
    app.setAppsecEnabled(false);
    app.setAppsecEnabled(true);
    expect(app.config.appsecDbPath).toBe(`${fx.appHome}/${APPSEC_DATABASE_FILE}`);
    expect(fs.existsSync(app.config.appsecDbPath)).toBe(false);
  });
});
