import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Redacted, Runtime, Schema } from "effect";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { dockerEnvironment, readCommand } from "../platform/platform.ts";
import { PermanentStage, previewStage, targetFor } from "./target.ts";

const Action = Schema.Literals(["plan", "deploy", "smoke"]);
const isDeploy = Schema.is(Action.pick(["deploy"]));
const isSmoke = Schema.is(Action.pick(["smoke"]));
const Preview = Schema.Literal("preview");
const Branch = Schema.NonEmptyString.check(Schema.isPattern(/^[^-]/u));

// Safety: Destroy always requires an explicit preview branch.
const Arguments = Schema.Union([
  Schema.Tuple([Action, PermanentStage]),
  Schema.Tuple([Action, Preview]),
  Schema.Tuple([
    Schema.Literals([...Action.literals, "destroy"]),
    Preview,
    Branch,
  ]),
]);

export class ReleaseError extends Schema.TaggedError<
  ReleaseError,
  { readonly brand: unique symbol }
>()("ReleaseError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {}

class ReleaseFailed extends Schema.TaggedError<
  ReleaseFailed,
  { readonly brand: unique symbol }
>()("ReleaseFailed", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }

  // Why: The interactive child has already reported its failure.
  override readonly [Runtime.errorReported] = false;
}

const invalidBranch = (cause?: unknown) =>
  new ReleaseError({
    cause: Redacted.make(cause),
    message: "Specify a valid Git branch name for the preview.",
  });

const preview = Effect.fn("Release.preview")(function* preview(
  branch: string | undefined,
  read: typeof readCommand
) {
  const raw = branch ?? (yield* read("git", ["branch", "--show-current"]));

  if (!Schema.is(Branch)(raw)) {
    return yield* invalidBranch();
  }

  yield* read("git", ["check-ref-format", "--branch", raw]).pipe(
    Effect.mapError(invalidBranch)
  );

  return yield* previewStage(raw);
});

export const resolveRelease = Effect.fn("Release.resolve")(
  function* resolveRelease(
    args: readonly string[],
    read: typeof readCommand = readCommand
  ) {
    const [action, kind, branch] = yield* Schema.decodeUnknownEffect(Arguments)(
      args,
      {
        onExcessProperty: "error",
      }
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            cause: Redacted.make(cause),
            message:
              "Choose plan, deploy, or smoke for production, staging, or preview. Destroy requires an explicit preview branch.",
          })
      )
    );

    const stage = Schema.is(Preview)(kind)
      ? yield* preview(branch, read)
      : kind;

    return { action, target: yield* targetFor(stage) };
  }
);

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const { execPath, platform } = process;
  const services = Layer.merge(BunServices.layer, Digest.layerWebCrypto);

  BunRuntime.runMain(
    Effect.gen(function* release() {
      const { action, target } = yield* resolveRelease(args);
      yield* Console.log(
        `${action} ${target.stage}  ${target.url}  ${target.cluster}`
      );

      const overrides =
        isDeploy(action) && Schema.is(Schema.Literal("win32"))(platform)
          ? yield* dockerEnvironment()
          : {};

      const command = isSmoke(action)
        ? ["smoke", target.stage]
        : ["alchemy", action, "--stage", target.stage];

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const child = ChildProcess.make(execPath, ["run", ...command], {
        env: overrides,
        extendEnv: true,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });

      const code = yield* spawner.exitCode(child).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              message: `Could not run ${action}.`,
              cause: Redacted.make(cause),
            })
        )
      );

      if (code !== 0) {
        return yield* new ReleaseFailed({ code });
      }
    }).pipe(Effect.provide(services))
  );
}
