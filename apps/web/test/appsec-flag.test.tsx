import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApplication, type GitLibApp } from "@gitlib/core";
import type { RepoView } from "../src/server/repos";

// One test walks every appsec surface that exists today with the switch off and checks that each is gone, then turns
// it on in the running app (as the Settings page does) and checks that each is back, without touching AI.

// The Security page's loader asks the server for the switch; here that call reads the test's app directly.
const server = vi.hoisted(() => ({ app: null as GitLibApp | null }));
vi.mock("../src/server/appsec", async () => {
  const { buildAppsecView } = await import("../src/server/appsec.server");
  return {
    getAppsecSettings: async () => buildAppsecView(server.app!),
    saveAppsecSettings: async () => {
      throw new Error("Not used here.");
    },
  };
});

const { Route: RootRoute } = await import("../src/routes/__root");
const { Route: SettingsRoute } = await import("../src/routes/settings");
const { Route: SecurityRoute } = await import("../src/routes/security");
const { Route: RepoRoute } = await import("../src/routes/repos.$");
const { applyAppsecEnabled, buildAppsecView, requireAppsec } = await import("../src/server/appsec.server");
const { applyAiEnabled, buildAiView } = await import("../src/server/ai.server");

const REPO: RepoView = {
  id: 1,
  name: "gitlib",
  relativePath: "gitlib",
  absolutePath: "/git/gitlib",
  description: "",
  hasNotes: false,
  isWorktree: false,
  isFavorite: false,
  lastScannedAt: null,
  technologies: [],
};

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-appsec-flag-")));
});
afterEach(() => {
  server.app = null;
  fs.rmSync(base, { recursive: true, force: true });
});

/** An app with no appsec or AI setting anywhere, so both are off. */
function makeApp(env: Record<string, string> = {}): GitLibApp {
  const home = path.join(base, "home");
  fs.mkdirSync(path.join(base, "git"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `roots = ["${path.join(base, "git")}"]\n\n[search]\nenabled = false\n`);
  const app = createApplication({ GITLIB_HOME: home, ...env }, undefined, null, null, null);
  server.app = app;
  return app;
}

/** Renders the real root layout around the real Settings, Security and repository pages, at `url`. */
async function render(app: GitLibApp, url: string): Promise<string> {
  const switches = { ai: buildAiView(app), appsec: buildAppsecView(app) };
  const root = createRootRoute({ loader: () => switches, component: RootRoute.options.component as ComponentType });
  const page = (route: { options: { component?: unknown } }) => route.options.component as ComponentType;
  const settings = createRoute({ getParentRoute: () => root, path: "/settings", component: page(SettingsRoute) });
  const security = createRoute({
    getParentRoute: () => root,
    path: "/security",
    loader: SecurityRoute.options.loader as never,
    component: page(SecurityRoute),
  });
  const repo = createRoute({
    getParentRoute: () => root,
    path: "/repos/$",
    loader: () => REPO,
    validateSearch: RepoRoute.options.validateSearch as never,
    component: page(RepoRoute),
  });
  const router = createRouter({
    routeTree: root.addChildren([settings, security, repo]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  return renderToString(createElement(RouterProvider, { router }));
}

const SECURITY_PAGE = "Security scanning isn&#x27;t built yet. This page";
const SECURITY_TAB = "Security scanning isn&#x27;t built yet. This tab";
const NAV_LINK = 'href="/security"';
const RUNNER_STATUS = 'id="scan-runner-label"';

describe("appsec switch", () => {
  it("is off by default, and with it off every appsec surface is gone", async () => {
    const app = makeApp();
    expect(buildAppsecView(app)).toEqual({ enabled: false, source: "default", fromEnv: false });

    // Appsec server functions refuse with a 404.
    expect(() => requireAppsec(app)).toThrow("Not found.");

    // Settings shows the switch, off, and the nav bar has no Security link.
    const settings = await render(app, "/settings");
    expect(settings).toContain("Turn on application security");
    expect(settings).toMatch(/role="switch" aria-checked="false" aria-labelledby="appsec-enabled-label"/);
    expect(settings).not.toContain(NAV_LINK);
    // No scan runner status either: with appsec off nothing is sent to the runner.
    expect(settings).not.toContain(RUNNER_STATUS);

    // /security is not found, like any address gitlib doesn't have.
    const page = await render(app, "/security");
    expect(page).not.toContain(SECURITY_PAGE);
    expect(page).toContain("Not Found");

    // The repository page has no Security tab, and a link straight to it lands on Overview.
    const repo = await render(app, "/repos/gitlib?tab=security");
    expect(repo).not.toMatch(/>Security</);
    expect(repo).not.toContain(SECURITY_TAB);
    expect(repo).toMatch(/aria-selected="true"[^>]*>Overview</);
  });

  it("brings every surface back when turned on in the running app, and takes them away again when turned off", async () => {
    const app = makeApp();

    const on = applyAppsecEnabled(true, app);
    expect(on).toEqual({ enabled: true, source: "settings", fromEnv: false });
    expect(() => requireAppsec(app)).not.toThrow();

    const settings = await render(app, "/settings");
    expect(settings).toContain(NAV_LINK);
    expect(settings).toMatch(/role="switch" aria-checked="true" aria-labelledby="appsec-enabled-label"/);
    // The scan runner's status shows under the switch, checked once the page is in the browser.
    expect(settings).toContain(RUNNER_STATUS);
    expect(settings).toContain("Checking whether the scan runner answers");
    // AI is untouched: still off, so still no Ask button.
    expect(app.config.ai.enabled).toBe(false);
    expect(settings).not.toMatch(/>Ask</);

    const page = await render(app, "/security");
    expect(page).toContain(">Security</h1>");
    expect(page).toContain(SECURITY_PAGE);

    const repo = await render(app, "/repos/gitlib?tab=security");
    expect(repo).toMatch(/aria-selected="true"[^>]*>(<svg[^]*?<\/svg>)?Security</);
    expect(repo).toContain(SECURITY_TAB);

    const off = applyAppsecEnabled(false, app);
    expect(off.enabled).toBe(false);
    expect(() => requireAppsec(app)).toThrow("Not found.");
    const settingsOff = await render(app, "/settings");
    expect(settingsOff).not.toContain(NAV_LINK);
    expect(settingsOff).not.toContain(RUNNER_STATUS);
    expect(await render(app, "/security")).not.toContain(SECURITY_PAGE);
    expect(await render(app, "/repos/gitlib?tab=security")).not.toContain(SECURITY_TAB);
  });

  it("is independent of the AI switch", async () => {
    const app = makeApp();
    applyAiEnabled(true, app);
    expect(buildAppsecView(app).enabled).toBe(false);
    const settings = await render(app, "/settings");
    expect(settings).toMatch(/>Ask</);
    expect(settings).not.toContain(NAV_LINK);
  });

  it("shows the switch locked when GITLIB_APPSEC_ENABLED sets it", async () => {
    const app = makeApp({ GITLIB_APPSEC_ENABLED: "false" });
    const html = await render(app, "/settings");
    expect(html).toContain("GITLIB_APPSEC_ENABLED is set to false");
    expect(html).toMatch(/role="switch"[^>]*aria-labelledby="appsec-enabled-label"[^>]*disabled=""/);
    // The AI switch is not locked by it.
    expect(html).not.toMatch(/role="switch"[^>]*aria-labelledby="ai-enabled-label"[^>]*disabled=""/);
  });
});
