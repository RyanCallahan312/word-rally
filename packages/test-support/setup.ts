import { AsyncLocalStorage } from "node:async_hooks";

import { addEqualityTesters } from "@effect/vitest";
import { Logger, Predicate } from "effect";
import { aroundAll, aroundEach } from "vitest";

import { createLogCapture } from "./logs.ts";

addEqualityTesters();

// TestConsole can absorb warnings before Vitest sees them. Capture the
// default logger directly, leaving explicitly provided loggers in control.
const captures = new AsyncLocalStorage<ReturnType<typeof createLogCapture>>();

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "";

// Oracle-gaps reads these counts directly from stdout. Stryker replays
// them for every mutant, bypassing Vitest's console filters.
if (
  isSet(process.env["WORD_RALLY_MUTATION_SCOPE"]) ||
  isSet(process.env["STRYKER_MUTATOR_RUNNER"])
) {
  aroundAll(async (runSuite) => {
    const { stdout } = process;
    const forward = stdout.write.bind(stdout);

    stdout.write = (
      line,
      encoding?: BufferEncoding | ((error?: Error | null) => void),
      done?: (error?: Error | null) => void
    ) => {
      if (
        encoding === undefined &&
        done === undefined &&
        Predicate.isString(line) &&
        /^.+ (?:fixed seed -?\d+: .+|random seed: .+|enumerated) reach \{.*\}\n$/u.test(
          line
        )
      ) {
        return true;
      }

      return Predicate.isFunction(encoding)
        ? forward(line, encoding)
        : forward(line, encoding ?? "utf-8", done);
    };

    try {
      await runSuite();
    } finally {
      stdout.write = forward;
    }
  });
}

aroundAll(async (runSuite) => {
  const original = Logger.defaultLogger.log.bind(Logger.defaultLogger);

  const suite = createLogCapture();
  Logger.defaultLogger.log = (entry) => {
    (captures.getStore() ?? suite).log(entry);
  };

  try {
    await runSuite();
    suite.verify();
  } finally {
    Logger.defaultLogger.log = original;
  }
});

aroundEach(async (runTest, ctx) => {
  const capture = createLogCapture();
  await captures.run(capture, runTest);

  if (ctx.task.result?.state !== "fail") {
    capture.verify();
  }
});
