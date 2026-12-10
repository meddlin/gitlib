import { describe, expect, it } from "vitest";
import { branchFor, isSafeBranchName, parseJobRequest } from "../src/contract.js";
import { agentEnv, assertNoApiKey, redact } from "../src/env.js";
import { jobRequest } from "./fakes.js";

describe("agentEnv", () => {
  it("copies only allowlisted variables and drops tokens even when passed as extras", () => {
    const env = agentEnv(
      { PATH: "/bin", HOME: "/home/node", TZ: "UTC", GITLIB_AGENT_GITHUB_TOKEN: "t", NPM_TOKEN: "n" },
      { ANTHROPIC_BASE_URL: "http://ollama:11434", ANTHROPIC_API_KEY: "k", GH_TOKEN: "t" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/node",
      TZ: "UTC",
      ANTHROPIC_BASE_URL: "http://ollama:11434",
      GIT_TERMINAL_PROMPT: "0",
    });
  });
});

describe("assertNoApiKey", () => {
  it("refuses to start when ANTHROPIC_API_KEY is set, even to an empty string", () => {
    expect(() => assertNoApiKey({ ANTHROPIC_API_KEY: "sk-ant-x" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => assertNoApiKey({ ANTHROPIC_API_KEY: "" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => assertNoApiKey({ PATH: "/bin" })).not.toThrow();
  });
});

describe("redact", () => {
  it("replaces every occurrence of a secret", () => {
    expect(redact("a SECRET b SECRET", ["SECRET", undefined])).toBe("a [redacted] b [redacted]");
  });
});

describe("contract parsing", () => {
  it("accepts a full request and drops empty optionals", () => {
    const parsed = parseJobRequest({ ...jobRequest(), model: "", ollamaHost: null });
    expect(parsed).toEqual({ ok: true, value: jobRequest() });
  });

  it("requires a model and Ollama host for the local agent", () => {
    expect(parseJobRequest({ ...jobRequest(), agent: "local" }).ok).toBe(false);
    expect(parseJobRequest({ ...jobRequest(), agent: "local", model: "m", ollamaHost: "http://o:11434" }).ok).toBe(true);
  });

  it("builds agent/<agent>/issue-<number> branches and rejects unsafe branch names", () => {
    expect(branchFor("codex", 7)).toBe("agent/codex/issue-7");
    expect(isSafeBranchName("main")).toBe(true);
    expect(isSafeBranchName("release/2026.12")).toBe(true);
    for (const bad of ["-x", "a..b", "a b", "a~1", "a:b", "", "x.lock", "a@{1}"]) expect(isSafeBranchName(bad)).toBe(false);
  });
});
