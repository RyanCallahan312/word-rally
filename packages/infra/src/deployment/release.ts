import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";

import { PermanentStage, previewStage, targetFor } from "#deployment/target";
import { prepare, verify, workspace } from "#deployment/verification";
import { dockerEnvironment, readCommand, runScript } from "#platform/platform";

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

export const runRelease = Effect.fn("Release.run")(function* runRelease(
  { action, target }: Effect.Success<ReturnType<typeof resolveRelease>>,
  checks: typeof workspace = workspace,
  docker: typeof dockerEnvironment = dockerEnvironment
) {
  const { stage } = target;
  const { run } = checks;

  const command = (verb: string) => [
    "varlock",
    "run",
    "--",
    "bun",
    "run",
    "alchemy",
    verb,
    "--stage",
    stage,
  ];

  if (isDeploy(action)) {
    const { unchanged } = yield* prepare(checks);

    const overrides = Schema.is(Schema.Literal("win32"))(process.platform)
      ? yield* docker()
      : {};

    yield* run(command("plan"), overrides);
    yield* unchanged;
    yield* run(command(action), overrides);

    return;
  }

  yield* run(isSmoke(action) ? ["smoke", stage] : command(action));
});

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const services = Layer.merge(BunServices.layer, Digest.layerWebCrypto);

  BunRuntime.runMain(
    Effect.gen(function* main() {
      if (Schema.is(Schema.Tuple([Schema.Literal("verify")]))(args)) {
        yield* verify();
        yield* Console.log("Word Rally verification passed.");

        return;
      }

      if (Schema.is(Schema.Literal("profile"))(args[0])) {
        yield* runScript(["alchemy", ...args]);

        return;
      }

      const release = yield* resolveRelease(args);
      const { action, target } = release;
      yield* Console.log(
        `${action} ${target.stage}  ${target.url}  ${target.cluster}`
      );
      yield* runRelease(release);
    }).pipe(Effect.provide(services))
  );
}
