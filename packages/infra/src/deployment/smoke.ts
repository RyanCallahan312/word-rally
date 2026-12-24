import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Alchemist from "alchemy/Alchemist";
import { Console, Effect, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { stackName, Target, targetFor } from "#deployment/target";

const Deployment = Schema.Struct({
  status: Schema.Literals(["created", "updated", "replaced"]),
  attr: Schema.Struct({
    workerName: Target.fields.worker,
  }),
});

const Health = Schema.Struct({ ok: Schema.Literal(true) });

export class SmokeError extends Schema.TaggedError<
  SmokeError,
  { readonly brand: unique symbol }
>()("SmokeError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {}

export const verifyGateway = Effect.fn("Smoke.verifyGateway")(
  function* verifyGateway(target: Target) {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const url = `${target.url}/health`;

    const response = yield* client.get(url, {
      headers: { accept: "text/html" },
    });

    yield* HttpClientResponse.filterStatusOk(response);
    yield* HttpClientResponse.schemaBodyJson(Health)(response);
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.scoped,
  Effect.timeout("30 seconds"),
  (effect, target) =>
    Effect.mapError(
      effect,
      (cause) =>
        new SmokeError({
          cause: Redacted.make(cause),
          message: `Failed to verify ${target.url}.`,
        })
    )
);

const smoke = Effect.fn("Smoke.run")(function* smoke(
  stage: string | undefined
) {
  if (stage === undefined || stage === "") {
    return yield* new SmokeError({
      message: "Usage: bun run smoke:production",
    });
  }

  const target = yield* targetFor(stage);
  const store = yield* Alchemist.State.store({ type: "configured", stage });

  const resource = yield* store.get({
    stack: stackName,
    stage,
    fqn: "Gateway",
  });

  yield* Schema.decodeUnknownEffect(Deployment)(resource).pipe(
    Effect.mapError(
      (cause) =>
        new SmokeError({
          cause: Redacted.make(cause),
          message: `No deployed Gateway found for stage ${stage}.`,
        })
    )
  );

  yield* verifyGateway(target);

  return yield* Console.log(`${target.url}/health passed.`);
});

if (import.meta.main) {
  BunRuntime.runMain(
    Effect.scoped(
      Effect.gen(function* main() {
        const services = yield* Layer.build(Alchemist.layer());
        yield* smoke(Bun.argv.at(2)).pipe(Effect.provide(services));
      })
    )
  );
}
