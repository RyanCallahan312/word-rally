import path from "node:path";

import { Option } from "effect";
import * as Schema from "effect/Schema";

const decodeReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      reporter: Schema.Literal("StrictReporter"),
      success: Schema.Boolean,
      numPassedTests: Schema.Int,
      numTotalTests: Schema.Int,
    })
  ),
  { onExcessProperty: "error" }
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

  if (stderr.length > 0) {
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

// oracleProperty writes reach counters directly to stdout and logs replay seeds
// via console.info. Keep both visible without admitting arbitrary test output.
const decodeReach = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int))
);

const decodeSeed = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      property: Schema.NullOr(Schema.String),
      seed: Schema.Int,
    })
  ),
  { onExcessProperty: "error" }
);

export const oracleOutput = (stdout: string) => {
  const telemetry: string[] = [];
  const report: string[] = [];

  for (const line of stdout.split(/\r?\n/u)) {
    const reach =
      /^.+ (?:fixed seed -?\d+: .+|random seed: .+|enumerated) reach (?<counts>\{.*\})$/u.exec(
        line
      );

    if (
      (reach && Option.isSome(decodeReach(reach.groups?.["counts"]))) ||
      (line.startsWith("ORACLE_SEED ") &&
        Option.isSome(decodeSeed(line.slice("ORACLE_SEED ".length))))
    ) {
      telemetry.push(line);
    } else {
      report.push(line);
    }
  }

  return { report: report.join("\n"), telemetry };
};

export const runVitest = (
  args: readonly string[],
  env: Readonly<Record<string, string>> = {}
) => {
  const unsupported = args.find((arg) =>
    /^(?:--reporter|--watch|-w)(?:=|$)/u.test(arg)
  );

  if (unsupported !== undefined) {
    throw new Error(
      `Remove ${unsupported}: the test script requires StrictReporter and a single run. Use bun run vitest directly for watch or custom reporters.`
    );
  }

  const result = Bun.spawnSync(
    [
      process.execPath,
      "run",
      "vitest",
      "run",
      "--reporter",
      path.join(import.meta.dirname, "vitest-reporter.ts"),
      ...args.map((arg) => arg.replace(/^--tags(?==|$)/u, "--tagsFilter")),
    ],
    { env: { ...process.env, ...env, NO_COLOR: "1" } }
  );

  const output = result.stdout.toString();

  const { report: stdout, telemetry } = args.some(
    (arg, index) =>
      (arg.startsWith("--config=") || args[index - 1] === "--config") &&
      path.win32.basename(arg.replace(/^--config=/u, "")) ===
        "vitest.oracle.config.ts"
  )
    ? oracleOutput(output)
    : { report: output, telemetry: [] };

  if (telemetry.length) {
    process.stdout.write(`${telemetry.join("\n")}\n`);
  }

  const stderr = result.stderr.toString();
  const errors = validateVitest(result.exitCode, stdout, stderr);

  if (errors.length > 0) {
    console.error(errors.join("\n"), stdout, stderr);
    process.exitCode = 1;
  } else {
    console.log(`Vitest passed cleanly: ${stdout.trim()}`);
  }
};

if (import.meta.main) {
  runVitest(Bun.argv.slice(2));
}
