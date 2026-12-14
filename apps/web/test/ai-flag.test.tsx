import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createApplication,
  explanationFingerprint,
  type ChatBackend,
  type ChatEvent,
  type DependabotBackend,
  type GitLibApp,
  type OwnerPulls,
  parsePullRequest,
} from "@gitlib/core";
import { Route as RootRoute } from "../src/routes/__root";
import { Route as SettingsRoute } from "../src/routes/settings";
import { applyAiEnabled, buildAiView, requireAi, type AiSettingsView } from "../src/server/ai.server";
import { handleChat } from "../src/server/chat.server";
import { buildView, ensureBackground, stopBackground } from "../src/server/dependabot.server";

// One test walks every AI surface that exists today with the main switch off and checks that each is gone, then turns
// it on in the running app (as the Settings page does) and checks that each is back. See docs/ai-agent-handoff.md,
// "Feature flag".

class FakeChat implements ChatBackend {
  readonly label = "fake-ollama";
  readonly numCtx = 8192;
  async listModels(): Promise<string[]> {
    return ["qwen3:8b"];
  }
  async *chat(): AsyncGenerator<ChatEvent> {
    yield { type: "delta", text: "A note." };
    yield { type: "done", promptTokens: null, replyTokens: null, doneReason: "stop" };
  }
}

const node = {
  number: 2,
  title: "bump thing",
  url: "https://github.com/meddlin/gitlib/pull/2",
  headRefName: "dependabot/npm_and_yarn/thing-1.0.1",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BEHIND",
  reviewDecision: null,
  author: { login: "dependabot" },
  repository: { nameWithOwner: "meddlin/gitlib" },
  labels: { nodes: [{ name: "dependencies" }] },
  commits: { totalCount: 1, nodes: [{ commit: { message: "bump", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
};

const github: DependabotBackend = {
  label: "fake",
  async fetchOwner(owner: string): Promise<OwnerPulls> {
    return { owner, prs: [parsePullRequest(node)!], truncated: false, unreachable: [], warnings: [], rateLimit: null };
  },
};

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitlib-ai-flag-")));
  stopBackground();
});
afterEach(() => {
  stopBackground();
  fs.rmSync(base, { recursive: true, force: true });
});

/** An app with no AI setting anywhere (so AI is off), a starred GitHub clone, one checked PR and a note saved for it. */
async function makeApp(chat: ChatBackend | undefined = new FakeChat()): Promise<GitLibApp> {
  const home = path.join(base, "home");
  const clone = path.join(base, "git", "gitlib");
  fs.mkdirSync(clone, { recursive: true });
  execFileSync("git", ["init", "-q", clone]);
  execFileSync("git", ["-C", clone, "remote", "add", "origin", "https://github.com/meddlin/gitlib.git"]);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "config.toml"), `roots = ["${path.join(base, "git")}"]\n\n[search]\nenabled = false\n`);
  const app = createApplication({ GITLIB_HOME: home }, undefined, null, chat, github);
  app.refresh();
  app.saveRepositoryFavorite("gitlib", true);
  const run = await app.runDependabotCheck({ trigger: "web" });
  // A note written while AI was on, earlier: it must not show while AI is off.
  const finding = run.report.items[0]!;
  app.dependabotStore.saveExplanation({
    repo: "meddlin/gitlib",
    number: 2,
    fingerprint: explanationFingerprint(finding),
    model: "qwen3:8b",
    text: "Saved note.",
    createdAt: new Date().toISOString(),
  });
  return app;
}

const chatRequest = () =>
  new Request("http://gitlib.test/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });

/** Renders the real root layout (nav bar, chat panel) around the real Settings page, with the given main switch. */
async function renderSettings(ai: AiSettingsView): Promise<string> {
  // Appsec is a separate switch, left off here (see appsec-flag.test.tsx).
  const appsec = { enabled: false, source: "default", fromEnv: false } as const;
  const root = createRootRoute({ loader: () => ({ ai, appsec }), component: RootRoute.options.component as ComponentType });
  const settings = createRoute({ getParentRoute: () => root, path: "/settings", component: SettingsRoute.options.component as ComponentType });
  const router = createRouter({ routeTree: root.addChildren([settings]), history: createMemoryHistory({ initialEntries: ["/settings"] }) });
  await router.load();
  return renderToString(createElement(RouterProvider, { router }));
}

describe("AI main switch", () => {
  it("is off by default, and with it off every AI surface is gone", async () => {
    const app = await makeApp(undefined);
    expect(app.config.ai).toEqual({ enabled: false, source: "default", enabledFromEnv: false });
    expect(buildAiView(app)).toEqual({ enabled: false, source: "default", fromEnv: false });

    // No Ollama client is created, although ollama.enabled defaults to true.
    expect(app.chat).toBeNull();

    // POST /api/chat does not exist.
    const reply = await handleChat(chatRequest(), app);
    expect(reply.status).toBe(404);

    // The chat and Ollama server functions (status, saving the connection, syncing a GitHub repo) refuse.
    expect(() => requireAi(app)).toThrow("Not found.");

    // Dependabot notes are neither written nor shown, and the page has no lines about them.
    const { explainer } = ensureBackground(app);
    expect(explainer).toBeNull();
    const view = buildView(new Date(), app);
    expect(view.items).toHaveLength(1);
    expect(view.notes).toEqual({});
    expect(view.explainer).toBeNull();

    // The Ask button and the Ollama section of Settings are not rendered; the main switch is. The chat panel is not
    // mounted either (the root renders it only while AI is on, and without the button nothing can open it).
    const html = await renderSettings(buildAiView(app));
    expect(html).toContain("Turn on AI features");
    expect(html).not.toMatch(/>Ask</);
    expect(html).not.toContain("Ollama</h2>");
    expect(html).not.toContain("Ask Gitlib");
  });

  it("brings every surface back when turned on in the running app, and takes them away again when turned off", async () => {
    const app = await makeApp(new FakeChat());
    ensureBackground(app);

    const on = applyAiEnabled(true, app);
    expect(on).toEqual({ enabled: true, source: "settings", fromEnv: false });
    expect(app.chat).not.toBeNull();
    expect(() => requireAi(app)).not.toThrow();
    expect((await handleChat(chatRequest(), app)).status).toBe(200);
    const { explainer } = ensureBackground(app);
    expect(explainer?.started).toBe(true);
    const view = buildView(new Date(), app, null, explainer);
    expect(view.notes["meddlin/gitlib#2"]?.text).toBe("Saved note.");
    expect(view.explainer).toMatchObject({ enabled: true });
    const html = await renderSettings(on);
    expect(html).toMatch(/>Ask</);
    expect(html).toContain("Ollama</h2>");

    const off = applyAiEnabled(false, app);
    expect(off.enabled).toBe(false);
    expect(explainer?.started).toBe(false);
    expect(app.chat).toBeNull();
    expect((await handleChat(chatRequest(), app)).status).toBe(404);
    expect(buildView(new Date(), app).notes).toEqual({});
  });

  it("shows the switch locked when GITLIB_AI_ENABLED sets it", async () => {
    const html = await renderSettings({ enabled: false, source: "env", fromEnv: true });
    expect(html).toContain("GITLIB_AI_ENABLED is set to false");
    expect(html).toMatch(/role="switch"[^>]*disabled=""/);
  });
});
