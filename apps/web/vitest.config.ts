import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../../packages/test-support/setup.ts"],
  },
});
