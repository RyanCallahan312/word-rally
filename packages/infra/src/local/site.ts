import { networkInterfaces } from "node:os";

import { BunHttpServer } from "@effect/platform-bun";
import { Theme } from "@word-rally/core/protocol";
import { Config, Console, Effect, Layer, Option, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import { Bindings, handle } from "#cloudflare/gateway";
import { LocalError } from "#local/session";
import type { Local } from "#local/session";
import { namespace } from "#local/stack";
import { siteAssets } from "#platform/platform";
import { GameRoom, poolName } from "#rooms/rooms";

const privateAddress = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u;
const virtual = /(?:virtual|vEthernet|docker|vmware|wsl|tailscale|utun)/iu;
const assets = siteAssets(Theme);

export const selectLan = (
  interfaces: ReturnType<typeof networkInterfaces>,
  override?: string
) => {
  const candidates = Object.entries(interfaces).flatMap(([name, group]) =>
    (group ?? [])
      .filter(
        (info) =>
          !info.internal &&
          Schema.is(Schema.Literal("IPv4"))(info.family) &&
          privateAddress.test(info.address) &&
          (override ? override === info.address : !virtual.test(name))
      )
      .map((info) => info.address)
  );

  return candidates.length === 1 ? candidates[0] : undefined;
};

const address = (interfaces: typeof networkInterfaces) =>
  Config.option(Config.String("WORD_RALLY_LAN_IP")).pipe(
    Effect.flatMap((override) => {
      const host = selectLan(interfaces(), Option.getOrUndefined(override));

      return host
        ? Effect.succeed(host)
        : Effect.fail(
            new LocalError({
              message: "Choose a private interface with WORD_RALLY_LAN_IP",
            })
          );
    })
  );

export const site = Effect.fn("Local.site")(function* site(
  connection: Local,
  port: number,
  lan: boolean,
  relay = lan,
  server: (
    options: Parameters<typeof BunHttpServer.layer>[0]
  ) => ReturnType<typeof BunHttpServer.layer> = BunHttpServer.layer,
  interfaces = networkInterfaces
) {
  const hostname = lan ? yield* address(interfaces) : "127.0.0.1";

  const origin = `http://${hostname}:${port}`;

  const env = Bindings.make({
    RIVET_ACTOR: GameRoom.LogicalId,
    RIVET_POOL: poolName,
    RIVET_ENDPOINT: connection.endpoint,
    RIVET_NAMESPACE: namespace,
    RIVET_TOKEN: connection.token,
    TRANSPORT: relay ? "relay" : "direct",
  });

  const app = Effect.gen(function* respond() {
    const req = yield* HttpServerRequest.HttpServerRequest;

    if (req.headers["host"] !== `${hostname}:${port}`) {
      return HttpServerResponse.empty({ status: 403 });
    }

    if (req.url.startsWith("/api/")) {
      return yield* handle(req, env, origin);
    }

    if (!Schema.is(Schema.Literal("GET"))(req.method)) {
      return HttpServerResponse.empty({
        status: 405,
        headers: { allow: "GET" },
      });
    }

    const path = new URL(req.url, origin).pathname;
    const file = path === "/" ? "index.html" : path.slice(1);

    if (!assets.accepts(file)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    return yield* HttpServerResponse.file(`../../apps/web/dist/${file}`, {
      headers: { "cache-control": "no-store" },
    }).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 404 }))
    );
  }).pipe(Effect.interruptible);

  const services = yield* Layer.build(server({ hostname, port }));
  yield* HttpServer.serveEffect(app).pipe(Effect.provideContext(services));
  yield* Console.log(`Word Rally at ${origin} (${env.TRANSPORT})`);

  return origin;
});
