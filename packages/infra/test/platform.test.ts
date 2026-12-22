import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Theme } from "@word-rally/core/protocol";
import {
  Data,
  Deferred,
  Effect,
  Fiber,
  PlatformError,
  Redacted,
  Runtime,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { CommandError, ScriptFailed } from "../src/platform/command.ts";
import {
  readCommand,
  runScript,
  siteAssets,
} from "../src/platform/platform.ts";

const { Exited } = Data.taggedEnum<ChildProcessSpawner.ExitStatus>();

const encode = (text: string) => Stream.make(new TextEncoder().encode(text));

const handle = (code: number, stdout = "", stderr = "") => {
  const exitCode = ChildProcessSpawner.ExitCode(code);
  const output = encode(stdout);

  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(exitCode),
    exitStatus: Effect.succeed(Exited({ code: exitCode })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: output,
    stderr: encode(stderr),
    all: output,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

it("site assets accept only fixed files, themed sheets, anime layers and hashed chunks", () => {
  const { fixed, isChunk, accepts } = siteAssets(Theme);

  const base = [
    "index.html",
    "licenses.txt",
    "app.js",
    "app.css",
    "themes.webp",
    "sculpture.js",
    "favicon.svg",
    "word-rally.svg",
    "speedway.svg",
    "lilita-one-latin-400-normal.woff2",
    "nunito-latin-wght-normal.woff2",
  ];

  const sheets = Theme.literals
    .filter((id) => id !== "classic")
    .map((id) => `theme-${id}.css`);

  const anime = ["61", "62", "63", "64", "65"];

  const layers = anime.flatMap((id) =>
    ["bg", "fg1", "fg2"].map((part) => `theme-${id}-${part}.webp`)
  );

  const expected = [...base, ...sheets, ...layers];

  expect(fixed).toHaveLength(expected.length);
  expect(new Set(fixed).size).toBe(fixed.length);
  expect([...fixed].toSorted()).toEqual([...expected].toSorted());
  expect(fixed).not.toContain("theme-classic.css");
  expect(fixed).not.toContain("theme-01-bg.webp");

  const accepted = [...fixed, "chunk-nydbtw43.js", "chunk-1234abcd.js"];

  for (const file of accepted) {
    expect(accepts(file), file).toBe(true);
  }

  for (const file of [
    "theme-classic.css",
    "theme-1.css",
    "theme-00.css",
    "theme-03.css",
    "theme-39.css",
    "theme-59.css",
    "theme-60.css",
    "theme-66.css",
    "theme-80.css",
    "theme-81.css",
    "theme-01Xcss",
    "theme-01.css.map",
    "theme-01-bg.webp",
    "theme-01-fg1.webp",
    "theme-64-fg3.webp",
    "theme-64-fg0.webp",
    "chunk-short.js",
    "chunk-NYDBTW43.js",
    "chunk-nydbtw4.js",
    "chunk-nydbtw43.js.map",
    "art/01.css",
    "../theme-01.css",
    "theme-01/../../package.json",
    "theme-01%2f.css",
    "index.html/",
    "app.js\n",
  ]) {
    expect(accepts(file), file).toBe(false);
  }

  for (const file of ["chunk-nydbtw43.js", "chunk-1234abcd.js"]) {
    expect(isChunk(file), file).toBe(true);
  }

  for (const file of [
    "chunk-short.js",
    "chunk-NYDBTW43.js",
    "chunk-nydbtw4.js",
    "chunk-nydbtw43.js.map",
    "app.js",
    "theme-01.css",
  ]) {
    expect(isChunk(file), file).toBe(false);
  }
});

it.effect(
  "interrupting a command closes its scope before the caller exits",
  () =>
    Effect.gen(function* cancelCommand() {
      const started = yield* Deferred.make<undefined>();
      let released = 0;

      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* start() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released += 1;
            })
          );
          yield* Deferred.succeed(started, undefined);

          return yield* Effect.never;
        })
      );

      const fiber = yield* readCommand("git", ["branch"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild
      );

      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(released).toBe(1);
    })
);

it.live("rejects failed commands even when they write stdout", () =>
  Effect.gen(function* failedCommand() {
    const error = yield* readCommand(
      process.execPath,
      [
        "-e",
        "process.stdout.write('out-fixture'); process.stderr.write(process.env.TOKEN); process.exitCode = 7;",
      ],
      { TOKEN: Redacted.make("err-fixture") }
    ).pipe(Effect.flip);

    expect(error).toBeInstanceOf(CommandError);
    expect(error.command).toBe(process.execPath);
    expect(error.exitCode).toBe(7);
    expect(error.message).toBe(`${process.execPath} exited with code 7.`);
    expect(JSON.stringify(error)).not.toContain("fixture");
  }).pipe(Effect.provide(BunServices.layer))
);

it.live("returns stdout while ignoring stderr for successful commands", () =>
  Effect.gen(function* successfulCommand() {
    const output = yield* readCommand(process.execPath, [
      "-e",
      "process.stdout.write('  value\\n'); process.stderr.write('noise');",
    ]);

    expect(output).toBe("value");

    const paths = yield* readCommand(process.execPath, [
      "-e",
      "process.stdout.write('  leading path\\0');",
    ]);

    expect(paths).toBe("  leading path\0");

    const forwarded = yield* readCommand(
      process.execPath,
      ["-e", "process.stdout.write(process.env.FIXTURE);"],
      { FIXTURE: "passed-through" }
    );

    expect(forwarded).toBe("passed-through");
  }).pipe(Effect.provide(BunServices.layer))
);

it.effect(
  "readCommand trims output, preserves NUL paths and isolates its spawner",
  () =>
    Effect.gen(function* read() {
      const commands: ChildProcess.StandardCommand[] = [];
      const env = { TOKEN: Redacted.make("fixture") };

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            return expect.fail("Expected a standard command");
          }

          commands.push(command);

          return handle(
            0,
            command.args.includes("paths") ? "  leading path\0" : "  value \n",
            "ignored stderr"
          );
        })
      );

      const plain = yield* readCommand("tool", ["plain"], env).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      );

      const paths = yield* readCommand("tool", ["paths"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      );

      expect(plain).toBe("value");
      expect(paths).toBe("  leading path\0");
      expect(commands).toHaveLength(2);
      expect(commands[0]?.command).toBe("tool");
      expect(commands[0]?.args).toEqual(["plain"]);
      expect(commands[0]?.options.env).toEqual(env);
      expect(commands[0]?.options.extendEnv).toBe(true);
      expect(commands[0]?.options.stdin).toBe("ignore");
      expect(commands[0]?.options.stderr).toBe("ignore");
      expect(commands[1]?.args).toEqual(["paths"]);
    })
);

it.effect(
  "readCommand rejects non-zero exits without exposing captured output",
  () =>
    Effect.gen(function* failedOutput() {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(handle(9, "private-stdout", "private-stderr"))
      );

      const failure = yield* Effect.flip(
        readCommand("tool", [], { TOKEN: "private-env" }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner
          )
        )
      );

      expect(failure).toBeInstanceOf(CommandError);
      expect(failure.command).toBe("tool");
      expect(failure.exitCode).toBe(9);
      expect(failure.message).toBe("tool exited with code 9.");
      expect(JSON.stringify(failure)).not.toContain("private-");
    })
);

it.effect("readCommand maps spawn failures to a redacted command error", () =>
  Effect.gen(function* failedSpawn() {
    const secret = "private-spawn-detail";

    const spawner = ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.badArgument({
          module: "ChildProcess",
          method: "spawn",
          description: secret,
        })
      )
    );

    const failure = yield* Effect.flip(
      readCommand("missing-tool", ["arg"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
    );

    expect(failure).toBeInstanceOf(CommandError);
    expect(failure.command).toBe("missing-tool");
    expect(failure.message).toBe("Could not run missing-tool.");
    expect(failure.exitCode).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain(secret);
  })
);

it.effect(
  "runScript runs Bun with inherited streams and reports non-zero exits",
  () =>
    Effect.gen(function* scripts() {
      const commands: ChildProcess.StandardCommand[] = [];
      let exit = 0;

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            return expect.fail("Expected a standard command");
          }

          commands.push(command);

          return handle(exit);
        })
      );

      const env = { FIXTURE: "value" };

      yield* runScript(["--cwd", "../core", "build"], env).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      );

      expect(commands).toHaveLength(1);
      expect(commands[0]?.command).toBe(process.execPath);
      expect(commands[0]?.args).toEqual(["run", "--cwd", "../core", "build"]);
      expect(commands[0]?.options.env).toEqual(env);
      expect(commands[0]?.options.extendEnv).toBe(true);
      expect(commands[0]?.options.stdin).toBe("inherit");
      expect(commands[0]?.options.stdout).toBe("inherit");
      expect(commands[0]?.options.stderr).toBe("inherit");

      exit = 13;

      const failure = yield* Effect.flip(
        runScript(["--cwd", "../..", "check"]).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner
          )
        )
      );

      expect(failure).toBeInstanceOf(ScriptFailed);
      expect(failure).toMatchObject({ code: 13 });
      expect(Runtime.getErrorExitCode(failure)).toBe(13);
      expect(Runtime.getErrorReported(failure)).toBe(false);
    })
);

it.effect("runScript reports start failures as a redacted command error", () =>
  Effect.gen(function* failedStart() {
    const secret = "private-bun-start-detail";

    const spawner = ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.badArgument({
          module: "ChildProcess",
          method: "spawn",
          description: secret,
        })
      )
    );

    const failure = yield* Effect.flip(
      runScript(["build"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
    );

    expect(failure).toBeInstanceOf(CommandError);
    expect(failure).toMatchObject({ command: "bun" });
    expect(failure.message).toBe("Could not start the Bun script.");
    expect(Redacted.isRedacted(failure.cause)).toBe(true);
    expect(JSON.stringify(failure)).not.toContain(secret);
  })
);
