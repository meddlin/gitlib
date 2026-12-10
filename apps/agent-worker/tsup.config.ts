import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  clean: true,
  // The Agent SDK finds its platform's Claude Code binary through its own package; keep it in node_modules.
  external: ["@anthropic-ai/claude-agent-sdk"],
});
