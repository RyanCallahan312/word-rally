import path from "node:path";

import { defineConfig } from "vitest/config";

// The web suite normally loads built package exports. Exercise the mutated
// sources in Stryker's sandbox for cross-package tests too.
const core = (file: string) =>
  path.resolve(import.meta.dirname, "../packages/core/src", file);

const suites = {
  core: "packages/core/test/**/*.test.ts",
  web: "packages/web/test/**/*.test.ts",
  "infra/rooms": "packages/infra/test/{actor,rooms}.test.ts",
  "infra/cloudflare": "packages/infra/test/cloudflare.test.ts",
  "infra/rivet": "packages/infra/test/rivet.test.ts",
  "infra/deployment": "packages/infra/test/deployment.test.ts",
  "puzzle-compiler": "packages/puzzle-compiler/test/compiler.test.ts",
};

const scope = process.env["WORD_RALLY_MUTATION_SCOPE"];

export default defineConfig({
  resolve: {
    alias: {
      "@starter/core/game": core("game/campaign.ts"),
      "@starter/core/puzzle": core("puzzle/rack.ts"),
      "@starter/core/catalog": core("puzzle/catalog.ts"),
      "@starter/core/protocol": core("protocol/wire.ts"),
      "@starter/core/scoring": core("scoring/points.ts"),
    },
  },
  test: {
    include: Object.entries(suites)
      .filter(([name]) => !scope || name === scope)
      .map(([, glob]) => glob),
  },
});
