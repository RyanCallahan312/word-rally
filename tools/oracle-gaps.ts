import path from "node:path";
import { fileURLToPath } from "node:url";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Config, Effect, Runtime, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { nodeChildEnv, resolveNodeBinary } from "./node-runtime.ts";

const OracleCommand = Schema.Literals(["oracle-gaps", "oracle-replay"]);

class OracleFailed extends Schema.TaggedError<
  OracleFailed,
  { readonly brand: unique symbol }
>()("OracleFailed", { command: OracleCommand, code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

export const gapArgs = (args: readonly string[]) => {
  const oracleConfig = args.some((arg, index) => {
    const value = arg.startsWith("--config=")
      ? arg.slice("--config=".length)
      : arg;

    return (
      (arg.startsWith("--config=") || args[index - 1] === "--config") &&
      path.win32.basename(value) === "vitest.oracle.config.ts"
    );
  });

  return oracleConfig &&
    !args.some((arg) => arg === "--tsconfig" || arg.startsWith("--tsconfig="))
    ? [...args, "--tsconfig", "tsconfig.test.json"]
    : args;
};

const main = Effect.fn("Oracle.main")(function* main(
  command: typeof OracleCommand.Type
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const manifest = import.meta.resolve("@tanstack/oracles/package.json");
  const cli = fileURLToPath(new URL(`${command}/index.mjs`, manifest));
  const env = nodeChildEnv();
  let args: readonly string[] = Bun.argv.slice(2);

  // oracle-gaps resolves Vite from each linked workspace. Bun's isolated
  // linker exposes it beside Vitest instead, in Vitest's dependency directory.
  if (command === "oracle-gaps") {
    args = gapArgs(args);

    const modules = fileURLToPath(
      new URL("../", import.meta.resolve("vitest/package.json"))
    );

    const existing = yield* Config.String("NODE_PATH").pipe(
      Config.withDefault("")
    );

    env["NODE_PATH"] = [modules, existing].filter(Boolean).join(path.delimiter);
  }

  const child = ChildProcess.make(resolveNodeBinary(), [cli, ...args], {
    env,
    extendEnv: true,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  const code = yield* spawner.exitCode(child);

  if (code !== 0) {
    return yield* new OracleFailed({ command, code });
  }
});

export const runOracle = (command: typeof OracleCommand.Type) =>
  BunRuntime.runMain(main(command).pipe(Effect.provide(BunServices.layer)));

if (import.meta.main) {
  runOracle("oracle-gaps");
}
