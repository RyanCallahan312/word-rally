import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import * as workers from "@distilled.cloud/cloudflare/workers";
import * as zones from "@distilled.cloud/cloudflare/zones";
import { Effect, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import type { Target } from "#deployment/target";
import { zoneName } from "#deployment/target";

const Binding = Schema.Struct({
  hostname: Schema.NonEmptyString,
  service: Schema.NonEmptyString,
});

const isBindingList = Schema.is(Schema.Array(Binding));

const isZoneList = Schema.is(
  Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      account: Schema.Struct({ id: Schema.NonEmptyString }),
    })
  )
);

const NXDomain = Schema.Struct({
  Status: Schema.Literal(3),
  TC: Schema.optional(Schema.Literal(false)),
  Answer: Schema.optional(Schema.Tuple([])),
});

export class HostnameError extends Schema.TaggedError<
  HostnameError,
  { readonly brand: unique symbol }
>()("HostnameError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {
  static wrap(message: string) {
    return (cause: unknown) =>
      Schema.is(HostnameError)(cause)
        ? cause
        : new HostnameError({ message, cause: Redacted.make(cause) });
  }
}

// Safety: Without zone DNS permissions, only NXDOMAIN proves the name is unused.
const requireUnused = Effect.fn("Cloudflare.requireUnused")(
  function* requireUnused(hostname: string) {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);

    yield* client
      .get("https://cloudflare-dns.com/dns-query", {
        urlParams: { name: hostname, type: "A" },
        headers: { accept: "application/dns-json" },
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(NXDomain))
      );
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.scoped,
  Effect.timeout("15 seconds"),
  (effect, hostname) =>
    Effect.mapError(
      effect,
      HostnameError.wrap(
        `Cannot confirm that ${hostname} is unused. Refusing to replace DNS.`
      )
    )
);

// Why: Alchemy reconciles the Worker's entire domain list on each deploy.
export const guardHostname = (
  { hostname, worker }: Target,
  bindings: readonly (typeof Binding.Type)[]
) => {
  if (bindings.length === 0) {
    return requireUnused(hostname);
  }

  if (
    bindings.some(
      (binding) => binding.service !== worker || binding.hostname !== hostname
    )
  ) {
    return Effect.fail(
      new HostnameError({
        message: `Conflicting Cloudflare binding for ${hostname} or ${worker}. Refusing to change domains.`,
      })
    );
  }

  return Effect.void;
};

export const checkHostname = Effect.fn("Cloudflare.checkHostname")(
  function* check(target: Target) {
    const { accountId } = yield* yield* CloudflareEnvironment;

    const { result } = yield* zones
      .listZones({
        name: zoneName,
        status: "active",
      })
      .pipe(
        Effect.mapError(
          HostnameError.wrap(`Could not list Cloudflare zones for ${zoneName}.`)
        )
      );

    const zone = isZoneList(result)
      ? result.find(
          (item) => item.name === zoneName && item.account.id === accountId
        )
      : undefined;

    if (
      !zone ||
      !Schema.is(Schema.Literal("active"))(zone.status) ||
      zone.paused === true
    ) {
      return yield* new HostnameError({
        message: `Expected an active ${zoneName} zone in the configured Cloudflare account.`,
      });
    }

    const byHost = yield* workers
      .listDomains({
        accountId,
        hostname: target.hostname,
      })
      .pipe(
        Effect.mapError(
          HostnameError.wrap(
            `Could not list Worker bindings for ${target.hostname}.`
          )
        )
      );

    const byWorker = yield* workers
      .listDomains({
        accountId,
        service: target.worker,
      })
      .pipe(
        Effect.mapError(
          HostnameError.wrap(`Could not list domains for ${target.worker}.`)
        )
      );

    // Safety: Each lookup must give a complete, consistent view of the same binding.
    if (
      !isBindingList(byHost.result) ||
      !isBindingList(byWorker.result) ||
      byHost.result.length !== byWorker.result.length ||
      [byHost, byWorker].some(
        ({ result: bindings, resultInfo }) =>
          (resultInfo?.totalCount ?? bindings.length) !== bindings.length ||
          (resultInfo?.totalPages ?? 1) > 1 ||
          bindings.some((binding) => binding.zoneId !== zone.id)
      )
    ) {
      return yield* new HostnameError({
        message: `Cannot confirm all Worker bindings for ${target.hostname}.`,
      });
    }

    return yield* guardHostname(target, [...byHost.result, ...byWorker.result]);
  }
);
