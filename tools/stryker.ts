import { fileURLToPath } from "node:url";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Runtime, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { nodeChildEnv, resolveNodeBinary } from "./node-runtime.ts";

const node = resolveNodeBinary();

const manifest = import.meta
  .resolve("@systemfsoftware/stryker-js/package.json");

const cli = fileURLToPath(new URL("dist/main.mjs", manifest));

class StrykerFailed extends Schema.TaggedError<
  StrykerFailed,
  { readonly brand: unique symbol }
>()("StrykerFailed", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

const main = Effect.fn("Stryker.main")(function* main() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const allowLocal =
    process.env["ALLOW_LOCAL_MUTATION"] ??
    (process.env["CI"] !== undefined && process.env["CI"] !== ""
      ? undefined
      : "1");

  const child = ChildProcess.make(node, [cli, ...Bun.argv.slice(2)], {
    env: nodeChildEnv(
      allowLocal !== undefined && allowLocal !== ""
        ? { ALLOW_LOCAL_MUTATION: allowLocal }
        : {}
    ),
    extendEnv: true,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  const code = yield* spawner.exitCode(child);

  yield* code === 0 ? Effect.void : new StrykerFailed({ code });
});

BunRuntime.runMain(main().pipe(Effect.provide(BunServices.layer)));
