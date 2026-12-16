import { expect, test } from "vitest";

import { diffArgs, gapCommands } from "./oracle-gaps-changed.ts";
import { gapArgs } from "./oracle-gaps.ts";

test("compares the merge base to HEAD and excludes deleted sources", () => {
  expect(diffArgs([])).toContain("origin/main...HEAD");
  expect(diffArgs(["--base", "release"])).toEqual([
    "git",
    "diff",
    "--name-only",
    "-z",
    "--diff-filter=ACMRT",
    "release...HEAD",
    "--",
    "apps/*/src/**",
    "apps/*/test/*.oracle.ts",
    "packages/*/src/**",
    "packages/*/test/*.oracle.ts",
  ]);
  expect(() => diffArgs(["--base"])).toThrow("Usage");
  expect(() => diffArgs(["--base", "--stat"])).toThrow("Usage");
});

test("deduplicates Windows and POSIX source paths from real declarations", () => {
  expect(
    gapCommands([
      "packages\\infra\\src\\rooms\\actor.ts",
      "packages/infra/src/rooms/actor.ts",
    ])
  ).toEqual([
    [
      "run",
      "oracle:gaps",
      "--package",
      "packages/infra",
      "--config",
      "vitest.oracle.config.ts",
      "--source",
      "src/rooms/actor.ts",
      "--seed",
      "42",
    ],
  ]);
});

test("selects a changed dependency without a direct declaration", () => {
  const commands = gapCommands(
    [
      "packages\\infra\\src\\rooms\\seats.ts",
      "packages/infra/src/rooms/game-room.ts",
    ],
    [
      [
        "packages/infra/test/play.oracle.ts",
        `oracleProperty({ owns: ["src/rooms/play.ts#Turn"] })`,
      ],
    ]
  );

  expect(commands.map((args) => args[7])).toEqual(["src/rooms/seats.ts"]);
});

test("a changed oracle selects only its own direct and transitive sources", () => {
  const oracle = "packages/infra/test/nested/actor.oracle.ts";

  const commands = gapCommands(
    [oracle],
    [
      [
        oracle.replaceAll("/", "\\"),
        `register("case", { owns: ["src/rooms/play.ts#Turn"] });`,
      ],
      [
        "packages/infra/test/other.oracle.ts",
        `oracleProperty({ owns: ["src/rooms/game-room.ts"] })`,
      ],
    ]
  );

  const sources = commands.map((args) => args[7]);
  expect(sources).toContain("src/rooms/play.ts");
  expect(sources).toContain("src/rooms/seats.ts");
  expect(sources).not.toContain("src/rooms/game-room.ts");
});

test("injects the test config only for oracle configs without an override", () => {
  for (const args of [
    ["--config", "./vitest.oracle.config.ts"],
    ["--config=C:\\pkg\\vitest.oracle.config.ts"],
  ]) {
    expect(gapArgs(args)).toEqual([
      ...args,
      "--tsconfig",
      "tsconfig.test.json",
    ]);

    for (const override of [
      ["--tsconfig", "custom.json"],
      ["--tsconfig=custom.json"],
    ]) {
      expect(gapArgs([...args, ...override])).toEqual([...args, ...override]);
    }
  }

  expect(gapArgs(["--source", "vitest.oracle.config.ts"])).toEqual([
    "--source",
    "vitest.oracle.config.ts",
  ]);
});

test("unreadable ownership fails instead of silently skipping checks", () => {
  expect(() =>
    gapCommands(
      ["packages/core/src/a.ts"],
      [["packages/core/test/a.oracle.ts", "oracleProperty({ owns: sources })"]]
    )
  ).toThrow("not a literal list");
});
