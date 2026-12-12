import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      ALCHEMY_DIR: ".cache/alchemy-test",
      ALCHEMY_HOME: ".cache/alchemy-test/home",
    },
  },
});
