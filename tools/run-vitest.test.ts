import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

import { oracleOutput, runVitest, validateVitest } from "./run-vitest.ts";

const runProbe = (file: string, config: string, args: string[]) => {
  const location =
    args[0]?.startsWith(":") === true ? (args.shift() ?? "") : "";

  return spawnSync(
    "bun",
    ["run", "test", "--", file + location, "--config", config, ...args],
    {
      cwd,
      encoding: "utf-8",
    }
  );
};

it("retains only structured oracle telemetry outside the strict JSON report", () => {
  const seed = 'ORACLE_SEED {"property":"control window","seed":42}';
  const reach = 'control window fixed seed 42: generated reach {"late":1}';

  const unexpected =
    'control window fixed seed 42: generated reach {"late":"warning"}';

  const { report, telemetry } = oracleOutput(
    [seed, reach, unexpected, "ORACLE_SEED not-json", "{}"].join("\n")
  );

  expect(telemetry).toEqual([seed, reach]);
  expect(report).toBe([unexpected, "ORACLE_SEED not-json", "{}"].join("\n"));
});

it("rejects watch and reporter overrides before spawning Vitest", () => {
  for (const flag of [
    "--reporter",
    "--reporter=json",
    "--watch",
    "--watch=true",
    "-w",
  ]) {
    expect(() => {
      runVitest([flag]);
    }).toThrow(/requires StrictReporter and a single run/u);
  }
});

it("rejects built-in JSON reports and extra fields even with passing totals", () => {
  const counts = { success: true, numPassedTests: 1, numTotalTests: 1 };

  for (const report of [
    counts,
    { ...counts, reporter: "StrictReporter", testResults: [] },
  ]) {
    expect(validateVitest(0, JSON.stringify(report), "")).not.toEqual([]);
  }
});

const cwd = path.resolve(import.meta.dirname, "../packages/puzzle-compiler");

const probe = (
  source: string,
  check: (run: (...args: string[]) => ReturnType<typeof runProbe>) => void
) => {
  const dir = mkdtempSync(path.join(cwd, "test/runner-probe-"));
  const file = path.join(dir, "logging.test.ts");
  const config = path.join(dir, "vitest.config.ts");

  try {
    writeFileSync(file, source);
    writeFileSync(
      config,
      `export default { test: {
      setupFiles: ["../test-support/setup.ts"],
      tags: [{ name: "fast" }, { name: "slow" }]
    } };`
    );
    check((...args) => runProbe(path.relative(cwd, file), config, args));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
};

it("selects line locations and tags without excusing matching skips", () => {
  probe(
    `import { it } from "vitest";
it("selected", { tags: ["fast"] }, () => {});
it.skip("skipped", { tags: ["slow"] }, () => {});
`,
    (run) => {
      for (const args of [[":2"], ["--tags", "fast && !slow"]]) {
        const result = run(...args);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('"numTotalTests":1');
      }

      const skipped = run("--tags=fast || slow");
      expect(skipped.status).toBe(1);
      expect(skipped.stderr).toContain("skipped");
    }
  );
});

it("checks setup, layer acquisition, teardown and warnings after restoring mocks", () => {
  probe(
    `import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, vi } from "vitest";
beforeAll(() => Effect.runPromise(Effect.logWarning("setup sentinel")));
afterAll(() => Effect.runPromise(Effect.logWarning("teardown sentinel")));
it.layer(Layer.effectDiscard(Effect.logWarning("layer sentinel")))("shared", (suite) => {
  suite.effect("restore", () => Effect.gen(function* () {
    vi.restoreAllMocks();
    yield* Effect.logWarning("restored sentinel");
  }));
});`,
    (run) => {
      const result = run();
      expect(result.status).toBe(1);

      for (const phase of ["setup", "teardown", "layer", "restored"]) {
        expect(result.stderr).toContain(`${phase} sentinel`);
      }
    }
  );
});

it("reports the original Effect failure without a second log assertion", () => {
  probe(
    `import { it } from "@effect/vitest";
import { Effect } from "effect";
it.effect("failure", () => Effect.fail(new Error("original sentinel")));`,
    (run) => {
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("original sentinel");
      expect(result.stderr).not.toContain("test logged an unexpected warning");
    }
  );
});

it("the package runner rejects skipped tests and unexpected logs, but permits a focused clean selection", () => {
  probe(
    `import { it } from "@effect/vitest";
import { createLogCapture } from "@word-rally/test-support/logs";
import { Effect } from "effect";

it.effect("warn", () => Effect.logWarning("warning sentinel"));
it.effect("error", () => Effect.logError("unexpected error"));
it.effect("fatal", () => Effect.logFatal("unexpected fatal"));
it.skip("excluded case", () => {});
it.effect("expected", () => Effect.gen(function* expected() {
  const logs = createLogCapture();
  logs.expectWarnings(/intentional/u);
  yield* Effect.logWarning("intentional").pipe(logs.provide);
  logs.verify();
}));
`,
    (run) => {
      const all = run();
      expect(all.status).toBe(1);
      expect(all.stderr).toContain("warning sentinel");
      expect(all.stderr).toContain("unexpected error");
      expect(all.stderr).toContain("unexpected fatal");

      const skipped = run("-t", "expected|excluded");
      expect(skipped.status).toBe(1);
      expect(skipped.stderr).toContain("excluded case");

      const focused = run("-t", "^expected$");
      expect(focused.status, focused.stderr).toBe(0);
      expect(focused.stdout).toContain('"numPassedTests":1');
    }
  );
});
