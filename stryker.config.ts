import { availableParallelism } from "node:os";

import { defineConfig } from "@systemfsoftware/stryker-js/config";

const targets = [
  "packages/core/src/game/*.ts",
  "packages/core/src/scoring/points.ts",
  "packages/core/src/protocol/wire.ts",
  "packages/core/src/puzzle/rack.ts",
  "apps/web/src/home/entry.ts",
  "apps/web/src/player/{controller,draft}.ts",
  "apps/web/src/room/{admission,app,connection,link,model,session}.ts",
  "apps/web/src/theme/{browser,picker,preload,scene,styles,surface}.ts",
  "packages/infra/src/rooms/{actor,broker,game-room,play,probe,seats}.ts",
  "packages/infra/src/deployment/{release,smoke,target,verification}.ts",
  "packages/infra/src/local/{changes,site}.ts",
  "packages/infra/src/cloudflare/{host,admission,gateway,access}.ts",
  "packages/infra/src/rivet/{clusters,free-cluster}.ts",
  "packages/puzzle-compiler/src/{schema,lexicon,review,emit,solver,workspace,cli}.ts",
];

const scope = process.env["WORD_RALLY_MUTATION_SCOPE"];

const scopePrefix = scope
  ? `${scope === "web" || scope.startsWith("web/") ? "apps" : "packages"}/${scope.replace("/", "/src/")}/`
  : undefined;

const mutate = scopePrefix
  ? targets.filter((glob) => glob.startsWith(scopePrefix))
  : targets;

const scopeSlug = scope?.replace("/", "-");

const reportDir = scope ? `reports/mutation/${scope}` : "reports/mutation";

const defaultConcurrency = Math.max(
  2,
  Math.min(4, Math.floor(availableParallelism() / 4))
);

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
  concurrency: defaultConcurrency,
  incremental: !isCi,
  incrementalFile: scopeSlug
    ? `reports/stryker-incremental-${scopeSlug}.json`
    : "reports/stryker-incremental.json",
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: `${reportDir}/mutation.html` },
  jsonReporter: { fileName: `${reportDir}/mutation.json` },
  thresholds: {
    high: 90,
    low: 70,
    break: 80,
  },
}));
