import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  clean: true,
  // The HTTP contract comes from the private workspace package @gitlib/appsec; inline it so the image needs no
  // node_modules. Only `@gitlib/appsec/scan-runner-contract` is imported, which imports nothing else.
  noExternal: ["@gitlib/appsec"],
});
