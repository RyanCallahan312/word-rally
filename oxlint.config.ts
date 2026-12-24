import rules from "@rc312/oxlint-rules";
import starterRules from "@rc312/oxlint-rules/configs/effect-starter";
import effectStrict from "@rc312/oxlint-rules/configs/effect-strict";
import strictRules from "@rc312/oxlint-rules/configs/strict";
import { recommended } from "@typeonce/oxlint-plugin-effect-machine/recommended";
import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

const packageFiles = ["{apps,packages}/*/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"];

const sourceFiles = [
  "{apps,packages}/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
];

const restrictedTestImports = ["bun:test", "node:module", "module"];

const vitestConfigs = [
  "vitest*.config",
  "vitest*.config.*",
  "**/vitest*.config",
  "**/vitest*.config.*",
];

const packageExclusions = [
  "{apps,packages}/*/src/**",
  "packages/test-support/**",
  "packages/infra/cli.ts",
  "packages/infra/alchemy.run.ts",
  "{apps,packages}/*/vitest*.config.{ts,mts,mjs,js}",
];

export default defineConfig({
  env: core.env,
  extends: [core, rules, strictRules, effectStrict, starterRules],
  ignorePatterns: [...core.ignorePatterns, ".agents/**", ".claude/**"],
  jsPlugins: [
    "@typeonce/oxlint-plugin-effect-machine",
    "./tools/oxlint-package-tests.ts",
  ],
  options: {
    typeAware: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
  },
  overrides: [
    {
      files: packageFiles,
      excludeFiles: packageExclusions,
      plugins: [...core.plugins, "vitest"],
      rules: {
        "vitest/no-focused-tests": "error",
        "vitest/no-disabled-tests": "error",
        "strict/no-manual-test-process-control": "error",
        "strict/no-absolute-paths-in-tests": "error",
        "no-restricted-imports": [
          "error",
          { paths: restrictedTestImports, patterns: vitestConfigs },
        ],
        "package-tests/no-restricted-dynamic-import": "error",
        "package-tests/no-bun-env": "error",
        "package-tests/no-vitest-patching": "error",
      },
    },
    {
      files: [
        "{apps,packages}/*/test/**/*.{test,oracle}.{ts,tsx,mts,cts}",
        "{apps,packages}/*/test/support/**/*.{ts,tsx,mts,cts}",
      ],
      rules: {
        "package-tests/no-flaky-test": "error",
      },
    },
    {
      files: [
        "{apps,packages}/*/test/**/*.test.{ts,tsx,mts,cts}",
        "{apps,packages}/*/test/support/**/*.{ts,tsx,mts,cts}",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: restrictedTestImports,
            patterns: [
              ...vitestConfigs,
              "*.oracle",
              "*.oracle.*",
              "**/*.oracle",
              "**/*.oracle.*",
            ],
          },
        ],
        "package-tests/no-manual-runner": "error",
        "package-tests/no-redundant-scope": "error",
        "package-tests/require-property-seed": "error",
      },
    },
    {
      files: sourceFiles,
      rules: {
        "package-tests/no-restricted-dynamic-import": "error",
      },
    },
    {
      files: ["**/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      rules: {
        "package-tests/no-bun-env": "error",
        "no-console": "error",
        "node/no-process-env": "error",
        "strict/no-node-builtins": [
          "error",
          {
            allowances: [
              {
                allowedMembers: ["networkInterfaces"],
                module: "node:os",
                path: "packages/infra/src/local/site.ts",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["**/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              "@word-rally/test-support",
              "@word-rally/test-support/*",
              "vitest",
              "vitest/*",
              "@effect/vitest",
              "@effect/vitest/*",
              "bun:test",
              "@tanstack/oracles",
              "@tanstack/oracles/*",
              "fast-check",
              "fast-check/*",
            ],
          },
        ],
      },
    },
    {
      files: ["packages/test-support/**/*.{ts,tsx,mts,cts}"],
      rules: {
        "strict/no-raw-time": "error",
      },
    },
    {
      files: ["packages/core/src/**/*.{ts,tsx}"],
      rules: {
        "strict/prefer-source-imports": [
          "error",
          { rootDir: "packages/core/src" },
        ],
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "strict/prefer-source-imports": ["error", { rootDir: "apps/web/src" }],
      },
    },
    {
      files: ["packages/infra/src/**/*.{ts,tsx}"],
      rules: {
        "strict/prefer-source-imports": [
          "error",
          { rootDir: "packages/infra/src" },
        ],
      },
    },
    {
      files: ["packages/puzzle-compiler/src/**/*.{ts,tsx}"],
      rules: {
        "strict/prefer-source-imports": [
          "error",
          { rootDir: "packages/puzzle-compiler/src" },
        ],
      },
    },
  ],
  rules: {
    ...recommended,
    "no-sequences": ["error", { allowInParentheses: false }],
    "no-restricted-globals": ["error", "global"],
    "typescript/ban-ts-comment": [
      "error",
      {
        "ts-expect-error": true,
        "ts-ignore": true,
        "ts-nocheck": true,
        "ts-check": false,
      },
    ],
    "anti-slop/no-disabled-type-assertion-rules": "error",
    "package-tests/no-effect-diagnostics-comment": "error",
    "anti-slop/max-ternary-depth": "error",
    "anti-slop/no-conditional-spread": "error",
    "anti-slop/no-dev-env-branch": "error",
    "anti-slop/no-instanceof": "error",
    "anti-slop-effect/no-service-parameters": "error",
    "anti-slop-effect/require-operation-span": "error",
    "anti-slop-effect/require-service-make-layer": "error",
    "anti-slop-effect/stream-large-files": "error",
    "strict/no-incidental-facade": [
      "error",
      {
        allowedFacades: [
          "packages/infra/src/local/local.ts",
          "packages/infra/src/platform/platform.ts",
          "packages/infra/src/rooms/rooms.ts",
        ],
      },
    ],
  },
});
