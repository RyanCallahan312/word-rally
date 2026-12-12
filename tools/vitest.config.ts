import { defineConfig } from "vitest/config";
import type { Reporter } from "vitest/node";

// The JSON reporter omits console output. Forward it to the stderr check.
const reportUnexpectedOutput: Reporter = {
  onUserConsoleLog(log) {
    process.stderr.write(log.content);
  },
};

export default defineConfig({
  test: {
    fileParallelism: false,
    include: ["tools/**/*.test.ts"],
    reporters: [["json", { stdout: true }], reportUnexpectedOutput],
    testTimeout: 60_000,
  },
});
