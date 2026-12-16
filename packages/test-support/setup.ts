import { AsyncLocalStorage } from "node:async_hooks";

import { addEqualityTesters } from "@effect/vitest";
import { Logger } from "effect";
import { aroundAll, aroundEach } from "vitest";

import { createLogCapture } from "./logs.ts";

addEqualityTesters();

// TestConsole can absorb warnings before Vitest sees them. Capture the
// default logger directly, leaving explicitly provided loggers in control.
const captures = new AsyncLocalStorage<ReturnType<typeof createLogCapture>>();

aroundAll(async (runSuite) => {
  const original = Logger.defaultLogger.log;

  const suite = createLogCapture();
  Logger.defaultLogger.log = (entry) =>
    (captures.getStore() ?? suite).log(entry);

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
