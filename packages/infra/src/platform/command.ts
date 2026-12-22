import { Effect, Redacted, Runtime, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class CommandError extends Schema.TaggedError<
  CommandError,
  { readonly brand: unique symbol }
>()("CommandError", {
  command: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
  exitCode: Schema.optionalKey(Schema.Int),
  message: Schema.String,
}) {}

export class ScriptFailed extends Schema.TaggedError<
  ScriptFailed,
  { readonly brand: unique symbol }
>()("ScriptFailed", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }

  // Why: The interactive child has already reported its failure.
  override readonly [Runtime.errorReported] = false;
}

export const runScript = Effect.fn("Command.runScript")(function* runScript(
  args: readonly string[],
  env?: ChildProcess.CommandOptions["env"]
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = ChildProcess.make(process.execPath, ["run", ...args], {
    env,
    extendEnv: true,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  const code = yield* spawner.exitCode(child).pipe(
    Effect.mapError(
      (cause) =>
        new CommandError({
          command: "bun",
          cause: Redacted.make(cause),
          message: "Could not start the Bun script.",
        })
    )
  );

  if (code !== 0) {
    return yield* new ScriptFailed({ code });
  }

  return code;
}, Effect.asVoid);

// Safety: A failed command can write plausible output containing credentials.
export const readOutput = Effect.fn("Command.read")(
  function* read(
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    command: string,
    args: readonly string[],
    env?: ChildProcess.CommandOptions["env"]
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        env,
        extendEnv: true,
        stdin: "ignore",
        stderr: "ignore",
      })
    );

    const stdout = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.mkString
    );

    const exitCode = yield* child.exitCode;

    if (exitCode !== 0) {
      return yield* new CommandError({
        command,
        exitCode,
        message: `${command} exited with code ${exitCode}.`,
      });
    }

    // Invariant: NUL-separated Git paths preserve leading whitespace.
    return stdout.endsWith("\0") ? stdout : stdout.trim();
  },
  Effect.scoped,
  (effect, _, command) =>
    effect.pipe(
      Effect.catchTag("PlatformError", () =>
        Effect.fail(
          new CommandError({
            command,
            message: `Could not run ${command}.`,
          })
        )
      )
    )
);

export const readCommand = Effect.fnUntraced(function* readCommand(
  command: string,
  args: readonly string[],
  env?: ChildProcess.CommandOptions["env"]
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* readOutput(spawner, command, args, env);
});
