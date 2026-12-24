import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Layer, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { handle } from "#cloudflare/admission";
import type { RoomNamespace } from "#cloudflare/admission";
import { Target } from "#deployment/target";
import { GameRoom } from "#rooms/rooms";

export { handle } from "#cloudflare/admission";

const headers = { "cache-control": "no-store" };
const isPing = Schema.is(Schema.Struct({ roomCode: Schema.Literal("PING") }));

export const makeGateway = <R>(
  rooms: RoomNamespace<R>,
  random = SecureRandom.layerWebCrypto
) => ({
  fetch: Effect.gen(function* serve() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { origin, pathname } = new URL(request.originalUrl);

    if (pathname.startsWith("/api/")) {
      const services = yield* Layer.build(random);

      return yield* handle(request, rooms, origin).pipe(
        Effect.provide(services)
      );
    }

    if (!Schema.is(Schema.Literal("GET"))(request.method)) {
      return HttpServerResponse.empty({
        status: 405,
        headers: { allow: "GET" },
      });
    }

    if (pathname === "/") {
      return HttpServerResponse.jsonUnsafe(
        { service: "word-rally", health: "/health" },
        { headers }
      );
    }

    if (pathname !== "/health") {
      return HttpServerResponse.empty({ status: 404 });
    }

    const ok = yield* rooms
      .getByName("PING")
      .info("PING")
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.map(isPing),
        Effect.orElseSucceed(() => false)
      );

    return HttpServerResponse.jsonUnsafe(
      { ok },
      { status: ok ? 200 : 503, headers }
    );
  }).pipe(Effect.scoped),
});

const immutable = "  Cache-Control: public, max-age=31536000, immutable";
const revalidate = "  Cache-Control: public, max-age=0, must-revalidate";

const warm =
  "  Cache-Control: public, max-age=300, stale-while-revalidate=86400";

const assetHeaders = [
  "/",
  revalidate,
  "",
  "/index.html",
  revalidate,
  "",
  "/chunk-*",
  immutable,
  "",
  "/nunito-latin-wght-normal.woff2",
  immutable,
  "",
  "/lilita-one-latin-400-normal.woff2",
  immutable,
  "",
  "/theme-*",
  warm,
  "",
  "/app.js",
  warm,
  "",
  "/app.css",
  warm,
  "",
  "/sculpture.js",
  warm,
  "",
  "/themes.webp",
  warm,
  "",
  "/word-rally.svg",
  warm,
  "",
  "/speedway.svg",
  warm,
  "",
  "/favicon.svg",
  warm,
].join("\n");

export default class Gateway extends Cloudflare.Worker<Gateway>()(
  "Gateway",
  {
    main: import.meta.url,
    name: Target.fields.worker.literal,
    workersDev: false,
    assets: {
      directory: "../../apps/web/dist",
      runWorkerFirst: ["/api/*", "/health"],
      headers: assetHeaders,
    },
    domain: Target.fields.hostname.literal,
    compatibility: { date: "2025-09-02", flags: ["nodejs_compat"] },
  },
  Effect.gen(function* gateway() {
    const rooms = yield* Layer.build(GameRoom.live);

    return makeGateway(yield* Effect.provide(GameRoom, rooms));
  }).pipe(Effect.scoped)
) {}
