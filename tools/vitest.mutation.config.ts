import path from "node:path";

import { defineConfig } from "vitest/config";

// The web suite normally loads built package exports. Exercise the mutated
// sources in Stryker's sandbox for cross-package tests too.
const core = (file: string) =>
  path.resolve(import.meta.dirname, "../packages/core/src", file);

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
    include: ["packages/{core,web}/test/**/*.test.ts"],
  },
});
