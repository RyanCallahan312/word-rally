import type { Redacted } from "effect";
import { Context, Effect, Layer, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { readOutput } from "#platform/command";

const Operation = Schema.Literals([
  "build",
  "create",
  "start",
  "cp",
  "logs",
  "restart",
  "rm",
]);

const ContainerId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u)
).pipe(Schema.brand("ContainerId"));

export class PodmanError extends Schema.TaggedError<
  PodmanError,
  { readonly brand: unique symbol }
>()("PodmanError", { operation: Operation, message: Schema.String }) {}

const make = Effect.gen(function* makePodman() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const run = (
    operation: typeof Operation.Type,
    args: readonly string[],
    token?: Redacted.Redacted<string>
  ) =>
    readOutput(
      spawner,
      "podman",
      [operation, ...args],
      token
        ? { RIVET_TOKEN: token, RIVET__AUTH__ADMIN_TOKEN: token }
        : undefined
    ).pipe(
      Effect.timeout("5 minutes"),
      Effect.mapError(
        (cause) =>
          new PodmanError({
            operation,
            message: `Podman ${operation} failed. ${cause.message}`,
          })
      )
    );

  return { run };
});

export class Podman extends Context.Service<
  Podman,
  Effect.Success<typeof make>
>()("@word-rally/infra/Podman") {
  static readonly make = make;

  static readonly layer = Layer.effect(this, this.make);
}

// Safety: A failed create can leave another session holding the requested name.
export const container = Effect.fn("Podman.container")(function* create(
  token: Redacted.Redacted<string>,
  ...args: string[]
) {
  const { run } = yield* Podman;

  return yield* Effect.acquireRelease(
    run("create", args, token).pipe(
      Effect.flatMap(Schema.decodeEffect(ContainerId)),
      Effect.catchTag("SchemaError", () =>
        Effect.fail(
          new PodmanError({
            operation: "create",
            message: "Podman did not return a container ID.",
          })
        )
      )
    ),
    (id) =>
      run("rm", ["--force", "--ignore", "--volumes", "--time", "5", id]).pipe(
        Effect.orDie
      )
  );
});
