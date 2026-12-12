import { Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class CommandError extends Schema.TaggedError<
  CommandError,
  { readonly brand: unique symbol }
>()("CommandError", {
  command: Schema.String,
  exitCode: Schema.optionalKey(Schema.Int),
  message: Schema.String,
}) {}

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

    return stdout.trim();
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
