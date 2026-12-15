import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/bin.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  clean: true,
  // @gitlib/core and @gitlib/appsec are private workspace packages, so inline them into the published CLI.
  noExternal: ["@gitlib/core", "@gitlib/appsec"],
});
