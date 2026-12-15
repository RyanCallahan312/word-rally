import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Alchemist from "alchemy/Alchemist";
import { Console, Effect, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { isAccessLogin } from "#cloudflare/cloudflare";
import type { Target } from "#deployment/target";
import { stackName, targetFor } from "#deployment/target";
import { GameRoom, probeRoom, RoomConnection } from "#rooms/rooms";

const Deployment = Schema.Struct({
  status: Schema.Literals(["created", "updated", "replaced"]),
  attr: Schema.Struct({
    ...RoomConnection.fields,
    endpoint: Schema.String.check(Schema.isStartingWith("https://")),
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

    if (target.isProduction) {
      const response = yield* client.get(url, {
        headers: { accept: "text/html" },
      });

      yield* HttpClientResponse.filterStatusOk(response);
      yield* HttpClientResponse.schemaBodyJson(Health)(response);

      return;
    }

    const headers = { accept: "text/html", origin: target.url };

    const probes = [
      client.get(url, { headers }),
      client.get(target.url, { headers }),
      client.get(`${target.url}/app.js`, { headers }),
      client.post(`${target.url}/api/rooms`, { headers }),
      // Compat: Bun can probe a handshake with fetch. Only the Access redirect is expected.
      client.get(`${target.url}/api/rooms/ABCD/socket`, { headers }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "manual",
          headers: {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        })
      ),
    ];

    for (const probe of probes) {
      const response = yield* probe;

      if (
        !isAccessLogin(
          target.hostname,
          response.status,
          response.headers["location"]
        )
      ) {
        return yield* new SmokeError({
          message: `Expected Cloudflare Access at ${response.request.url}.`,
        });
      }
    }
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.scoped,
  Effect.timeout("30 seconds"),
  (effect, target) =>
    Effect.mapError(effect, (cause) =>
      Schema.is(SmokeError)(cause)
        ? cause
        : new SmokeError({
            cause: Redacted.make(cause),
            message: `Failed to verify ${target.url}.`,
          })
    )
);

const smoke = Effect.fn("Smoke.run")(function* smoke(
  stage: string | undefined
) {
  if (!stage) {
    return yield* new SmokeError({
      message: "Usage: bun run infra:smoke <stage>",
    });
  }

  const target = yield* targetFor(stage);
  const store = yield* Alchemist.State.store({ type: "configured", stage });

  const resource = yield* store.get({
    stack: stackName,
    stage,
    fqn: GameRoom.LogicalId,
  });

  const deployment = yield* Schema.decodeUnknownEffect(Deployment)(
    resource
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SmokeError({
          cause: Redacted.make(cause),
          message: `No deployed GameRoom found for stage ${stage}.`,
        })
    )
  );

  yield* probeRoom(deployment.attr, "PING").pipe(Effect.timeout("30 seconds"));
  yield* Console.log(`GameRoom PING responded on ${stage}.`);
  yield* verifyGateway(target);

  yield* Console.log(
    target.isProduction
      ? `${target.url}/health passed.`
      : `Cloudflare Access challenged anonymous site, script, health, admission and upgrade requests at ${target.url}.`
  );
});

if (import.meta.main) {
  BunRuntime.runMain(
    smoke(Bun.argv.at(2)).pipe(Effect.provide(Alchemist.layer()), Effect.scoped)
  );
}
