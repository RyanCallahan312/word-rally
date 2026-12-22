/// <reference types="bun" />
import { availableParallelism } from "node:os";

import { defineConfig } from "@systemfsoftware/stryker-js/config";

// Oracle-owned sources are mutated by oracle:gaps instead.
export const targets = [
  "packages/core/src/protocol/wire.ts",
  "apps/web/src/player/controller.ts",
  "apps/web/src/theme/browser.ts",
  "packages/infra/src/rooms/game-room.ts",
  "packages/infra/src/deployment/{deployment,smoke,verification}.ts",
  "packages/infra/src/local/session.ts",
  "packages/infra/src/platform/{assets,command}.ts",
  "packages/puzzle-compiler/src/cli.ts",
];

const {
  WORD_RALLY_MUTATION_SCOPE: scope,
  WORD_RALLY_MUTATION_WORKERS: rawWorkers,
} = process.env;

const hasScope = scope !== undefined && scope !== "";

const scopePrefix = hasScope
  ? `${scope === "web" || scope.startsWith("web/") ? "apps" : "packages"}/${scope.replace("/", "/src/")}/`
  : undefined;

const mutate =
  scopePrefix === undefined
    ? targets
    : targets.filter((glob) => glob.startsWith(scopePrefix));

const scopeSlug = hasScope ? scope.replace("/", "-") : undefined;

const reportDir = hasScope ? `reports/mutation/${scope}` : "reports/mutation";

const workers = Number(rawWorkers);

const defaultConcurrency =
  Number.isSafeInteger(workers) && workers > 0
    ? workers
    : Math.max(2, Math.min(12, Math.floor(availableParallelism() / 2)));

export default defineConfig(({ isCi }) => ({
  // Why: In-process Vitest threads keep local loops fast and avoid Windows
  // child-process console overhead; CI uses standard Vitest workers.
  testRunner: {
    plugin: "@systemfsoftware/stryker-js-vitest-runner",
    options: isCi
      ? { configFile: "tools/vitest.mutation.config.ts", related: false }
      : {
          configFile: "tools/vitest.mutation.config.ts",
          pool: "threads",
          // On Windows, related mode can skip every covering test for a mutant.
          related: false,
        },
  },
  checkers: [
    {
      plugin: "@systemfsoftware/stryker-js-typescript-checker",
    },
  ],
  plugins: [
    "@systemfsoftware/stryker-js-vitest-runner",
    "@systemfsoftware/stryker-js-typescript-checker",
  ],
  mutate,
  ignorePatterns: [
    "/.agents",
    "/.codex",
    ".env*",
    ".cache",
    ".turbo",
    ".alchemy",
    ".stryker-tmp",
    "dist",
    "coverage",
    "mutants.out*",
    "reports",
  ],
  concurrency: isCi ? Math.min(4, defaultConcurrency) : defaultConcurrency,
  progressStreamFile: hasScope
    ? `${reportDir}/mutation-stream.jsonl`
    : "reports/mutation-stream.jsonl",
  incremental: !isCi,
  incrementalFile:
    scopeSlug === undefined
      ? "reports/stryker-incremental.json"
      : `reports/stryker-incremental-${scopeSlug}.json`,
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: `${reportDir}/mutation.html` },
  jsonReporter: { fileName: `${reportDir}/mutation.json` },
  thresholds: {
    high: 90,
    low: 70,
    break: 80,
  },
}));
