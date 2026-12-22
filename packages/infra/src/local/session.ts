import { Effect, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

export class LocalError extends Schema.TaggedError<
  LocalError,
  { readonly brand: unique symbol }
>()("LocalError", { message: Schema.String }) {}

export const devPort = 6351;
export const loopback = "127.0.0.1";

const Healthy = Schema.Struct({ ok: Schema.Literal(true) });

export const health = (origin: string) =>
  HttpClient.get(`${origin}/health`).pipe(
    Effect.filterOrFail(
      (response) => response.status === 200,
      (response) =>
        new LocalError({
          message: `Gateway health returned ${response.status}.`,
        })
    ),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Healthy)),
    Effect.timeout("20 seconds")
  );
