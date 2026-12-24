import { Credentials } from "@distilled.cloud/cloudflare/Credentials";
import * as workers from "@distilled.cloud/cloudflare/workers";
import * as zones from "@distilled.cloud/cloudflare/zones";
import { Effect, Redacted, Schema } from "effect";
import type { HttpClient } from "effect/http";

// Compat: Alchemy pins an older SDK. Keep its service keys and generated types out of this client.
const secret = Schema.Redacted(Schema.String);

const Authorization = Schema.Union([
  Schema.Struct({
    apiBaseUrl: Schema.String,
    type: Schema.Literal("apiToken"),
    apiToken: secret,
  }),
  Schema.Struct({
    apiBaseUrl: Schema.String,
    type: Schema.Literal("apiKey"),
    apiKey: secret,
    email: Schema.String,
  }),
  Schema.Struct({
    apiBaseUrl: Schema.String,
    type: Schema.Literal("oauth"),
    accessToken: secret,
    refreshToken: Schema.UndefinedOr(secret),
  }),
]);

interface Zone {
  readonly id: string;
  readonly name: string;
  readonly account: { readonly id?: string | null | undefined };
  readonly status?: string | null | undefined;
  readonly paused?: boolean | null | undefined;
}

interface Domains {
  readonly result: readonly {
    readonly hostname: string;
    readonly service: string;
    readonly zoneId: string;
  }[];
  readonly resultInfo?:
    | {
        readonly totalCount?: number | null;
        readonly totalPages?: number | null;
      }
    | null
    | undefined;
}

type Request<A> = Effect.Effect<
  A,
  Redacted.Redacted<unknown>,
  HttpClient.HttpClient
>;

export const cloudflareApi = <E>(
  resolve: Effect.Effect<typeof Authorization.Type, E>
) => {
  const request = <A, F>(
    operation: Effect.Effect<A, F, Credentials | HttpClient.HttpClient>
  ): Request<A> =>
    resolve.pipe(
      Effect.flatMap((credentials) =>
        Effect.provideService(
          operation,
          Credentials,
          Effect.succeed(credentials)
        )
      ),
      Effect.mapError(Redacted.make<unknown>)
    );

  return {
    listZones: (name: string): Request<{ readonly result: readonly Zone[] }> =>
      request(zones.listZones({ name, status: "active" })),
    listDomains: (
      query: { readonly accountId: string } & (
        | { readonly hostname: string }
        | { readonly service: string }
      )
    ): Request<Domains> => request(workers.listDomains(query)),
  };
};
