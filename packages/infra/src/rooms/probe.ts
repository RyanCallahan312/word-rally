import { connect } from "@alchemy.run/rivet/Node";
import { Effect, Redacted, Schema } from "effect";

import GameRoom, { RoomInfo } from "#rooms/game-room";

export const RoomConnection = Schema.Struct({
  endpoint: Schema.NonEmptyString,
  namespace: Schema.NonEmptyString,
  pool: Schema.NonEmptyString,
  token: Schema.Redacted(Schema.NonEmptyString),
});

export class WrongRoom extends Schema.TaggedError<
  WrongRoom,
  { readonly brand: unique symbol }
>()("WrongRoom", {
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {
  override readonly message = "Rivet did not return the requested room.";
}

const lookupInfo = Effect.fnUntraced(function* lookupInfo(
  actor: typeof GameRoom,
  connection: typeof RoomConnection.Type,
  code: string
) {
  const rooms = yield* connect(actor, connection);

  return yield* rooms.getByName(code).info();
});

export const probeRoom = Effect.fn("GameRoom.probe")(function* probeRoom(
  connection: typeof RoomConnection.Type,
  code: string,
  lookup: typeof lookupInfo = lookupInfo
) {
  const reply = yield* lookup(GameRoom, connection, code);

  const info = yield* Schema.decodeEffect(RoomInfo)(reply).pipe(
    Effect.mapError((cause) => new WrongRoom({ cause: Redacted.make(cause) }))
  );

  if (info.roomCode !== code) {
    return yield* new WrongRoom();
  }

  return info;
});
