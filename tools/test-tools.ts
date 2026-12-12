import { devNull } from "node:os";

import { Option } from "effect";
import * as Schema from "effect/Schema";

const decodeReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      numPassedTests: Schema.Finite,
      numTotalTests: Schema.Finite,
    })
  )
);

export const validateVitest = (
  status: number | null,
  stdout: string,
  stderr: string
): readonly string[] => {
  const errors: string[] = [];

  if (status !== 0) {
    errors.push("Vitest failed");
  }

  if (stderr.trim()) {
    errors.push("unexpected Vitest stderr");
  }

  const report = decodeReport(stdout);

  if (
    Option.isNone(report) ||
    !report.value.success ||
    report.value.numTotalTests <= 0 ||
    report.value.numPassedTests !== report.value.numTotalTests
  ) {
    errors.push("expected a clean Vitest JSON report with only passing tests");
  }

  return errors;
};

if (import.meta.main) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "run",
      "vitest",
      "run",
      "--config",
      "tools/vitest.config.ts",
      ...Bun.argv.slice(2),
    ],
    {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        NO_COLOR: "1",
      },
    }
  );

  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  const errors = validateVitest(result.exitCode, stdout, stderr);

  if (errors.length > 0) {
    console.error(errors.join("\n"), stdout, stderr);
    process.exitCode = 1;
  } else {
    console.log("Tool tests passed cleanly");
  }
}
