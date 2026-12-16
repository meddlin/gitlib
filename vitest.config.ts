import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{apps,packages,scripts}/*/test/**/*.test.{ts,tsx}"],
    testTimeout: 20_000,
  },
});
