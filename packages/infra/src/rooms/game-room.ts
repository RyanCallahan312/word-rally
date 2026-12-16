import * as Rivet from "@alchemy.run/rivet";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import { ALCHEMY_PHASE } from "alchemy/Phase";
import { Effect, Layer, Schema } from "effect";

import { actor } from "#rooms/actor";

export const RoomInfo = Schema.Struct({ roomCode: Schema.NonEmptyString });
export const poolName = "game-rooms";

const isPlan = Schema.is(Schema.Literal("plan"));

// Why: Cloud credentials belong to the plan and must stay out of the actor runtime.
const rooms = Layer.unwrap(
  ALCHEMY_PHASE.pipe(
    Effect.map((phase) =>
      isPlan(phase)
        ? RivetCloud.Pool("GameRooms", {
            name: poolName,
            nodeCount: 1,
            machineType: "e2-small",
          })
        : Layer.empty
    )
  )
);

export const makeRoom = Effect.gen(function* makeRoom() {
  const { id } = yield* Rivet.DurableObjectState;
  const room = RoomInfo.make({ roomCode: id.name });

  return {
    ...(yield* actor),
    info: () => Effect.succeed(room),
  };
}).pipe(Effect.withSpan("GameRoom.make"));

export default class GameRoom extends Rivet.DurableObject<GameRoom>()(
  "GameRoom",
  { main: import.meta.url },
  Effect.succeed(makeRoom).pipe(Effect.provide(rooms))
) {}
