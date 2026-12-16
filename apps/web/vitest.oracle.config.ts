import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../../packages/test-support/setup.ts"],
    include: ["test/**/*.oracle.ts"],
    testTimeout: 30_000,
  },
});
