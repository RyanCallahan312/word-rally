import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Schema } from "effect";

import { actor } from "#rooms/actor";

export const RoomInfo = Schema.Struct({ roomCode: Schema.NonEmptyString });

export const makeRoom = Effect.gen(function* makeRoom() {
  return {
    ...(yield* actor),
    info: (roomCode: string) => Effect.succeed(RoomInfo.make({ roomCode })),
  };
}).pipe(Effect.withSpan("GameRoom.make"));

const roomId = "GameRoom";

// Compat: beta.88 uses newSqliteClasses (storage: "sqlite") for all new Effect classes.
export default class GameRoom extends Cloudflare.DurableObject<
  GameRoom,
  Effect.Success<typeof makeRoom>
>()(roomId) {
  static readonly LogicalId = roomId;
  static readonly live = GameRoom.make(Effect.succeed(makeRoom));
}
