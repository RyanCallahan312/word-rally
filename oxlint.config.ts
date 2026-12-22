import rules from "@rc312/oxlint-rules";
import starterRules from "@rc312/oxlint-rules/configs/effect-starter";
import effectStrict from "@rc312/oxlint-rules/configs/effect-strict";
import strictRules from "@rc312/oxlint-rules/configs/strict";
import { recommended } from "@typeonce/oxlint-plugin-effect-machine/recommended";
import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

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
  },
  overrides: [
    {
      files: [
        "{apps,packages}/*/test/**/*.test.ts",
        "{apps,packages}/*/test/**/*.oracle.ts",
      ],
      rules: { "package-tests/no-vitest-patching": "error" },
    },
    {
      files: ["{apps,packages}/*/test/**/*.test.ts"],
      rules: {
        "package-tests/no-manual-runner": "error",
        "package-tests/no-redundant-scope": "error",
        "package-tests/require-property-seed": "error",
      },
    },
    {
      files: ["**/src/**/*.{ts,tsx,mts,cts}"],
      rules: {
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
