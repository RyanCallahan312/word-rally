import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Rivet from "@alchemy.run/rivet";
import type * as RivetCloud from "@alchemy.run/rivet/Cloud";
import { Stack } from "alchemy";
import { Stage } from "alchemy/Stage";
import { localState } from "alchemy/State";
import { Config, ConfigProvider, Effect, Layer, Predicate } from "effect";

import {
  checkHostname,
  cloudflare,
  gatewayDomain,
} from "#cloudflare/cloudflare";
import type { Target } from "#deployment/target";
import { stackName, targetFor } from "#deployment/target";
import { checkCluster, controlPlane, rivet } from "#rivet/rivet";
import { GameRoom, poolName } from "#rooms/rooms";

const providers = rivet.pipe(Layer.provideMerge(cloudflare));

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

const deployRooms = Effect.fn("Deployment.rooms")(function* deployRooms(
  target: Target
) {
  const { name } = yield* GameRoom;
  const { endpoint, namespace, token } = yield* Rivet.Cluster;
  yield* Cloudflare.Worker("Gateway", {
    main: "./src/cloudflare/gateway.ts",
    name: target.worker,
    workersDev: false,
    assets: {
      directory: "../../apps/web/dist",
      runWorkerFirst: ["/api/*", "/health"],
      headers: assetHeaders,
    },
    domain: yield* gatewayDomain(target),
    compatibility: { date: "2025-09-02", flags: ["nodejs_compat"] },
    env: {
      TRANSPORT: target.isProduction ? "direct" : "relay",
      RIVET_ACTOR: name,
      RIVET_ENDPOINT: endpoint,
      RIVET_NAMESPACE: namespace,
      RIVET_POOL: poolName,
      RIVET_TOKEN: token,
    },
  });

  return {
    stage: target.stage,
    url: target.url,
    actor: GameRoom.LogicalId,
    endpoint,
    namespace,
    pool: poolName,
  };
});

export const preflight = (target: Target) =>
  checkHostname(target).pipe(Effect.andThen(checkCluster(target)));

export const deploymentStack = (
  getCluster: typeof RivetCloud.getCluster,
  check: typeof preflight
) =>
  Stack(
    stackName,
    { providers, state: localState() },
    Effect.gen(function* deploy() {
      const target = yield* targetFor(yield* Stage);
      yield* check(target);

      return yield* deployRooms(target).pipe(
        Effect.provide(controlPlane(target, getCluster))
      );
    }).pipe(
      // Compat: Alchemy only accepts ConfigError during stack compilation.
      Effect.mapError((cause) =>
        Predicate.isTagged(cause, "ConfigError")
          ? cause
          : new Config.ConfigError(
              new ConfigProvider.SourceError({ message: cause.message, cause })
            )
      )
    )
  );
