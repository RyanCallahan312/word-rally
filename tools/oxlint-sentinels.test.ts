import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, test } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { validateVitest } from "./run-vitest.ts";

const report = (passed: number, total: number) =>
  JSON.stringify({
    success: true,
    reporter: "StrictReporter",
    numPassedTests: passed,
    numTotalTests: total,
  });

const repoRoot = path.resolve(import.meta.dirname, "..");
const oxlintConfig = path.join(repoRoot, "oxlint.config.ts");

const OxlintOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.String,
        filename: Schema.String,
        message: Schema.String,
      })
    ),
    number_of_files: Schema.Finite,
  })
);

interface SentinelOutcome {
  readonly code: number | null;
  readonly diagnostics: readonly string[];
  readonly files: number;
  readonly stderr: string;
}

const runOxlintFixture = (
  relativePath: string,
  content: string
): SentinelOutcome => {
  const target = path.join(repoRoot, relativePath);
  const directory = path.dirname(target);
  mkdirSync(directory, { recursive: true });
  writeFileSync(target, content);

  try {
    const result = spawnSync(
      "bun",
      [
        "run",
        "oxlint",
        "--config",
        oxlintConfig,
        "--format",
        "json",
        "--no-ignore",
        "--max-warnings=0",
        target,
      ],
      {
        cwd: repoRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    if (result.error) {
      throw result.error;
    }

    const parsed = Schema.decodeSync(OxlintOutputSchema)(result.stdout);

    return {
      code: result.status,
      diagnostics: parsed.diagnostics.map((diagnostic) => diagnostic.code),
      files: parsed.number_of_files,
      stderr: result.stderr,
    };
  } finally {
    rmSync(target, { force: true });
  }
};

const withTempPackageFixture = (
  baseSubdir: string,
  filename: string,
  content: string,
  verify: (outcome: ReturnType<typeof runOxlintFixture>) => void,
  ambient?: string
) => {
  const parent = path.join(repoRoot, baseSubdir);
  mkdirSync(parent, { recursive: true });
  const tempDir = mkdtempSync(path.join(parent, "__oxlint-sentinel-"));

  try {
    if (ambient !== undefined) {
      writeFileSync(path.join(tempDir, "ambient.d.ts"), ambient);
    }

    const relative = path.relative(repoRoot, path.join(tempDir, filename));
    verify(runOxlintFixture(relative, content));
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
};

const testStubs = [
  "declare global {",
  "  interface ProgramLike {",
  "    readonly [Symbol.iterator]: () => Generator<ProgramLike, ProgramLike>;",
  "    readonly pipe: (...fns: readonly unknown[]) => ProgramLike;",
  "  }",
  "  interface TestSuite {",
  "    (name: string, fn: () => unknown): void;",
  "    readonly each: (items: unknown) => (name: string, fn: () => unknown) => void;",
  "    readonly fails: (name: string, fn: () => unknown) => void;",
  "    readonly only: (name: string, fn: () => unknown) => void;",
  "    readonly prop: (name: string, inputs: unknown, check: unknown, options?: unknown) => void;",
  "    readonly skip: (name: string, fn: () => unknown) => void;",
  "  }",
  "  interface TestApi {",
  "    readonly effect: TestSuite;",
  "    readonly live: TestSuite;",
  "    readonly prop: (name: string, inputs: unknown, check: unknown, options?: unknown) => void;",
  "  }",
  "  const vi: {",
  "    readonly fn: () => void;",
  "    readonly spyOn: (target: object, method: string) => void;",
  "    readonly stubEnv: (name: string, value: string) => void;",
  "    readonly stubGlobal: (name: string, value: unknown) => void;",
  "  };",
  "  const Effect: {",
  "    readonly flatMap: (value: unknown, fn: unknown) => ProgramLike;",
  "    readonly forkChild: unknown;",
  "    readonly gen: (fn: () => Generator<ProgramLike, ProgramLike>) => ProgramLike;",
  "    readonly runFork: (program: unknown) => void;",
  "    readonly runPromise: (program: unknown) => void;",
  "    readonly runPromiseExit: (program: unknown) => void;",
  "    readonly runSync: (program: unknown) => void;",
  "    readonly runSyncExit: (program: unknown) => void;",
  "    readonly scoped: (program: unknown) => ProgramLike;",
  "    readonly scopedWith: (fn: unknown) => ProgramLike;",
  "  };",
  "  const other: {",
  "    readonly effect: (name: string, fn: () => unknown) => void;",
  "    readonly prop: (inputs: unknown) => void;",
  "    readonly runPromise: (program: unknown) => void;",
  "    readonly spyOn: (target: object, method: string) => void;",
  "  };",
  "  const it: TestApi;",
  "  const test: TestApi;",
  "  const effect: TestSuite;",
  "  const live: TestSuite;",
  "  const prop: TestSuite['prop'];",
  "  const program: ProgramLike;",
  "  const inputs: unknown;",
  "  const check: () => void;",
  "  const checkProperty: (inputs: unknown, check: unknown) => void;",
  "  const options: Readonly<Record<string, unknown>>;",
  "  const arbitrary: Readonly<Record<string, unknown>>;",
  "  const pipe: (...args: readonly unknown[]) => ProgramLike;",
  "  const transform: unknown;",
  "  const again: unknown;",
  "  const enabled: boolean;",
  "  const setup: () => void;",
  "  const cleanup: () => void;",
  "  const fake: () => void;",
  "  const service: { readonly read: () => void };",
  "}",
  "export {};",
  "",
].join("\n");

const packageTestDiagnostics = (outcome: SentinelOutcome) =>
  outcome.diagnostics.filter((code) => code.startsWith("package-tests("));

describe("oxlint sentinel rules", () => {
  test("enforces type-aware linting in the default oxlint config", () => {
    withTempPackageFixture(
      "packages/core/src",
      "floating-promise.ts",
      "export const launch = () => {\n  Promise.resolve(1);\n};\n",
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(outcome.code, 0);
        assert.ok(
          outcome.diagnostics.includes("typescript(no-floating-promises)"),
          outcome.diagnostics.join(", ")
        );
      }
    );
  });

  test("passes a clean Effect source file including Schema.TaggedError", () => {
    withTempPackageFixture(
      "packages/core/src",
      "clean.ts",
      [
        'import { Effect, Schema } from "effect";',
        "",
        "export class BadInput extends Schema.TaggedError<",
        "  BadInput,",
        "  { readonly brand: unique symbol }",
        '>()("BadInput", {',
        "  message: Schema.String,",
        "}) {}",
        "",
        'export const run = Effect.fn("Example.run")(function* run(value: string) {',
        '  if (value === "") {',
        '    return yield* new BadInput({ message: "empty" });',
        "  }",
        "",
        "  return value;",
        "});",
        "",
      ].join("\n"),
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.equal(outcome.code, 0, outcome.diagnostics.join(", "));
        assert.deepEqual(outcome.diagnostics, []);
      }
    );
  });

  test("enforces starter, anti-slop-effect, and effect-strict rules in src/", () => {
    const cases: readonly (readonly [
      name: string,
      content: string,
      expectedRule: string,
    ])[] = [
      [
        "global-this.ts",
        "export const read = () => globalThis;\n",
        "effect-starter(no-global-this-or-declare-module)",
      ],
      [
        "manual-tag.ts",
        'export const isOk = (value: { readonly _tag: string }) => value._tag === "Ok";\n',
        "anti-slop-effect(no-manual-tag-comparison)",
      ],
      [
        "throw-new-error.ts",
        'export const make = () => Error("oops");\n',
        "anti-slop-effect(throw-new-error)",
      ],
      [
        "throw-in-gen.ts",
        'import { Effect } from "effect";\n\nexport const run = Effect.gen(function* run() {\n  throw new Error("boom");\n});\n',
        "anti-slop-effect(throw-in-effect-gen)",
      ],
      [
        "promise-without-catch.ts",
        'import { Effect } from "effect";\n\nexport const load = () => Effect.promise(() => Promise.resolve(1));\n',
        "strict(no-promise-without-catch)",
      ],
      [
        "bad-fn-name.ts",
        'import { Effect } from "effect";\n\nexport const run = Effect.fn("run")(function* run() {\n  return yield* Effect.succeed(1);\n});\n',
        "strict(effect-fn-naming-convention)",
      ],
      [
        "native-timer.ts",
        "const wait = setTimeout;\n\nexport const pause = (fn: () => void) => wait(fn, 10);\n",
        "strict(no-native-wait)",
      ],
      [
        "process-slot.ts",
        'const key = Symbol.for("slot");\n\nexport const read = () => (process as Record<symbol, unknown>)[key];\n',
        "strict(no-process-storage-slot)",
      ],
      [
        "platform-service.ts",
        'import fs from "node:fs";\nimport { Effect } from "effect";\n\nexport const read = Effect.sync(() => fs.readFileSync("a", "utf8"));\n',
        "strict(prefer-effect-platform-service)",
      ],
      [
        "misplaced.test.ts",
        "export const value = 1;\n",
        "anti-slop-effect(no-test-code-in-src)",
      ],
      [
        "require-import.ts",
        'const path = require("node:path");\n\nexport const sep = path.sep;\n',
        "typescript(no-require-imports)",
      ],
    ];

    for (const [name, content, expectedRule] of cases) {
      withTempPackageFixture("packages/core/src", name, content, (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(
          outcome.code,
          0,
          `expected ${expectedRule} to fail lint`
        );
        assert.ok(
          outcome.diagnostics.includes(expectedRule),
          `${name}: expected ${expectedRule}, got [${outcome.diagnostics.join(", ")}]`
        );
      });
    }
  });

  test("enforces native-wait and process-control rules across executable test helpers (.mjs)", () => {
    withTempPackageFixture(
      "packages/core/test",
      "helper.mjs",
      "export const pause = () => Promise.withResolvers();\n",
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(outcome.code, 0);
        assert.ok(
          outcome.diagnostics.includes("strict(no-native-wait)"),
          outcome.diagnostics.join(", ")
        );
      }
    );

    withTempPackageFixture(
      "packages/core/test",
      "kill.mjs",
      'export const stop = () => process.kill(-1, "SIGTERM");\n',
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(outcome.code, 0);
        assert.ok(
          outcome.diagnostics.includes(
            "strict(no-manual-test-process-control)"
          ),
          outcome.diagnostics.join(", ")
        );
      }
    );
  });

  test("rejects Vitest patching only in package tests and oracles", () => {
    const violations = [
      'vi.stubGlobal("fetch", fake);',
      'vi.stubEnv("MODE", "test");',
      'vi.spyOn(service, "read");',
    ].join("\n\n");

    for (const file of ["bad.test.ts", "bad.oracle.ts", "helper.ts"]) {
      withTempPackageFixture(
        "packages/core/test",
        file,
        violations,
        (outcome) => {
          assert.notEqual(outcome.code, 0);
          assert.deepEqual(
            outcome.diagnostics,
            Array.from({ length: 3 }, () => "package-tests(no-vitest-patching)")
          );
        },
        testStubs
      );
    }

    withTempPackageFixture(
      "tools",
      "outside.test.ts",
      violations,
      (outcome) => {
        assert.equal(outcome.code, 0, outcome.diagnostics.join(", "));
      },
      testStubs
    );
  });

  test("rejects diagnostic overrides, raw environments, runtime test imports and real clocks", () => {
    withTempPackageFixture(
      "packages/core/test",
      "policy.test.ts",
      [
        "// @effect-diagnostics strict:off",
        "export const env = Bun.env;",
        'export const support = import("@word-rally/test-support/schema-coverage");',
        "export const now = Date.now();",
      ].join("\n\n"),
      (outcome) => {
        assert.deepEqual(packageTestDiagnostics(outcome).toSorted(), [
          "package-tests(no-bun-env)",
          "package-tests(no-effect-diagnostics-comment)",
          "package-tests(no-flaky-test)",
          "package-tests(no-restricted-dynamic-import)",
        ]);
      }
    );
  });

  test("rejects manual runners, redundant scopes and missing arbitrary seeds in package tests", () => {
    const violations = [
      "Effect.runPromise(program);",
      "Effect.runSync(program);",
      'it.effect("direct", () => Effect.scoped(program));',
      'it.live("method", () => program.pipe(Effect.scoped));',
      'it.effect("block", () => { setup();\n\nreturn pipe(program, Effect.scoped); });',
      'it.prop("missing", inputs, check);',
      'it.effect.prop("runs only", inputs, check, { arbitrary: { runs: 5 } });',
      'it.prop("wrong level", inputs, check, { seed: 1 });',
    ].join("\n\n");

    withTempPackageFixture(
      "packages/core/test",
      "bad.test.ts",
      violations,
      (outcome) => {
        assert.equal(outcome.files, 1);
        assert.notEqual(outcome.code, 0);
        assert.deepEqual(outcome.diagnostics, [
          "package-tests(no-manual-runner)",
          "package-tests(no-manual-runner)",
          "package-tests(no-redundant-scope)",
          "package-tests(no-redundant-scope)",
          "package-tests(no-redundant-scope)",
          "package-tests(require-property-seed)",
          "package-tests(require-property-seed)",
          "package-tests(require-property-seed)",
        ]);
      },
      testStubs
    );

    for (const [directory, file] of [
      ["packages/core/test", "helper.ts"],
      ["packages/infra/test", "case.oracle.ts"],
      ["tools", "outside.test.ts"],
    ] as const) {
      withTempPackageFixture(
        directory,
        file,
        violations,
        (outcome) => {
          assert.equal(outcome.files, 1);
          assert.equal(outcome.code, 0, outcome.diagnostics.join(", "));
        },
        testStubs
      );
    }
  });

  test("checks runner aliases and static template keys", () => {
    const source = [
      'import { runFork as fork } from "effect";',
      'import { runPromiseExit as run } from "effect/Effect";',
      "fork(program);",
      "run(program);",
      "Effect[`runPromiseExit`](program);",
      "Effect.runFork(program);",
    ].join("\n\n");

    withTempPackageFixture(
      "packages/core/test",
      "runner.test.ts",
      source,
      (outcome) => {
        assert.deepEqual(
          packageTestDiagnostics(outcome),
          Array.from({ length: 4 }, () => "package-tests(no-manual-runner)")
        );
      },
      testStubs
    );
  });

  test("checks scoped registrations and returns without crossing callback boundaries", () => {
    const cases = [
      'test.effect.each(inputs)("each", () => Effect.scopedWith(check));',
      'it.effect("chained", () => Effect.scoped(program).pipe(transform));',
      'it.effect("chained stages", () => program.pipe(Effect.scoped, transform).pipe(again));',
      'test.live.only("only", () => program.pipe(Effect.scoped, Effect.forkChild));',
      'it.effect.skip("skip", () => pipe(program, Effect.scoped, transform));',
      'effect.fails("fails", () => { if (enabled) { return Effect.scoped(program); }\n\nreturn program; });',
      'live("try", () => { try { return Effect.scoped(program); } finally { cleanup(); } });',
      'it.live.prop("prop", inputs, () => Effect.scoped(program), { arbitrary: { seed: 0 } });',
      'test.effect.prop("prop", inputs, () => Effect.scoped(program), { arbitrary: { seed: 0 } });',
    ];

    withTempPackageFixture(
      "packages/core/test",
      "scope.test.ts",
      cases.join("\n\n"),
      (outcome) => {
        assert.deepEqual(
          outcome.diagnostics,
          cases.map(() => "package-tests(no-redundant-scope)")
        );
      },
      testStubs
    );
  });

  test("checks property registrations and the imported checkProperty helper", () => {
    const cases = [
      'test.prop("missing", inputs, check);',
      'test.effect.prop("missing", inputs, check);',
      'it.live.prop("missing", inputs, check);',
      'test.live.prop("missing", inputs, check);',
      'prop("missing", inputs, check, { arbitrary: { seed: undefined } });',
      'effect.prop("missing", inputs, check, { arbitrary: { seed: void 0 } });',
      "verify(inputs, check);",
      "verify(inputs, check, { seed: undefined });",
    ];

    const source = [
      'import { checkProperty as verify } from "@word-rally/test-support/schema-coverage";',
      "verify(inputs, check, { seed: 0 });",
      ...cases,
    ].join("\n\n");

    withTempPackageFixture(
      "packages/core/test",
      "seed.test.ts",
      source,
      (outcome) => {
        assert.deepEqual(
          packageTestDiagnostics(outcome),
          cases.map(() => "package-tests(require-property-seed)")
        );
      },
      testStubs
    );
  });

  test("checks patching via aliases, destructuring and static template keys", () => {
    const source = [
      'import { vi as mocks } from "vitest";',
      "const { mock: patch } = mocks;",
      'patch("module");',
      'mocks[`doMock`]("module");',
      "mocks.useFakeTimers();",
      "mocks.setSystemTime(0);",
    ].join("\n\n");

    withTempPackageFixture(
      "packages/core/test",
      "patch.test.ts",
      source,
      (outcome) => {
        assert.deepEqual(
          packageTestDiagnostics(outcome),
          Array.from({ length: 4 }, () => "package-tests(no-vitest-patching)")
        );
      }
    );
  });

  test("rejects manual runners, mock functions and unproven seeds", () => {
    withTempPackageFixture(
      "apps/web/test",
      "invalid.test.ts",
      [
        "Effect.runSyncExit(program);",
        'it.prop("spread", inputs, check, { ...options });',
        'test.live.prop("ref", inputs, check, options);',
        'effect.prop("ref", inputs, check, { arbitrary });',
        'prop("spread", inputs, check, { arbitrary: { ...options } });',
        "checkProperty(inputs, check);",
        "vi.fn();",
      ].join("\n\n"),
      (outcome) => {
        assert.deepEqual(packageTestDiagnostics(outcome), [
          "package-tests(no-manual-runner)",
          ...Array.from(
            { length: 5 },
            () => "package-tests(require-property-seed)"
          ),
          "package-tests(no-vitest-patching)",
        ]);
      },
      testStubs
    );
  });

  test("allows seeded properties and unrelated methods in package tests", () => {
    withTempPackageFixture(
      "apps/web/test",
      "clean.test.ts",
      [
        'it.prop("pure", inputs, check, { arbitrary: { seed: "pure" } });',
        'it.effect.prop("effect", inputs, check, { arbitrary: { seed: 0 } });',
        "other.prop(inputs);",
        "other.runPromise(program);",
        'it.effect("nested", () => Effect.flatMap(Effect.scoped(program), check));',
        'it.live("child", () => Effect.gen(function* child() { return yield* Effect.scoped(program); }));',
        'other.effect("unrelated", () => Effect.scoped(program));',
        'other.spyOn(service, "read");',
      ].join("\n\n"),
      (outcome) => {
        assert.equal(outcome.files, 1);
        assert.equal(outcome.code, 0, outcome.diagnostics.join(", "));
      },
      testStubs
    );
  });

  test("Vitest reporter rejects stray output, skips, and zero tests", () => {
    const clean = report(1, 1);
    assert.deepEqual(validateVitest(0, clean, ""), []);
    assert.ok(validateVitest(0, `${clean} log`, "").length > 0);
    assert.ok(validateVitest(0, clean, "warning").length > 0);
    assert.ok(validateVitest(0, report(1, 2), "").length > 0);
    assert.ok(validateVitest(0, report(0, 0), "").length > 0);
    assert.ok(validateVitest(1, clean, "").length > 0);
  });
});
