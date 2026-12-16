import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["packages/test-support/setup.ts"],
    fileParallelism: false,
    include: ["tools/**/*.test.ts"],
    testTimeout: 60_000,
  },
});
