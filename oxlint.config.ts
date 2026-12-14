import rules from "@rc312/oxlint-rules";
import starterRules from "@rc312/oxlint-rules/configs/effect-starter";
import effectStrict from "@rc312/oxlint-rules/configs/effect-strict";
import { recommended } from "@typeonce/oxlint-plugin-effect-machine/recommended";
import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  env: core.env,
  extends: [core, rules, effectStrict, starterRules],
  jsPlugins: ["@typeonce/oxlint-plugin-effect-machine"],
  rules: recommended,
  ignorePatterns: [...core.ignorePatterns, ".agents/**", ".claude/**"],
});
