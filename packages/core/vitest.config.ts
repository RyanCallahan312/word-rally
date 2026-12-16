import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../test-support/setup.ts"],
    include: ["test/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
