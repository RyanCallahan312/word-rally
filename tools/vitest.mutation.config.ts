import path from "node:path";

import { defineConfig } from "vitest/config";

// The web suite normally loads built package exports. Exercise the mutated
// sources in Stryker's sandbox for cross-package tests too.
const core = (file: string) =>
  path.resolve(import.meta.dirname, "../packages/core/src", file);

const suites = {
  core: "packages/core/test/**/*.test.ts",
  web: "apps/web/test/**/*.test.ts",
  "infra/rooms": "packages/infra/test/{actor.upgrade,alchemy}.test.ts",
  "infra/deployment":
    "packages/infra/test/{alchemy,deployment,release}.test.ts",
  "infra/local": "packages/infra/test/{changes,local}.test.ts",
  "infra/platform": "packages/infra/test/{local,platform}.test.ts",
  "puzzle-compiler": "packages/puzzle-compiler/test/**/*.test.ts",
};

const scope = process.env["WORD_RALLY_MUTATION_SCOPE"];

export default defineConfig({
  resolve: {
    alias: {
      "@word-rally/core/game": core("game/campaign.ts"),
      "@word-rally/core/puzzle": core("puzzle/rack.ts"),
      "@word-rally/core/catalog": core("puzzle/catalog.ts"),
      "@word-rally/core/protocol": core("protocol/wire.ts"),
      "@word-rally/core/scoring": core("scoring/points.ts"),
    },
  },
  test: {
    env: {
      ALCHEMY_DIR: ".cache/alchemy-test",
      ALCHEMY_HOME: ".cache/alchemy-test/home",
    },
    setupFiles: ["packages/test-support/setup.ts"],
    include: Object.entries(suites)
      .filter(
        ([name]) =>
          scope === undefined ||
          scope === "" ||
          name === scope ||
          name.startsWith(`${scope}/`)
      )
      .map(([, glob]) => glob),
    testTimeout: 30_000,
  },
});
