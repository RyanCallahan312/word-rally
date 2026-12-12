import { networkInterfaces } from "node:os";

import { BunHttpServer } from "@effect/platform-bun";
import { Config, Console, Effect, Layer, Option, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import { Bindings, handle } from "../cloudflare/gateway.ts";
import { GameRoom, poolName } from "../rooms/rooms.ts";
import { namespace } from "./local.ts";
import { LocalError } from "./session.ts";
import type { Local } from "./session.ts";

const assets = Schema.Literals([
  "index.html",
  "licenses.txt",
  "app.js",
  "app.css",
  "favicon.svg",
  "word-rally.svg",
  "speedway.svg",
  "lilita-one-latin-400-normal.woff2",
  "nunito-latin-wght-normal.woff2",
]);

const privateAddress = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u;
const virtual = /(?:virtual|vEthernet|docker|vmware|wsl|tailscale|utun)/iu;

export const selectLan = (
  interfaces: ReturnType<typeof networkInterfaces>,
  override?: string
) => {
  const candidates = Object.entries(interfaces).flatMap(([name, group]) =>
    (group ?? []).filter(
      (info) =>
        !info.internal &&
        Schema.is(Schema.Literal("IPv4"))(info.family) &&
        privateAddress.test(info.address) &&
        (override ? override === info.address : !virtual.test(name))
    )
  );

  return candidates.length === 1 ? candidates[0]?.address : undefined;
};

const address = Effect.gen(function* address() {
  const override = yield* Config.option(Config.String("WORD_RALLY_LAN_IP"));

  return selectLan(networkInterfaces(), Option.getOrUndefined(override));
});

export const site = Effect.fn("Local.site")(function* site(
  connection: Local,
  port: number,
  lan: boolean,
  relay = lan
) {
  const hostname = lan ? yield* address : "127.0.0.1";

  if (!hostname) {
    return yield* new LocalError({
      message: "Choose a private interface with WORD_RALLY_LAN_IP",
    });
  }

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

    const path = new URL(req.url, origin).pathname;
    const file = path === "/" ? "index.html" : path.slice(1);

    if (!Schema.is(assets)(file)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    return yield* HttpServerResponse.file(`../web/dist/${file}`, {
      headers: { "cache-control": "no-store" },
    }).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 404 }))
    );
  }).pipe(Effect.interruptible);

  const services = yield* Layer.build(BunHttpServer.layer({ hostname, port }));
  yield* HttpServer.serveEffect(app).pipe(Effect.provideContext(services));
  yield* Console.log(`Word Rally at ${origin} (${env.TRANSPORT})`);

  return origin;
});
