import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../test-support/setup.ts"],
    env: {
      ALCHEMY_DIR: ".cache/alchemy-test",
      ALCHEMY_HOME: ".cache/alchemy-test/home",
    },
    include: ["test/**/*.oracle.ts"],
    testTimeout: 30_000,
  },
});
