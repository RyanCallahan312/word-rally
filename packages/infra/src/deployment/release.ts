import { BunServices } from "@effect/platform-bun";
import { Console, Effect, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";

import { Target, targetFor } from "#deployment/target";
import { prepare, verify, workspace } from "#deployment/verification";

const Action = Schema.Literals(["plan", "deploy", "smoke"]);
const deploy = Action.pick(["deploy"]);
const isDeploy = Schema.is(deploy);
const isSmoke = Schema.is(Action.pick(["smoke"]));
const yes = Schema.Literal("--yes");

const Arguments = Schema.Union([
  Schema.Tuple([Action, Target.fields.stage]),
  Schema.Tuple([deploy, Target.fields.stage, yes]),
  Schema.Tuple([deploy, Target.fields.stage, Schema.Literal("--"), yes]),
]);

const isVerify = Schema.is(
  Schema.Union([
    Schema.Tuple([Schema.Literal("verify")]),
    Schema.Tuple([Schema.Literal("verify"), Schema.Literal("--all")]),
  ])
);

export class ReleaseError extends Schema.TaggedError<
  ReleaseError,
  { readonly brand: unique symbol }
>()("ReleaseError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {}

export const resolveRelease = Effect.fn("Release.resolve")(
  function* resolveRelease(args: readonly string[]) {
    const [action, stage] = yield* Schema.decodeUnknownEffect(Arguments)(
      args
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            cause: Redacted.make(cause),
            message: "Choose plan, deploy, or smoke for production.",
          })
      )
    );

    return {
      action,
      target: yield* targetFor(stage),
      confirmed: args.includes("--yes"),
    };
  }
);

export const runRelease = Effect.fn("Release.run")(function* runRelease(
  {
    action,
    target,
    confirmed,
  }: Effect.Success<ReturnType<typeof resolveRelease>>,
  checks: typeof workspace = workspace,
  interactive?: boolean
) {
  const { stage } = target;
  const { run } = checks;
  const isInteractive = interactive ?? process.stdin.isTTY;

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

    yield* run(command("plan"));
    yield* unchanged;
    yield* run(
      confirmed || !isInteractive
        ? [...command(action), "--yes"]
        : command(action)
    );

    return;
  }

  yield* run(isSmoke(action) ? ["smoke", stage] : command(action));
});

export const releaseCommand = Effect.fn("Release.command")(
  function* releaseCommand(
    argv: readonly string[],
    checks: typeof workspace = workspace
  ) {
    const args = argv.slice(2);

    if (isVerify(args)) {
      yield* verify(checks, args.includes("--all"));
      yield* Console.log("Word Rally verification passed.");

      return;
    }

    if (Schema.is(Schema.Literal("profile"))(args[0])) {
      yield* checks.run(["alchemy", ...args]);

      return;
    }

    const release = yield* resolveRelease(args);
    const { action, target } = release;
    yield* Console.log(`${action} ${target.stage}  ${target.url}`);
    yield* runRelease(release, checks);
  },
  Effect.provide([BunServices.layer, Digest.layerWebCrypto])
);
