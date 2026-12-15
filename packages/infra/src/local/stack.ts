import * as Rivet from "@alchemy.run/rivet";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import { Stack } from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Alchemist from "alchemy/Alchemist";
import * as Output from "alchemy/Output";
import type { RpcCallError } from "alchemy/Rpc";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State";
import { ConfigProvider, Effect, Predicate, Schedule, Schema } from "effect";

import { stackName } from "#deployment/target";
import type { Local } from "#local/session";
import { GameRoom, poolName, probeRoom } from "#rooms/rooms";

export const namespace = "word-rally";

const app = Stack(
  stackName,
  { providers: Rivet.providers(), state: inMemoryState() },
  GameRoom.pipe(Effect.provide(RivetCloud.ControlPlane("Rivet")), Effect.asVoid)
);

// Invariant: Dev only applies this in-memory stack to the local engine.
export const prepare = (connection: Local) =>
  Alchemist.plan({
    operation: "deploy",
    stage: "local",
    stack: Stack(
      "word-rally-local",
      { providers: Rivet.providers(), state: inMemoryState() },
      Effect.gen(function* createPool() {
        const space = yield* Rivet.Namespace("LocalNamespace", {
          ...connection,
          name: namespace,
        }).pipe(adopt());

        const pool = yield* Rivet.Pool("LocalPool", {
          ...connection,
          namespace: space.name,
          name: poolName,
        }).pipe(adopt());

        return pool.name;
      })
    ),
  }).pipe(Effect.flatMap(Alchemist.apply), Effect.scoped);

// Why: Podman needs the same runner bindings as the cloud deployment.
export const bundleNode = ({
  resources,
  bindings,
  services,
}: Pick<Effect.Success<typeof app>, "resources" | "bindings" | "services">) => {
  const runner = resources["GameRoomsNodes"];

  return Output.evaluate<unknown>(runner?.Props.main, {
    GameRooms: bindings["GameRooms"]?.[0]?.data,
  }).pipe(
    Effect.provideContext(services),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.NonEmptyString))
  );
};

export const bundle = app.pipe(
  Effect.flatMap(bundleNode),
  Effect.provideService(Stage, "local"),
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({})
  ),
  Effect.scoped
);

export const probe = (connection: Local, roomCode: string) =>
  probeRoom({ ...connection, namespace, pool: poolName }, roomCode);

// Compat: Alchemy wraps a transport failure in a second fetch RPC error.
type ProbeFailure = Effect.Error<ReturnType<typeof probe>> | RpcCallError;

const isFetchRpcError = Schema.is(
  Schema.TaggedStruct("RpcCallError", { method: Schema.Literal("fetch") })
);

const transient = (error: ProbeFailure) =>
  Predicate.isTagged(error, "RpcCallError") &&
  (error.status === undefined
    ? isFetchRpcError(error.cause)
    : [408, 429, 502, 503, 504].includes(error.status));

export const waitForRoom = <A, E extends ProbeFailure, R>(
  ping: Effect.Effect<A, E, R>
) =>
  ping.pipe(
    Effect.retry({ while: transient, schedule: Schedule.spaced("500 millis") }),
    Effect.timeout("45 seconds")
  );
