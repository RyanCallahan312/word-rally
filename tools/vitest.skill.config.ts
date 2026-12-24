import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["packages/test-support/setup.ts"],
    include: [".agents/skills/effect-ts/scripts/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
