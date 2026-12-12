import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      name: "bun-import-meta",
      transform(code, id) {
        if (id.endsWith("/scripts.test.ts")) {
          return code.replaceAll(
            /\bimport\.meta\.dir\b/gu,
            "import.meta.dirname"
          );
        }

        return null;
      },
    },
  ],
  // The checked-in skill imports Bun's test API. Run it with the workspace runner.
  resolve: { alias: { "bun:test": "@effect/vitest" } },
  test: {
    include: [".agents/skills/effect-ts/scripts/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
